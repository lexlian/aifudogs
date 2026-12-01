// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  belowMinimumReason,
  cacheableTokens,
  checkMinPrefix,
  minPrefixVerdict,
  planPrefix,
} from '@aifudogs/gateway-cache'

/**
 * One below-minimum verdict, one invalid-increment policy.
 *
 * `plan.ts` owns the reason and the rounding; `min-prefix.ts` is a formatting
 * adapter over it. These tests pin the byte equality of the two surfaces and
 * the single coercion rule for a non-positive increment (the plan guard still
 * refuses such an increment at plan time, which is pinned in cache.spec.ts).
 */

describe('one below-minimum verdict', () => {
  const cases: ReadonlyArray<{ readonly tokens: number; readonly minimum: number }> = [
    { tokens: 1, minimum: 1_024 },
    { tokens: 900, minimum: 1_024 },
    { tokens: 1_023, minimum: 1_024 },
    { tokens: 255, minimum: 256 },
    { tokens: 2_047, minimum: 2_048 },
  ]

  it.each(cases)('checkMinPrefix($tokens,$minimum).warning byte-equals the plan reason', ({ tokens, minimum }) => {
    const plan = planPrefix(
      { messages: [{ role: 'user', content: 'x' }] },
      {
        namespace: 'acme',
        style: 'openai',
        policy: { minPrefixTokens: minimum },
        countTokens: () => tokens,
      },
    )
    const check = checkMinPrefix(tokens, { minimum, increment: 128 })
    expect(plan.eligible).toBe(false)
    expect(check.cacheable).toBe(false)
    expect(check.warning).toBeDefined()
    expect(check.warning).toBe(plan.reason)
    expect(check.warning).toBe(belowMinimumReason(tokens, minimum))
    expect(minPrefixVerdict(tokens, minimum)).toEqual({ cacheable: false, reason: belowMinimumReason(tokens, minimum) })
  })

  it('owns the reason string in one declaration', () => {
    expect(belowMinimumReason(900, 1_024))
      .toBe('the stable prefix is 900 tokens, below the 1024-token cache minimum; a breakpoint will not help')
  })

  it('reports a cacheable prefix without a warning', () => {
    expect(minPrefixVerdict(1_024, 1_024)).toEqual({ cacheable: true })
    const check = checkMinPrefix(2_000, { minimum: 1_024, increment: 128 })
    expect(check.cacheable).toBe(true)
    expect(check.warning).toBeUndefined()
    expect(check.cacheableTokens).toBe(1_920)
  })

  it('applies one invalid-increment policy: round down on a floor of one', () => {
    for (const increment of [0, -8]) {
      // The adapter delegates to the plan helper; it no longer throws its own.
      const check = checkMinPrefix(100, { increment })
      expect(check.cacheableTokens).toBe(cacheableTokens(100, { increment }))
      expect(check.cacheableTokens).toBe(100)
      // The plan guard itself still refuses a non-positive increment at plan time.
      expect(() => planPrefix(
        { messages: [{ role: 'user', content: 'x' }] },
        { namespace: 'acme', style: 'openai', policy: { increment } },
      )).toThrow(/cache increment/)
    }
  })
})
