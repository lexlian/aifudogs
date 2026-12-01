// SPDX-License-Identifier: Apache-2.0
/**
 * Behavioural tests for the branch outcomes the stage-1 suite never exercised.
 *
 * Each case drives the public seam (`compressMessages` / `resolveProfile` /
 * the `detect.ts` exports) and asserts an observable result, so a future change
 * that removes the condition flips a test rather than silently lowering
 * coverage. Helpers mirror the ones in `compress.spec.ts`.
 */
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@aifudogs/gateway-core'
import {
  DEFAULT_PROFILE,
  compressMessages,
  contentTypeOf,
  isCode,
  isJson,
  resolveProfile,
} from '../src/index.ts'
import type { CompressionProfile } from '../src/index.ts'

const liveProfile = (overrides: Parameters<typeof resolveProfile>[0] = {}) =>
  resolveProfile({ minTokens: 1, minSavings: 0, ...overrides })

function user(content: string): ChatMessage {
  return { role: 'user', content }
}

describe('compressMessages early exits and accounting seam', () => {
  it('returns the stage-off fact before touching the messages', () => {
    const messages = [user('x'.repeat(200))]
    const { messages: out, result } = compressMessages(messages, { profile: resolveProfile({ stage: 'off' }) })
    expect(result).toEqual({
      applied: false,
      stage: 'off',
      tokensBefore: 0,
      tokensAfter: 0,
      reason: 'stage-off',
    })
    expect(out).toBe(messages)
  })

  it('uses an injected token counter for the before/after accounting', () => {
    // The `options.countTokens ?? estimateTokens` non-null path: count lines.
    const repeated = 'A repeated tool result line that is long enough to deduplicate.'
    const content = Array.from({ length: 5 }, () => repeated).join('\n')
    const countTokens = (text: string) => text.split('\n').length
    const { result } = compressMessages([user(content)], { profile: liveProfile(), countTokens })
    expect(result.applied).toBe(true)
    expect(result.tokensBefore).toBe(5)
    expect(result.tokensAfter).toBe(1)
  })

  it('rejects a real saving below a strict minSavings floor', () => {
    // The `saving < profile.minSavings` outcome: text does shrink, but not enough.
    const repeated = 'A repeated tool result line that is long enough to deduplicate.'
    const content = Array.from({ length: 5 }, () => repeated).join('\n')
    const { messages: out, result } = compressMessages([user(content)], {
      profile: liveProfile({ minSavings: 0.99 }),
    })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('below-min-savings')
    expect(result.contentType).toBe('text')
    expect(out[0]!.content).toBe(content)
  })

  it('treats a zero token count as no saving rather than dividing by zero', () => {
    // `tokensBefore === 0` -> saving is forced to 0, so even an unchanged
    // `tokensAfter >= tokensBefore` degrades to below-min-savings.
    const repeated = 'A repeated line long enough to deduplicate safely.'
    const content = Array.from({ length: 4 }, () => repeated).join('\n')
    const { result } = compressMessages([user(content)], {
      profile: resolveProfile({ minTokens: 0, minSavings: 0 }),
      countTokens: () => 0,
    })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('below-min-savings')
    expect(result.tokensBefore).toBe(0)
  })

  it('routes empty content to the none type without a rewrite', () => {
    const { result } = compressMessages([user('')], { profile: resolveProfile({ minTokens: 0 }) })
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('none')
  })
})

describe('resolveProfile validation outcomes', () => {
  it('rejects non-finite rates', () => {
    expect(() => resolveProfile({ rate: Number.NaN })).toThrow(/rate/)
    expect(() => resolveProfile({ rate: Number.POSITIVE_INFINITY })).toThrow(/rate/)
  })

  it('rejects non-integer integer fields', () => {
    expect(() => resolveProfile({ keepHead: 1.5 })).toThrow(/keepHead.*non-negative integer/)
    expect(() => resolveProfile({ maxSignalItems: 2.2 })).toThrow(/maxSignalItems/)
  })

  it('rejects minSavings below zero and non-finite minSavings', () => {
    expect(() => resolveProfile({ minSavings: -0.1 })).toThrow(/minSavings/)
    expect(() => resolveProfile({ minSavings: Number.NaN })).toThrow(/minSavings/)
  })
})

describe('detect.ts outcomes reached through the public exports', () => {
  it('treats bracketed but malformed text as non-JSON (parse failure path)', () => {
    expect(isJson('{"broken": ')).toBe(false)
    expect(contentTypeOf('{"broken": ')).toBe('text')
  })

  it('lowers the code-density threshold inside a fenced block', () => {
    const body = [
      'const a = 1',
      'function f() {',
      'return 2',
      'the quick brown fox jumps over the lazy dog 1',
      'the quick brown fox jumps over the lazy dog 2',
      'the quick brown fox jumps over the lazy dog 3',
      'the quick brown fox jumps over the lazy dog 4',
      'the quick brown fox jumps over the lazy dog 5',
      'the quick brown fox jumps over the lazy dog 6',
      'the quick brown fox jumps over the lazy dog 7',
      'the quick brown fox jumps over the lazy dog 8',
    ].join('\n')
    const fenced = `\`\`\`ts\n${body}\n\`\`\``
    expect(isCode(fenced)).toBe(true)
    expect(isCode(body)).toBe(false)
  })
})

