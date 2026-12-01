// SPDX-License-Identifier: Apache-2.0
/**
 * The OpenAI cache adapter (D-C1).
 *
 * OpenAI caches implicitly: a prompt of 1024+ tokens is hashed and reused,
 * with the provider choosing one breakpoint. Two fields let a gateway
 * influence that without taking over the client's intent:
 *
 * - `prompt_cache_key` is combined with the prefix hash to make routing
 *   stickier. We set it to the **namespace-scoped prefix hash**, so requests
 *   that share a prefix land on the same machine, and two tenants never share
 *   a routing bucket.
 * - `prompt_cache_options` (gpt-5.6+) carries the mode and the lifetime. The
 *   default is `implicit`, which keeps the provider's own breakpoint and only
 *   extends its life. `explicit` is opt-in because it asks the gateway to
 *   place the markers, and that surface moves faster than this component.
 *
 * A client-supplied `prompt_cache_key` or `prompt_cache_options` is kept: the
 * transform merges, never replaces. Only a request that carries neither is
 * given the gateway's values.
 */

import { resolveOpenAiFields } from './plan.ts'
import type { OpenAiCacheMode, OpenAiTtl, PrefixPlan } from './plan.ts'

/** One OpenAI message, as the adapter-compatible body carries it. */
interface OpenAiMessage {
  role?: unknown
  content?: unknown
  [field: string]: unknown
}

/** An OpenAI-compatible request body under construction. */
interface OpenAiBody {
  messages?: OpenAiMessage[]
  prompt_cache_key?: unknown
  prompt_cache_options?: unknown
  [field: string]: unknown
}

/**
 * What the adapter is allowed to write. A caller may hand it the fully
 * resolved config from {@link resolveOpenAiFields}, or a partial object; either
 * way the defaults live in one place (the resolver), never here.
 */
export interface OpenAiCacheOptions {
  /** `implicit` keeps the provider's breakpoint; `explicit` places ours. */
  readonly mode?: OpenAiCacheMode
  /** The cache lifetime, for a model that supports `prompt_cache_options`. */
  readonly ttl?: OpenAiTtl
  /** Whether the model understands `prompt_cache_options` (gpt-5.6+). */
  readonly supportsOptions?: boolean
  /** The maximum explicit markers. */
  readonly maxBreakpoints?: number
}

/** What the transform did. */
export interface OpenAiCacheResult {
  /** The transformed body (a clone; the input is untouched). */
  readonly body: OpenAiBody
  /** Whether any field was written. */
  readonly changed: boolean
  /** Why nothing was written, when nothing was. */
  readonly skipped?: 'below-minimum' | 'unsupported-style'
}

/** Turn a string content into the block form a marker needs. */
function markMessage(message: OpenAiMessage): OpenAiMessage {
  if (typeof message.content === 'string') {
    return {
      ...message,
      content: [{ type: 'text', text: message.content, prompt_cache_breakpoint: { type: 'ephemeral' } }],
    }
  }
  if (Array.isArray(message.content)) {
    const blocks: Array<Record<string, unknown>> = message.content.map(block => (block !== null && typeof block === 'object'
      ? { ...(block as Record<string, unknown>) }
      : { type: 'text', text: String(block) }))
    const last = blocks.length - 1
    if (last >= 0) blocks[last] = { ...blocks[last], prompt_cache_breakpoint: { type: 'ephemeral' } }
    return { ...message, content: blocks }
  }
  return message
}

/**
 * Write the plan into an OpenAI-compatible body.
 * @param input - the body the provider adapter built.
 * @param plan - the plan for this request.
 * @param options - the mode, TTL and model capability.
 * @returns the transformed clone and what it did.
 */
export function applyOpenAiCacheFields(
  input: OpenAiBody,
  plan: PrefixPlan,
  options: OpenAiCacheOptions = {},
): OpenAiCacheResult {
  const body: OpenAiBody = structuredClone(input)
  if (plan.style !== 'openai') return { body, changed: false, skipped: 'unsupported-style' }
  if (!plan.eligible) return { body, changed: false, skipped: 'below-minimum' }

  let changed = false
  // Respect a caller's explicit routing key; only fill an absent one.
  if (body.prompt_cache_key === undefined) {
    body.prompt_cache_key = plan.prefixHash
    changed = true
  }

  // The resolver owns the mode/TTL defaults and the capability gate. Passing a
  // resolved config through is idempotent, so partial callers still get one
  // rule without this adapter restating any literal.
  const resolved = resolveOpenAiFields(options, options.supportsOptions === true)
  if (resolved.supportsOptions && body.prompt_cache_options === undefined) {
    body.prompt_cache_options = { mode: resolved.mode, ttl: resolved.ttl }
    changed = true
  }

  const budget = Math.max(0, options.maxBreakpoints ?? 4)
  const messageIndex = plan.targets.lastStableMessageIndex
  if (resolved.mode === 'explicit' && budget > 0 && messageIndex !== undefined && body.messages !== undefined
    && messageIndex >= 0 && messageIndex < body.messages.length) {
    body.messages = body.messages.map((message, index) => (index === messageIndex ? markMessage(message) : message))
    changed = true
  }

  return { body, changed }
}
