// SPDX-License-Identifier: Apache-2.0
/**
 * C1 stage 1 — deterministic, type-aware elision of the live zone
 * (D-C05-8, D-C05-9).
 *
 * The pass never mutates the cache hot zone. It rewrites only the last
 * `user`/`tool` message, and even there it keeps enough structure that a model
 * can still see the shape of a JSON payload, the errors in a log, and the
 * first/last lines of a long text. No model, no network, no worker thread.
 *
 * The prior art is Headroom's default path (Apache-2.0): detect the content
 * type, route it to a deterministic compressor, preserve errors/stack traces,
 * and leave the system prompt and older turns byte-identical. LLMLingua-2 is
 * the learned stage 2, deliberately not shipped here.
 */

import type { ChatMessage, ContentPart } from '@aifudogs/gateway-core'
import { estimateTokens, liveZoneIndexOf } from '@aifudogs/gateway-core'
import { SIGNAL_PATTERN, STACK_PATTERN, contentTypeOf } from './detect.ts'
import type {
  CompressedMessages,
  CompressOptions,
  CompressionContentType,
  CompressionProfile,
  CompressionResult,
} from './types.ts'

/** The default stage-1 profile. */
export const DEFAULT_PROFILE: CompressionProfile = Object.freeze({
  id: 'extractive-v1',
  stage: 'extractive',
  rate: 0.5,
  minTokens: 500,
  order: 'before-prefix-hash',
  sharedCacheEligible: false,
  liveZoneOnly: true,
  keepHead: 3,
  keepTail: 3,
  minSavings: 0.1,
  maxSignalItems: 50,
})

/**
 * The default token estimate now has one home in core. It is re-exported
 * here so existing `@aifudogs/gateway-compression` consumers keep the same
 * import path; it is the same function the compressor uses below.
 */
export { estimateTokens }

/**
 * Build a validated profile from deployment config.
 *
 * Values stage 1 cannot honour fail loudly. A silent fallback would let a
 * deployment believe it enabled LLMLingua, shared-cache insertion, or
 * after-hash ordering when none of those exist.
 * @param partial - the configured overrides.
 * @returns a frozen profile.
 * @throws {RangeError} when a value is out of range or not implemented.
 */
export function resolveProfile(partial: Partial<CompressionProfile> = {}): CompressionProfile {
  const profile: CompressionProfile = {
    id: partial.id ?? DEFAULT_PROFILE.id,
    stage: partial.stage ?? DEFAULT_PROFILE.stage,
    rate: partial.rate ?? DEFAULT_PROFILE.rate,
    minTokens: partial.minTokens ?? DEFAULT_PROFILE.minTokens,
    order: partial.order ?? DEFAULT_PROFILE.order,
    sharedCacheEligible: partial.sharedCacheEligible ?? DEFAULT_PROFILE.sharedCacheEligible,
    liveZoneOnly: partial.liveZoneOnly ?? DEFAULT_PROFILE.liveZoneOnly,
    keepHead: partial.keepHead ?? DEFAULT_PROFILE.keepHead,
    keepTail: partial.keepTail ?? DEFAULT_PROFILE.keepTail,
    minSavings: partial.minSavings ?? DEFAULT_PROFILE.minSavings,
    maxSignalItems: partial.maxSignalItems ?? DEFAULT_PROFILE.maxSignalItems,
  }
  if (profile.stage !== 'off' && profile.stage !== 'extractive') {
    throw new RangeError(`compression: stage "${profile.stage}" is not implemented; stage 1 is extractive (D-C05-8)`)
  }
  if (profile.order !== 'before-prefix-hash') {
    throw new RangeError('compression: order "after-prefix-hash" is not implemented; compress runs before cacheLookup (D-C05-2)')
  }
  if (profile.sharedCacheEligible) {
    throw new RangeError('compression: sharedCacheEligible is not implemented; there is no shared cache in this cycle (D-C05-6)')
  }
  if (!profile.liveZoneOnly) {
    throw new RangeError('compression: liveZoneOnly must be true; rewriting outside the live zone busts the provider KV cache (D-C05-9)')
  }
  if (!(Number.isFinite(profile.rate) && profile.rate > 0 && profile.rate <= 1)) {
    throw new RangeError('compression: rate must be greater than 0 and at most 1')
  }
  for (const [name, value] of [
    ['minTokens', profile.minTokens],
    ['keepHead', profile.keepHead],
    ['keepTail', profile.keepTail],
    ['maxSignalItems', profile.maxSignalItems],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`compression: ${name} must be a non-negative integer`)
  }
  if (!(Number.isFinite(profile.minSavings) && profile.minSavings >= 0 && profile.minSavings <= 1)) {
    throw new RangeError('compression: minSavings must be between 0 and 1')
  }
  return Object.freeze(profile)
}