describe('pruneJson outcomes', () => {
  it('emits a singular string omission marker for a primitive array', () => {
    // keepHead=3 keeps indices 0-2, the signal at 3 is kept, keepTail=3 keeps
    // 5-7, leaving exactly one (long) omitted item at index 4.
    const items = [
      'a', 'b', 'c',
      'WARNING check',
      'x'.repeat(300),
      'f', 'g', 'h',
    ]
    const { messages, result } = compressMessages([user(JSON.stringify(items))], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('json')
    expect(messages[0]!.content).toContain('[aifudogs: omitted 1 item]')
    expect(messages[0]!.content).not.toContain('omitted 1 items')
  })

  it('emits a plural string omission marker for several omitted primitives', () => {
    const items = Array.from({ length: 10 }, (_, index) =>
      index < 3 || index > 6 ? 'short' : 'y'.repeat(120))
    const { messages, result } = compressMessages([user(JSON.stringify(items))], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(messages[0]!.content).toContain('[aifudogs: omitted 4 items]')
  })

  it('keeps JSON null values when pruning object members', () => {
    const payload = JSON.stringify(
      Array.from({ length: 10 }, (_, index) => ({
        id: index,
        meta: null,
        message: index === 7 ? 'fatal: upstream reset' : 'result ok',
      })),
    )
    const { messages, result } = compressMessages([user(payload)], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    const parsed = JSON.parse(messages[0]!.content) as Array<Record<string, unknown>>
    expect(parsed.length).toBeLessThan(10)
    expect(parsed.find(item => item.message === 'fatal: upstream reset')?.meta).toBeNull()
  })

  it('does not prune an array nested past the depth bound', () => {
    // The array of ten numbers lives at depth 5; without the `depth > 4` guard
    // it would be elided and the pass would apply.
    const payload = JSON.stringify({ a: { b: { c: { d: { e: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] } } } } })
    const { messages, result } = compressMessages([user(payload)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(messages[0]!.content).toBe(payload)
  })

  it('stops keeping signal items at maxSignalItems', () => {
    const items = Array.from({ length: 20 }, (_, index) => `ERROR event ${index}`)
    const { messages, result } = compressMessages([user(JSON.stringify(items))], {
      profile: liveProfile({ maxSignalItems: 2, keepHead: 0, keepTail: 0 }),
    })
    expect(result.applied).toBe(true)
    const kept = messages[0]!.content.match(/ERROR event/g) ?? []
    expect(kept).toHaveLength(2)
    expect(messages[0]!.content).toContain('[aifudogs: omitted')
  })

  it('keeps every item when head, tail and signals already cover the array', () => {
    // keepHead=3 + keepTail=3 covers six of eight items; the two signal items
    // at indices 3 and 4 cover the rest, so no omission marker is emitted.
    const items = ['a', 'b', 'c', 'ERROR middle one', 'ERROR middle two', 'f', 'g', 'h']
    const payload = JSON.stringify(items)
    const { result } = compressMessages([user(payload)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('json')
  })

  it('leaves a compact JSON document unchanged when no items are elided', () => {
    const payload = JSON.stringify([1, 2, 3, 4])
    const { result } = compressMessages([user(payload)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('json')
  })
})

describe('compressLog outcomes', () => {
  it('elides blank and long filler lines between kept log records', () => {
    const filler = `2026-01-01T00:00:0XZ INFO ${'x'.repeat(120)}`
    const lines = [
      '2026-01-01T00:00:00Z INFO begin',
      '2026-01-01T00:00:01Z INFO init',
      '2026-01-01T00:00:02Z INFO ready',
      filler,
      '',
      filler,
      '2026-01-01T00:00:03Z INFO work',
      '2026-01-01T00:00:04Z INFO done',
      '2026-01-01T00:00:05Z INFO end',
    ]
    const { messages, result } = compressMessages([user(lines.join('\n'))], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('log')
    expect(messages[0]!.content).toContain('[aifudogs: omitted 3 lines]')
    expect(messages[0]!.content).not.toContain('x'.repeat(120))
  })

  it('stops keeping signal lines at maxSignalItems', () => {
    // INFO filler lines are log records (so isLog holds) but are not signals
    // and are spaced more than four lines apart, so they are not continuations.
    const filler = 'x'.repeat(120)
    const lines: string[] = []
    for (let signal = 0; signal < 3; signal++) {
      lines.push(`2026-01-01T00:0${signal}:00Z ERROR event ${signal}`)
      for (let fillerIndex = 0; fillerIndex < 4; fillerIndex++) {
        lines.push(`2026-01-01T00:0${signal}:0${fillerIndex + 1}Z INFO ${filler}`)
      }
    }
    const { messages, result } = compressMessages([user(lines.join('\n'))], {
      profile: liveProfile({ maxSignalItems: 2, keepHead: 0, keepTail: 1 }),
    })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('log')
    expect(messages[0]!.content.match(/ERROR event/g) ?? []).toHaveLength(2)
    expect(messages[0]!.content).toContain('[aifudogs: omitted')
  })

  it('keepTail:0 elides the tail instead of keeping every line (regression)', () => {
    // Regression for slice(-profile.keepTail) with keepTail === 0: -0 === 0,
    // so slice(0) kept EVERY line and "keep last 0 lines" silently disabled
    // log compression (applied=false, no-savings). Same repro as the keepTail:1
    // case above: three ERROR events, each followed by four long INFO fillers.
    const filler = 'x'.repeat(120)
    const lines: string[] = []
    for (let signal = 0; signal < 3; signal++) {
      lines.push(`2026-01-01T00:0${signal}:00Z ERROR event ${signal}`)
      for (let fillerIndex = 0; fillerIndex < 4; fillerIndex++) {
        lines.push(`2026-01-01T00:0${signal}:0${fillerIndex + 1}Z INFO ${filler}`)
      }
    }
    const input = lines.join('\n')

    const { messages, result } = compressMessages([user(input)], {
      profile: liveProfile({ maxSignalItems: 2, keepHead: 0, keepTail: 0 }),
    })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('log')
    const compressed = messages[0]!.content
    expect(compressed.length).toBeLessThan(input.length)
    expect(compressed).not.toContain(filler)
    expect(compressed.match(/ERROR event/g) ?? []).toHaveLength(2)
    expect(compressed).toContain('[aifudogs: omitted')
  })

  it('leaves a short log unchanged when head and tail cover every line', () => {
    const logs = [
      '2026-01-01T00:00:00Z INFO a',
      '2026-01-01T00:00:01Z INFO b',
      '2026-01-01T00:00:02Z INFO c',
      '2026-01-01T00:00:03Z INFO d',
    ].join('\n')
    const { result } = compressMessages([user(logs)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('log')
  })
})

describe('dedupeText outcomes', () => {
  it('does not dedupe short duplicate lines', () => {
    const content = Array.from({ length: 6 }, () => 'short').join('\n')
    const { messages, result } = compressMessages([user(content)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('text')
    expect(messages[0]!.content).toBe(content)
  })

  it('normalises trailing whitespace and collapses a consecutive blank run', () => {
    const content = [
      'first unique sentence here   ',
      '   ',
      '\t',
      'second unique sentence here',
      'third unique sentence here',
    ].join('\n')
    const { messages, result } = compressMessages([user(content)], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(messages[0]!.content).toBe(
      'first unique sentence here\n\nsecond unique sentence here\nthird unique sentence here',
    )
  })

  it('reports instruction survival below one when instruction lines are elided', () => {
    const line = 'You must always do the required thing and never skip it.'
    const content = Array.from({ length: 6 }, () => line).join('\n')
    const { result } = compressMessages([user(content)], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(result.instructionSurvival).toBeGreaterThan(0)
    expect(result.instructionSurvival).toBeLessThan(1)
  })

  it('leaves plain text with distinct lines unchanged', () => {
    const content = [
      'A first distinct sentence that is long.',
      'A second distinct sentence that is long.',
      'A third distinct sentence that is long.',
    ].join('\n')
    const { result } = compressMessages([user(content)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('text')
  })
})

describe('message parts and candidate selection outcomes', () => {
  it('leaves a code text part unchanged and rewrites nothing', () => {
    const code = "import x from 'y'\nfunction f() {\n  return 1\n}"
    const message: ChatMessage = { role: 'user', content: '', parts: [{ type: 'text', text: code }] }
    const { messages, result } = compressMessages([message], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-savings')
    expect(result.contentType).toBe('none')
    expect(messages[0]).toBe(message)
  })

  it('rewrites every user/tool message, not just the last, when liveZoneOnly is off', () => {
    // `compressMessages` accepts a profile directly; this exercises the
    // non-live-zone candidate path that resolveProfile refuses to construct.
    const profile: CompressionProfile = {
      ...DEFAULT_PROFILE,
      liveZoneOnly: false,
      minTokens: 0,
      minSavings: 0,
    }
    const repeated = 'A repeated tool result line that is long enough to deduplicate.'
    const compressible = () => Array.from({ length: 5 }, () => repeated).join('\n')
    const messages: ChatMessage[] = [
      user(compressible()),
      { role: 'assistant', content: compressible() },
      { role: 'tool', content: compressible() },
      { role: 'system', content: compressible() },
    ]
    const { messages: out, result } = compressMessages(messages, { profile })
    expect(result.applied).toBe(true)
    expect(out[0]!.content).not.toBe(messages[0]!.content)
    expect(out[1]!.content).toBe(messages[1]!.content)
    expect(out[2]!.content).not.toBe(messages[2]!.content)
    expect(out[3]!.content).toBe(messages[3]!.content)
  })
})
