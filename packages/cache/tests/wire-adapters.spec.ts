// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { applyAnthropicBreakpoints, applyOpenAiCacheFields, anthropicPrefixInput, canonicalJson } from '@aifudogs/gateway-cache'
import type { AnthropicBody, PrefixPlan } from '@aifudogs/gateway-cache'

/**
 * The wire adapters' edge cases (D-C1, D-C4).
 *
 * The main suite covers the two happy paths. These cases are about the shapes a
 * real body arrives in: content blocks instead of a string, a plan that asks
 * for a position the body does not have, and a caller who already wrote the
 * field the adapter would write.
 */

/** A plan, overridable per case. */
function plan(overrides: Partial<PrefixPlan> = {}): PrefixPlan {
  return {
    namespace: 'acme',
    prefixHash: 'prefix-hash',
    toolSchemaHash: 'tool-hash',
    stableText: 'stable',
    stableChars: 6,
    stableTokens: 2,
    minimum: 0,
    increment: 1,
    eligible: true,
    style: 'openai',
    targets: { system: false },
    breakpointCount: 0,
    ...overrides,
  }
}

describe('the OpenAI adapter on block content (D-C1)', () => {
  it('marks the last block of an array content and stringifies a non-object block', () => {
    const body = {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, 'raw'] }],
    }
    const result = applyOpenAiCacheFields(body, plan({ targets: { system: false, lastStableMessageIndex: 0 } }), { mode: 'explicit' })
    expect(result.body.messages?.[0]?.content).toEqual([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'raw', prompt_cache_breakpoint: { type: 'ephemeral' } },
    ])
    // The caller's body is untouched: the transform clones.
    expect(body.messages[0]?.content).toEqual([{ type: 'text', text: 'a' }, 'raw'])
  })

  it('leaves an empty block list and a missing content unmarked', () => {
    const empty = applyOpenAiCacheFields(
      { messages: [{ role: 'user', content: [] }] },
      plan({ targets: { system: false, lastStableMessageIndex: 0 } }),
      { mode: 'explicit' },
    )
    expect(empty.body.messages?.[0]?.content).toEqual([])

    const absent = applyOpenAiCacheFields(
      { messages: [{ role: 'user' }] },
      plan({ targets: { system: false, lastStableMessageIndex: 0 } }),
      { mode: 'explicit' },
    )
    expect(absent.body.messages?.[0]).toEqual({ role: 'user' })
  })

  it('does not mark when the budget is zero or the position is outside the body', () => {
    const body = { messages: [{ role: 'user', content: 'hi' }] }
    const noBudget = applyOpenAiCacheFields(body, plan({ targets: { system: false, lastStableMessageIndex: 0 } }), {
      mode: 'explicit',
      maxBreakpoints: 0,
    })
    expect(noBudget.body.messages?.[0]?.content).toBe('hi')

    const outside = applyOpenAiCacheFields(body, plan({ targets: { system: false, lastStableMessageIndex: 5 } }), { mode: 'explicit' })
    expect(outside.body.messages?.[0]?.content).toBe('hi')
  })

  it('skips a plan for another wire family or below the minimum', () => {
    const body = { messages: [{ role: 'user', content: 'hi' }] }
    expect(applyOpenAiCacheFields(body, plan({ style: 'anthropic' }))).toMatchObject({ changed: false, skipped: 'unsupported-style' })
    expect(applyOpenAiCacheFields(body, plan({ eligible: false }))).toMatchObject({ changed: false, skipped: 'below-minimum' })
  })

  it('keeps a caller-supplied options block and defaults the TTL it writes', () => {
    const kept = applyOpenAiCacheFields(
      { prompt_cache_options: { mode: 'explicit', ttl: '12h' } },
      plan(),
      { supportsOptions: true, mode: 'implicit' },
    )
    expect(kept.body.prompt_cache_options).toEqual({ mode: 'explicit', ttl: '12h' })

    const written = applyOpenAiCacheFields({}, plan(), { supportsOptions: true })
    expect(written.body.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '30m' })
  })

  it('canonicalizes a message list with sorted keys and no body wrapper', () => {
    // The body-text wrapper is gone; the canonical serializer in
    // canonical.ts is the one home for request text. These bytes are the
    // ones the deleted wrapper used to produce.
    expect(canonicalJson([])).toBe('[]')
    expect(canonicalJson([{ role: 'user', content: 'hi' }])).toBe('[{"content":"hi","role":"user"}]')
  })
})