/** Whether a message is part of the live zone (D-C05-9). */
function isLive(message: ChatMessage): boolean {
  return message.role === 'user' || message.role === 'tool'
}

/** The indexes of the messages a profile may rewrite. */
function candidateIndexes(messages: readonly ChatMessage[], profile: CompressionProfile): number[] {
  if (profile.liveZoneOnly) {
    // One definition of the live zone, shared with the cache segmenter: only
    // the last message, and only when its role is user/tool (D-C05-9).
    const live = liveZoneIndexOf(messages)
    return live >= 0 ? [live] : []
  }
  return messages.flatMap((message, index) => (isLive(message) ? [index] : []))
}

/** The text projection of a message's content parts. */
function textOfParts(parts: readonly ContentPart[]): string {
  return parts
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('')
}

/** The text a message actually carries, for token accounting. */
function messageText(message: ChatMessage): string {
  return message.parts !== undefined ? textOfParts(message.parts) : message.content
}

/** A sentinel that keeps an elided JSON array parseable. */
function omissionMarker(count: number, items: readonly unknown[]): unknown {
  const allObjects = items.length > 0 && items.every(item => item !== null && typeof item === 'object')
  return allObjects
    ? { __aifudogs_omitted__: count }
    : `[aifudogs: omitted ${count} item${count === 1 ? '' : 's'}]`
}

/** Prune one JSON value, recursively but with a depth bound. */
function pruneJson(value: unknown, profile: CompressionProfile, depth: number): unknown {
  if (depth > 4) return value
  if (Array.isArray(value)) {
    const items = value.map(item => pruneJson(item, profile, depth + 1))
    if (items.length <= profile.keepHead + profile.keepTail + 1) return items
    const keep = new Set<number>()
    for (let index = 0; index < Math.min(profile.keepHead, items.length); index++) keep.add(index)
    for (let index = Math.max(0, items.length - profile.keepTail); index < items.length; index++) keep.add(index)
    let signals = 0
    for (let index = 0; index < items.length && signals < profile.maxSignalItems; index++) {
      if (SIGNAL_PATTERN.test(JSON.stringify(items[index]) ?? '')) {
        keep.add(index)
        signals++
      }
    }
    if (keep.size >= items.length) return items
    const out: unknown[] = []
    let omitted = 0
    const flush = (): void => {
      if (omitted > 0) {
        out.push(omissionMarker(omitted, items))
        omitted = 0
      }
    }
    for (let index = 0; index < items.length; index++) {
      if (keep.has(index)) {
        flush()
        out.push(items[index])
      } else {
        omitted++
      }
    }
    flush()
    return out
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = pruneJson(child, profile, depth + 1)
    }
    return out
  }
  return value
}

/** Elide a JSON document; `undefined` when it does not parse. */
function compressJson(text: string, profile: CompressionProfile): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return JSON.stringify(pruneJson(parsed, profile, 0))
}

/** Keep the head, tail, errors, and stack traces of a log; elide the rest. */
function compressLog(text: string, profile: CompressionProfile): string {
  const lines = text.split('\n')
  const nonEmpty = lines.flatMap((line, index) => (line.trim().length > 0 ? [{ line, index }] : []))
  if (nonEmpty.length === 0) return text
  const keep = new Set<number>()
  for (const { index } of nonEmpty.slice(0, profile.keepHead)) keep.add(index)
  // slice(-0) === slice(0): a keepTail of 0 must keep no lines, not every line.
  const tail = profile.keepTail > 0 ? nonEmpty.slice(-profile.keepTail) : []
  for (const { index } of tail) keep.add(index)
  let signals = 0
  for (const { line, index } of nonEmpty) {
    if (signals >= profile.maxSignalItems) break
    if (!SIGNAL_PATTERN.test(line) && !STACK_PATTERN.test(line)) continue
    keep.add(index)
    signals++
    // Keep the immediate continuation (a stack trace or a wrapped message).
    for (let next = index + 1; next < lines.length && next <= index + 4; next++) {
      const candidate = lines[next] ?? ''
      if (STACK_PATTERN.test(candidate) || SIGNAL_PATTERN.test(candidate) || /^\s+\S/.test(candidate)) keep.add(next)
    }
  }
  const out: string[] = []
  let omitted = 0
  const flush = (): void => {
    if (omitted > 0) {
      out.push(`[aifudogs: omitted ${omitted} line${omitted === 1 ? '' : 's'}]`)
      omitted = 0
    }
  }
  for (let index = 0; index < lines.length; index++) {
    if (keep.has(index)) {
      flush()
      out.push(lines[index] ?? '')
    } else {
      omitted++
    }
  }
  flush()
  return out.join('\n')
}

/** Drop exact duplicate lines and collapse blank runs. */
function dedupeText(text: string): string {
  const seen = new Set<string>()
  const out: string[] = []
  let blank = false
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/u, '')
    if (line.length === 0) {
      if (!blank) out.push('')
      blank = true
      continue
    }
    blank = false
    if (line.length >= 8) {
      if (seen.has(line)) continue
      seen.add(line)
    }
    out.push(line)
  }
  return out.join('\n')
}

