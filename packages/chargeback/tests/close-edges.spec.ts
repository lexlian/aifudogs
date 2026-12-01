// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  assertReconciles,
  closePeriod,
  inPeriod,
  monthOf,
  splitInteger,
} from '../src/index.ts'

/**
 * The close's refusal paths and ordering guarantees.
 *
 * A close that cannot honour a policy must fail loudly: a missing headcount, an
 * unknown policy, or a total that does not match the ledger is a configuration
 * error, never a silently smaller statement.
 */

/** A ledger row with sensible defaults. */
function record(overrides: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    requestId: 'req-1',
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-10T23:00:00.000Z',
    completedAt: '2026-11-11T12:00:00.000Z',
    durationMs: 10,
    costMicros: 1_000,
    attribution: {
      orgId: 'acme',
      path: 'acme/eng',
      budgetTagId: 'batch',
      budgetTagName: 'batch',
      keyId: 'key-1',
    },
    ...overrides,
  }
}

describe('the integer split', () => {
  it('refuses a total that is not a non-negative safe integer', () => {
    expect(() => splitInteger(-1, [1])).toThrow(/non-negative integer/)
    expect(() => splitInteger(1.5, [1])).toThrow(/non-negative integer/)
    expect(() => splitInteger(Number.MAX_SAFE_INTEGER + 1, [1])).toThrow(/non-negative integer/)
  })

  it('splits nothing across no weights', () => {
    expect(splitInteger(7, [])).toEqual([])
  })

  it('treats a non-finite or non-positive weight as zero rather than as a share', () => {
    // Every weight collapses to zero, so the total is shared equally; the
    // remainder tie goes to the lower index.
    expect(splitInteger(6, [Number.NaN, -2, 0])).toEqual([2, 2, 2])
    expect(splitInteger(5, [Number.POSITIVE_INFINITY, 0])).toEqual([3, 2])
  })
})

describe('the close under budget tags and shared keys', () => {
  it('files a row without a tag into unattributed under the budget-tag policy', () => {
    const rows = [
      record({ requestId: 'tagged', costMicros: 1_000 }),
      record({ requestId: 'untagged', costMicros: 500, attribution: { orgId: 'acme', path: 'acme/x' } }),
    ]
    const statement = closePeriod(rows, { period: '2026-11', policy: 'budget-tag' })
    expect(statement.lines).toHaveLength(2)
    expect(statement.lines.find(line => line.budgetTagId === 'batch')).toMatchObject({ costMicros: 1_000 })
    const unattributed = statement.lines.find(line => line.path === 'unattributed')
    expect(unattributed?.costMicros).toBe(500)
    expect(unattributed?.budgetTagId).toBeUndefined()
  })

  it('keeps a row without a key out of a shared-key split and in unattributed', () => {
    const rows = [
      record({ requestId: 'keyed', costMicros: 1_000, attribution: { orgId: 'acme', path: 'acme/a', keyId: 'shared' } }),
      record({ requestId: 'unkeyed', costMicros: 500, attribution: { orgId: 'acme', path: 'acme/b' } }),
    ]
    const statement = closePeriod(rows, { period: '2026-11', policy: 'weighted-token-share' })
    expect(statement.lines.find(line => line.path === 'acme/a')?.costMicros).toBe(1_000)
    expect(statement.lines.find(line => line.path === 'unattributed')?.costMicros).toBe(500)
    expect(statement.totals.costMicros).toBe(1_500)
  })

  it('requires a headcount for every path under headcount-share', () => {
    const rows = [record({ attribution: { orgId: 'acme', path: 'acme/eng', keyId: 'k' } })]
    expect(() => closePeriod(rows, { period: '2026-11', policy: 'headcount-share' }))
      .toThrow(/needs a headcount/)
    expect(() => closePeriod(rows, { period: '2026-11', policy: 'headcount-share', headcounts: { 'acme/eng': 0 } }))
      .toThrow(/no positive headcount/)
    expect(() => closePeriod(rows, { period: '2026-11', policy: 'headcount-share', headcounts: { 'acme/eng': Number.NaN } }))
      .toThrow(/no positive headcount/)
  })

  it('refuses an allocation policy it does not implement', () => {
    expect(() => closePeriod([], { period: '2026-11', policy: 'cost-centre' as never }))
      .toThrow(/is not supported/)
  })
})

