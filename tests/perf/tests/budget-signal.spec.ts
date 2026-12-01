// SPDX-License-Identifier: Apache-2.0
/** The driver reads budget facts the OpenAI wire contract does not carry. */

import { describe, expect, it } from 'vitest'
import { budgetSignalFrom, parseBudgetRefusal, parseBudgetWarnings } from '../lib/budget-signal.ts'

describe('perf budget signal parsing', () => {
  it('parses one warning header entry', () => {
    expect(parseBudgetWarnings('scope=budget-tag/batch; remaining=900; window=2026-11-19')).toEqual([{
      scope: 'budget-tag/batch', remaining: 900, window: '2026-11-19',
      raw: 'scope=budget-tag/batch; remaining=900; window=2026-11-19',
    }])
  })

  it('splits comma-joined warnings and ignores malformed entries', () => {
    const warnings = parseBudgetWarnings(
      'scope=budget-tag/a; remaining=1; window=d, nonsense, scope=budget-tag/b; remaining=2; window=d',
    )
    expect(warnings.map(warning => warning.scope)).toEqual(['budget-tag/a', 'budget-tag/b'])
    expect(warnings.map(warning => warning.remaining)).toEqual([1, 2])
  })

  it('returns no warnings for an absent header', () => {
    expect(parseBudgetWarnings(null)).toEqual([])
    expect(parseBudgetWarnings('   ')).toEqual([])
  })

  it('parses a 402 budget_exceeded envelope with its details', () => {
    const refusal = parseBudgetRefusal(402, {
      type: 'error',
      error: {
        code: 'budget_exceeded',
        message: 'the budget tag "batch" has no headroom for daily',
        details: { targetId: 'batch', limit: 200000, used: 113900, requested: 102700 },
      },
    })
    expect(refusal).toEqual({
      code: 'budget_exceeded',
      message: 'the budget tag "batch" has no headroom for daily',
      details: { targetId: 'batch', limit: 200000, used: 113900, requested: 102700 },
    })
  })

  it('parses a bare 429 rate_limited envelope and ignores unrelated errors', () => {
    expect(parseBudgetRefusal(429, { code: 'rate_limited', details: { scope: 'RPM budget-tag/batch' } })?.code)
      .toBe('rate_limited')
    expect(parseBudgetRefusal(200, { code: 'budget_exceeded' })).toBeUndefined()
    expect(parseBudgetRefusal(402, { error: { code: 'invalid_request' } })).toBeUndefined()
  })

  it('combines warnings and a refusal from one response', () => {
    const signal = budgetSignalFrom(402, 'scope=budget-tag/batch; remaining=0; window=d', {
      error: { code: 'budget_exceeded', details: { used: 100 } },
    })
    expect(signal.warnings).toHaveLength(1)
    expect(signal.refusal?.code).toBe('budget_exceeded')
  })
})
