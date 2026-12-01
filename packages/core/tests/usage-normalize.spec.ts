// SPDX-License-Identifier: Apache-2.0
/**
 * Provider usage normalization: the disjoint billing classes.
 *
 * The invariant is that the four classes (ordinary input, cache read, cache
 * write, output) never overlap, and that the *sum* of what a provider did not
 * report is zero rather than a guess. A gateway that folds a cache hit into
 * ordinary input bills it at the full rate, so each shape's fallback path is
 * asserted with an exact object rather than a partial match.
 */

import { describe, expect, it } from 'vitest'
import {
  canonicalFromClasses,
  classesFromCanonical,
  normalizeUsage,
} from '../src/usage-normalize.ts'

describe('the Anthropic usage shape boundaries', () => {
  it('reports zero for every class a block omits', () => {
    expect(normalizeUsage('anthropic', {})).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      total: 0,
    })
  })

  it('splits a write TTL that only the five-minute class reported', () => {
    expect(normalizeUsage('anthropic', {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: 7 },
    })).toEqual({
      input: 10,
      cacheRead: 0,
      cacheWrite: 7,
      cacheWriteTtls: [{ ttl: '5m', tokens: 7 }],
      output: 5,
      reasoning: 0,
      total: 22,
    })
  })

  it('splits a write TTL that only the one-hour class reported', () => {
    expect(normalizeUsage('anthropic', {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_1h_input_tokens: 7 },
    })).toMatchObject({
      cacheWrite: 7,
      cacheWriteTtls: [{ ttl: '1h', tokens: 7 }],
    })
  })

  it('bills a write total with no lifetime split as the five-minute class', () => {
    expect(normalizeUsage('anthropic', {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 9,
    })).toMatchObject({
      cacheWrite: 9,
      cacheWriteTtls: [{ ttl: '5m', tokens: 9 }],
    })
  })
})

describe('the Gemini usage shape', () => {
  it('subtracts the cached prefix and keeps the provider total', () => {
    expect(normalizeUsage('gemini', {
      prompt_token_count: 100,
      cached_content_token_count: 40,
      candidates_token_count: 20,
      total_token_count: 120,
    })).toEqual({
      input: 60,
      cacheRead: 40,
      cacheWrite: 0,
      output: 20,
      reasoning: 0,
      total: 120,
    })
  })

  it('clamps a cached prefix larger than the prompt and derives the total', () => {
    const classes = normalizeUsage('gemini', {
      prompt_token_count: 10,
      cached_content_token_count: 40,
      candidates_token_count: 20,
    })
    expect(classes).toMatchObject({ input: 0, cacheRead: 40, output: 20 })
    expect(classes.total).toBe(60)
  })

  it('reports zero for a Gemini block that carries no counters', () => {
    expect(normalizeUsage('gemini', {})).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      total: 0,
    })
  })
})

describe('the OpenAI usage shape fallbacks', () => {
  it('reads the alternate key names and derives the total', () => {
    expect(normalizeUsage('openai', { input_tokens: 10, output_tokens: 5 })).toEqual({
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
      reasoning: 0,
      total: 15,
    })
  })

  it('reports an empty block as all zeroes', () => {
    expect(normalizeUsage('openai', {})).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      total: 0,
    })
  })

  it('reports a twelve-hour write without inventing a thirty-minute class', () => {
    expect(normalizeUsage('openai', {
      prompt_tokens: 100,
      completion_tokens: 5,
      cache_write_tokens: 30,
      prompt_tokens_details: { cache_write_tokens_details: { ttl_12h_tokens: 30 } },
    })).toMatchObject({
      input: 70,
      cacheWrite: 30,
      cacheWriteTtls: [{ ttl: '12h', tokens: 30 }],
    })
  })

  it('keeps both write lifetimes in the order the shape defines', () => {
    expect(normalizeUsage('openai', {
      prompt_tokens: 100,
      completion_tokens: 5,
      cache_write_tokens: 50,
      prompt_tokens_details: {
        cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 30 },
      },
    })).toMatchObject({
      cacheWrite: 50,
      cacheWriteTtls: [
        { ttl: '30m', tokens: 20 },
        { ttl: '12h', tokens: 30 },
      ],
    })
  })

  it('bills a thirty-minute-only split without inventing a twelve-hour class', () => {
    expect(normalizeUsage('openai', {
      prompt_tokens: 100,
      completion_tokens: 5,
      cache_write_tokens: 20,
      prompt_tokens_details: { cache_write_tokens_details: { ttl_30m_tokens: 20 } },
    })).toMatchObject({ cacheWriteTtls: [{ ttl: '30m', tokens: 20 }] })
  })

  it('bills a write total with no lifetime split as the thirty-minute class', () => {
    expect(normalizeUsage('openai', {
      prompt_tokens: 100,
      completion_tokens: 5,
      cache_write_tokens: 30,
    })).toMatchObject({
      input: 70,
      cacheWrite: 30,
      cacheWriteTtls: [{ ttl: '30m', tokens: 30 }],
    })
  })
})

describe('the canonical round trip', () => {
  it('synthesizes a `none` write class when only the total is known', () => {
    expect(classesFromCanonical({ inputTokens: 100, outputTokens: 10, cacheWriteTokens: 20 }))
      .toMatchObject({
        input: 80,
        cacheWrite: 20,
        cacheWriteTtls: [{ ttl: 'none', tokens: 20 }],
        total: 110,
      })
  })

  it('keeps a reported write split verbatim', () => {
    expect(classesFromCanonical({
      inputTokens: 100,
      outputTokens: 10,
      cacheWriteTokens: 20,
      cacheWriteTtls: [{ ttl: '5m', tokens: 20 }],
    })).toMatchObject({ cacheWriteTtls: [{ ttl: '5m', tokens: 20 }] })
  })

  it('falls back to the synthesized class when the split is an empty list', () => {
    expect(classesFromCanonical({
      inputTokens: 100,
      outputTokens: 10,
      cacheWriteTokens: 20,
      cacheWriteTtls: [],
    })).toMatchObject({ cacheWriteTtls: [{ ttl: 'none', tokens: 20 }] })
  })

  it('omits the total when neither the usage nor the sum carries one', () => {
    const usage = canonicalFromClasses({ input: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0 })
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect('totalTokens' in usage).toBe(false)
  })

  it('leaves a plain canonical usage without cache classes untouched', () => {
    expect(classesFromCanonical({ inputTokens: 10, outputTokens: 5 })).toEqual({
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
      reasoning: 0,
      total: 15,
    })
  })

  it('renders every populated class back onto the canonical usage', () => {
    expect(canonicalFromClasses({
      input: 10,
      cacheRead: 3,
      cacheWrite: 4,
      cacheWriteTtls: [{ ttl: '1h', tokens: 4 }],
      output: 5,
      reasoning: 2,
      total: 22,
    })).toEqual({
      inputTokens: 17,
      outputTokens: 5,
      totalTokens: 22,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      cacheWriteTtls: [{ ttl: '1h', tokens: 4 }],
      reasoningTokens: 2,
    })
  })
})