describe('the close bookkeeping', () => {
  it('counts a row with no cost as unpriced and leaves its money at zero', () => {
    const statement = closePeriod([record({ costMicros: undefined })], { period: '2026-11' })
    expect(statement.totals.unpricedRequests).toBe(1)
    expect(statement.totals.costMicros).toBe(0)
    expect(statement.totals.listCostMicros).toBe(0)
    expect(statement.totals.effectiveCostMicros).toBe(0)
    expect(statement.totals.contractCostMicros).toBe(0)
  })

  it('orders lines by path then tag, with unattributed last', () => {
    const rows = [
      record({ requestId: 'z', attribution: { orgId: 'acme', path: 'acme/a', budgetTagId: 'z' } }),
      record({ requestId: 'a', attribution: { orgId: 'acme', path: 'acme/a', budgetTagId: 'a' } }),
      record({ requestId: 'none', attribution: { orgId: 'acme' } }),
    ]
    const statement = closePeriod(rows, { period: '2026-11' })
    expect(statement.lines.map(line => [line.path, line.budgetTagId])).toEqual([
      ['acme/a', 'a'],
      ['acme/a', 'z'],
      ['unattributed', undefined],
    ])
  })
})

describe('the reconciliation guard', () => {
  it('ignores a row with no completion instant and a row outside the period', () => {
    const statement = closePeriod([record()], { period: '2026-11' })
    const malformed = { ...record({ requestId: 'torn' }), completedAt: undefined } as unknown as LedgerRecord
    const old = record({ requestId: 'old', completedAt: '2026-10-31T23:59:59.000Z', costMicros: 9_999 })
    expect(assertReconciles(statement, [record(), malformed, old])).toEqual({ costMicros: 1_000, requests: 1 })
  })

  it('fails when the cost total disagrees with the ledger', () => {
    const statement = closePeriod([record()], { period: '2026-11' })
    const tampered = { ...statement, totals: { ...statement.totals, costMicros: 1_001 } }
    expect(() => assertReconciles(tampered, [record()])).toThrow(Error)
    expect(() => assertReconciles(tampered, [record()])).toThrow(/does not reconcile/)
    // Negative effect: no reconciled statement is returned from the guard.
    expect(() => assertReconciles(tampered, [record()])).toThrow()
  })

  it('fails when the request count disagrees with the ledger', () => {
    const statement = closePeriod([record()], { period: '2026-11' })
    const tampered = { ...statement, totals: { ...statement.totals, requests: 2 } }
    expect(() => assertReconciles(tampered, [record()])).toThrow(Error)
    expect(() => assertReconciles(tampered, [record()])).toThrow(/does not reconcile/)
    // Negative effect: a mismatched request count yields no statement either.
    expect(() => assertReconciles(tampered, [record()])).toThrow()
  })
})

describe('the period boundary guards', () => {
  it('rejects an instant it cannot parse', () => {
    expect(() => monthOf('not an instant')).toThrow(/is not an instant/)
    expect(() => monthOf(new Date(Number.NaN))).toThrow(/is not an instant/)
  })

  it('accepts a Date and derives its calendar month', () => {
    expect(monthOf(new Date('2026-11-15T00:00:00.000Z'))).toBe('2026-11')
  })

  it('rejects a period that is not YYYY-MM', () => {
    expect(() => inPeriod('2026-11-15T00:00:00.000Z', 'November')).toThrow(/is not a YYYY-MM period/)
    expect(() => inPeriod('2026-11-15T00:00:00.000Z', '2026-1')).toThrow(/is not a YYYY-MM period/)
  })
})