/** Compress one text block and return the routed content type. */
function compressContent(text: string, profile: CompressionProfile): { text: string; type: CompressionContentType } {
  const type = contentTypeOf(text)
  if (type === 'code' || type === 'none') return { text, type }
  if (type === 'json') {
    const candidate = compressJson(text, profile)
    return candidate !== undefined && candidate.length < text.length ? { text: candidate, type } : { text, type }
  }
  if (type === 'log') {
    const candidate = compressLog(text, profile)
    return candidate.length < text.length ? { text: candidate, type } : { text, type }
  }
  const candidate = dedupeText(text)
  return candidate.length < text.length ? { text: candidate, type } : { text, type }
}

/** Compress one message, preserving every field except the content it rewrites. */
function compressMessage(
  message: ChatMessage,
  profile: CompressionProfile,
): { message: ChatMessage; changed: boolean; type: CompressionContentType } {
  if (message.parts !== undefined) {
    let changed = false
    let type: CompressionContentType = 'none'
    const parts = message.parts.map((part) => {
      if (part.type !== 'text') return part
      const result = compressContent(part.text, profile)
      if (result.text === part.text) return part
      changed = true
      type = result.type
      return { ...part, text: result.text }
    })
    if (!changed) return { message, changed: false, type }
    return {
      message: { ...message, content: textOfParts(parts), parts },
      changed: true,
      type,
    }
  }
  const result = compressContent(message.content, profile)
  if (result.text === message.content) return { message, changed: false, type: result.type }
  return { message: { ...message, content: result.text }, changed: true, type: result.type }
}

/** Count instruction markers, the instruction-survival heuristic. */
function instructionCount(text: string): number {
  return [...text.matchAll(/\b(?:must(?:\s+not)?|never|always|do not|don't|only|required?|shall|should|ensure|important)\b/gi)].length
}

/** The fraction of instruction markers retained. */
function instructionSurvival(before: string, after: string): number {
  const count = instructionCount(before)
  return count === 0 ? 1 : Math.min(1, instructionCount(after) / count)
}

/**
 * Compress the live zone of a message list.
 * @param messages - the canonical request messages.
 * @param options - the profile and token estimator.
 * @returns the messages and the result fact.
 */
export function compressMessages(messages: readonly ChatMessage[], options: CompressOptions): CompressedMessages {
  const { profile } = options
  const countTokens = options.countTokens ?? estimateTokens
  if (profile.stage === 'off') {
    return {
      messages,
      result: { applied: false, stage: profile.stage, tokensBefore: 0, tokensAfter: 0, reason: 'stage-off' },
    }
  }
  const indexes = candidateIndexes(messages, profile)
  if (indexes.length === 0) {
    return {
      messages,
      result: { applied: false, stage: profile.stage, tokensBefore: 0, tokensAfter: 0, reason: 'no-live-zone' },
    }
  }
  const beforeText = indexes.map((index) => {
    const message = messages[index]
    return message === undefined ? '' : messageText(message)
  }).join('\n')
  const tokensBefore = countTokens(beforeText)
  if (tokensBefore < profile.minTokens) {
    return {
      messages,
      result: { applied: false, stage: profile.stage, tokensBefore, tokensAfter: tokensBefore, reason: 'below-min-tokens' },
    }
  }
  const next = messages.slice()
  let changed = false
  let contentType: CompressionContentType = 'none'
  for (const index of indexes) {
    const message = messages[index]
    if (message === undefined) continue
    const result = compressMessage(message, profile)
    if (contentType === 'none' && result.type !== 'none') contentType = result.type
    if (!result.changed) continue
    next[index] = result.message
    changed = true
  }
  if (!changed) {
    return {
      messages,
      result: { applied: false, stage: profile.stage, tokensBefore, tokensAfter: tokensBefore, reason: 'no-savings', contentType },
    }
  }
  const afterText = indexes.map((index) => {
    const message = next[index]
    return message === undefined ? '' : messageText(message)
  }).join('\n')
  const tokensAfter = countTokens(afterText)
  const saving = tokensBefore === 0 ? 0 : (tokensBefore - tokensAfter) / tokensBefore
  if (tokensAfter >= tokensBefore || saving < profile.minSavings) {
    return {
      messages,
      result: { applied: false, stage: profile.stage, tokensBefore, tokensAfter: tokensBefore, reason: 'below-min-savings', contentType },
    }
  }
  const result: CompressionResult = {
    applied: true,
    stage: profile.stage,
    tokensBefore,
    tokensAfter,
    instructionSurvival: instructionSurvival(beforeText, afterText),
    contentType,
  }
  return { messages: next, result }
}
