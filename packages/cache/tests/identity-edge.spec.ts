// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@aifudogs/gateway-core'
import {
  breakEvenReads,
  cacheableTokens,
  cacheEconomics,
  cacheKey,
  cacheStyleFor,
  canonicalRequestHash,
  canonicalRequestText,
  canonicalValue,
  planPrefix,
  prefixHashFor,
  segmentPrefix,
} from '@aifudogs/gateway-cache'

/**
 * The identity, plan and segmentation guards (D-C1, D-C3, D-C7).
 *
 * A cache key that silently accepts a bad input is a cross-tenant read waiting
 * to happen; a plan that silently ignores a field is a hit-rate bug. These
 * cases pin the guards and the fields the happy paths do not touch.
 */

describe('the plan guards (D-C1, D-C3)', () => {
  it('rounds a token count down to the provider grid without exceeding it', () => {
    expect(cacheableTokens(1_900, { increment: 128 })).toBe(1_792)
    expect(cacheableTokens(127, { increment: 128 })).toBe(0)
    expect(cacheableTokens(-5, { increment: 128 })).toBe(0)
    // An increment of zero cannot divide; the floor of one keeps the grid valid.
    expect(cacheableTokens(100, { increment: 0 })).toBe(100)
  })

  it('maps a provider family to its wire style, defaulting to OpenAI', () => {
    expect(cacheStyleFor('none')).toBe('none')
    expect(cacheStyleFor(' Anthropic ')).toBe('anthropic')
    expect(cacheStyleFor('claude-3-5')).toBe('anthropic')
    expect(cacheStyleFor('azure-openai')).toBe('openai')
  })

  it('refuses to plan without a namespace', () => {
    expect(() => planPrefix({ messages: [{ role: 'user', content: 'hi' }] }, { namespace: '' }))
      .toThrow('a cache plan needs a namespace')
  })

  it('takes the wire style from the policy, and OpenAI when neither names one', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]
    const fromPolicy = planPrefix({ messages }, { namespace: 'acme', policy: { style: 'anthropic' } })
    expect(fromPolicy.style).toBe('anthropic')
    expect(fromPolicy.increment).toBe(1)

    const byDefault = planPrefix({ messages }, { namespace: 'acme' })
    expect(byDefault.style).toBe('openai')
    expect(byDefault.increment).toBe(128)
  })

  it('says a family with no cache mechanism has no cacheable prefix', () => {
    const plan = planPrefix({ messages: [{ role: 'user', content: 'hi' }] }, {
      namespace: 'acme',
      style: 'none',
      policy: { minPrefixTokens: 0 },
    })
    expect(plan.eligible).toBe(false)
    expect(plan.reason).toBe('the provider family has no cacheable prefix mechanism')
  })
})

describe('canonical identity guards (D-C3, D-C7)', () => {
  it('drops an undefined parameter instead of hashing its absence as a value', () => {
    const base = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }], metadata: new Map<string, unknown>() }
    expect(canonicalRequestText({ ...base, parameters: { temperature: undefined } })).toBe(canonicalRequestText(base))
    expect(canonicalValue({ b: 1, a: undefined })).toEqual({ b: 1 })
  })

  it('covers the multimodal parts and the tool-call fields of a message', () => {
    const hashOf = (message: ChatMessage): string =>
      canonicalRequestHash({ model: 'm', messages: [message], metadata: new Map() })
    const plain = hashOf({ role: 'user', content: 'hi' })
    const withParts = hashOf({
      role: 'user',
      content: 'hi',
      parts: [{ type: 'image_url', imageUrl: { url: 'https://example.test/x.png' } }],
    })
    const withCall = hashOf({ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'search', arguments: '{}' }] })
    const withResult = hashOf({ role: 'tool', content: 'result', toolCallId: 'c1' })
    expect(new Set([plain, withParts, withCall, withResult]).size).toBe(4)
  })

  it('refuses a key without a valid salt version, invalidation id or namespace', () => {
    const input = { saltVersion: 1, invalidationId: '1', namespace: 'acme', provider: 'p', servedModel: 'm', requestHash: 'h' }
    expect(() => cacheKey({ ...input, saltVersion: -1 })).toThrow('a cache key salt version must be a non-negative integer')
    expect(() => cacheKey({ ...input, saltVersion: 1.5 })).toThrow('a cache key salt version must be a non-negative integer')
    expect(() => cacheKey({ ...input, invalidationId: '' })).toThrow('a cache key needs an invalidation id')
    expect(() => cacheKey({ ...input, namespace: '' })).toThrow('a cache key needs a namespace')
    expect(() => prefixHashFor('', 'stable')).toThrow('a prefix hash needs a namespace')
  })
})

describe('prefix segmentation on tool turns', () => {
  it('folds a tool call and its result into the stable prefix', () => {
    const call: ChatMessage = { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'search', arguments: '{"q":"a"}' }] }
    const result: ChatMessage = { role: 'tool', content: 'result', toolCallId: 'c1' }
    const turn: ChatMessage = { role: 'user', content: 'next' }
    const first = segmentPrefix([call, result, turn])
    expect(first.stableMessages).toHaveLength(2)
    expect(first.stableText).toContain('c1:search:{"q":"a"}')
    expect(first.stableText).toContain('tool:c1')

    // A different argument is a different prefix: the tool call is content.
    const changed = segmentPrefix([{ ...call, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"q":"b"}' }] }, result, turn])
    expect(prefixHashFor('acme', changed.stableText)).not.toBe(prefixHashFor('acme', first.stableText))
  })

  it('treats a conversation with no user turn as entirely stable', () => {
    const segmentation = segmentPrefix([{ role: 'system', content: 's' }, { role: 'assistant', content: 'a' }])
    expect(segmentation.stableMessages).toHaveLength(2)
    expect(segmentation.variableMessages).toEqual([])
  })

  it('keeps a leading developer instruction stable even when it is the only message', () => {
    const segmentation = segmentPrefix([{ role: 'developer', content: 'be careful' }])
    expect(segmentation.stableMessages).toHaveLength(1)
    expect(segmentation.variableMessages).toEqual([])
  })
})

describe('the economics guards', () => {
  it('refuses multipliers that cannot describe a saving', () => {
    expect(() => breakEvenReads({ writeMultiplier: 0.5, readMultiplier: 0.1 })).toThrow('a cache write multiplier cannot be below 1')
    expect(() => breakEvenReads({ writeMultiplier: 1.25, readMultiplier: 1 })).toThrow('a cache read multiplier must be in [0, 1)')
    expect(() => breakEvenReads({ writeMultiplier: 1.25, readMultiplier: -0.1 })).toThrow('a cache read multiplier must be in [0, 1)')
    expect(() => cacheEconomics({
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      inputPer1M: 10,
      prefixTokens: 100,
      calls: 0,
    })).toThrow('a cache scenario needs at least one call')
  })
})