describe('the Anthropic adapter on the shapes a body arrives in (D-C1, D-C4)', () => {
  it('reads a system block list, dropping blocks that carry no text', () => {
    const input = anthropicPrefixInput({
      system: [{ type: 'text', text: 'first' }, { type: 'image', source: { data: 'x' } }, { type: 'text', text: '' }, { type: 'text', text: 'second' }],
    })
    expect(input.system).toBe('first\nsecond')
    expect(input.messages).toEqual([])
    expect(input).not.toHaveProperty('tools')
  })

  it('serializes a non-text block into the message text', () => {
    const input = anthropicPrefixInput({
      messages: [{ role: 'assistant', content: [{ type: 'image', source: { data: 'x' } }, { type: 'text', text: 'caption' }] }],
    })
    expect(input.messages).toHaveLength(1)
    expect(input.messages[0]?.role).toBe('assistant')
    // A block without text contributes its canonical JSON, not an empty string.
    expect(input.messages[0]?.content).toContain('{"source":{"data":"x"},"type":"image"}')
    expect(input.messages[0]?.content).toContain('caption')
  })

  it('skips a plan for another wire family', () => {
    const body: AnthropicBody = { messages: [{ role: 'user', content: 'hi' }] }
    expect(applyAnthropicBreakpoints(body, plan({ style: 'openai' }))).toMatchObject({ breakpoints: 0, skipped: 'unsupported-style' })
  })

  it('marks nothing when the plan names a tool region the body does not carry', () => {
    const body: AnthropicBody = { messages: [{ role: 'user', content: 'hi' }] }
    const result = applyAnthropicBreakpoints(body, plan({ style: 'anthropic', targets: { system: false, toolIndex: 2 } }))
    expect(result).toMatchObject({ breakpoints: 0, skipped: 'nothing-to-mark' })
  })

  it('turns a string system prompt into the block a marker needs', () => {
    const body: AnthropicBody = { system: 'You are helpful.', messages: [{ role: 'user', content: 'hi' }] }
    const result = applyAnthropicBreakpoints(body, plan({ style: 'anthropic', targets: { system: true } }))
    expect(result.breakpoints).toBe(1)
    expect(result.body.system).toEqual([{ type: 'text', text: 'You are helpful.', cache_control: { type: 'ephemeral', ttl: '5m' } }])
  })

  it('marks nothing when the plan asks for a system prompt the body does not have', () => {
    const body: AnthropicBody = { messages: [{ role: 'user', content: 'hi' }] }
    expect(applyAnthropicBreakpoints(body, plan({ style: 'anthropic', targets: { system: true } })))
      .toMatchObject({ breakpoints: 0, skipped: 'nothing-to-mark' })
    // An empty block list is the same absence.
    expect(applyAnthropicBreakpoints({ ...body, system: [] }, plan({ style: 'anthropic', targets: { system: true } })))
      .toMatchObject({ breakpoints: 0, skipped: 'nothing-to-mark' })
  })

  it('marks nothing on an empty message block list or an out-of-range index', () => {
    const empty: AnthropicBody = { messages: [{ role: 'user', content: [] }] }
    expect(applyAnthropicBreakpoints(empty, plan({ style: 'anthropic', targets: { system: false, lastStableMessageIndex: 0 } })))
      .toMatchObject({ breakpoints: 0, skipped: 'nothing-to-mark' })

    const outside: AnthropicBody = { messages: [{ role: 'user', content: 'hi' }] }
    expect(applyAnthropicBreakpoints(outside, plan({ style: 'anthropic', targets: { system: false, lastStableMessageIndex: 3 } })))
      .toMatchObject({ breakpoints: 0, skipped: 'nothing-to-mark' })
  })

  it('completes a client marker that omitted its TTL, keeping the client type', () => {
    const body: AnthropicBody = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }] }
    const result = applyAnthropicBreakpoints(body, plan({ style: 'anthropic', targets: { system: false, lastStableMessageIndex: 0 } }), { ttl: '1h' })
    const blocks = result.body.messages?.[0]?.content as Array<Record<string, unknown>>
    expect(blocks[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
  })

  it('places no marker when the budget is zero', () => {
    const body: AnthropicBody = { system: 'You are helpful.', messages: [{ role: 'user', content: 'hi' }] }
    expect(applyAnthropicBreakpoints(body, plan({ style: 'anthropic', targets: { system: true } }), { maxBreakpoints: 0 }))
      .toMatchObject({ breakpoints: 0, skipped: 'nothing-to-mark' })
  })
})
