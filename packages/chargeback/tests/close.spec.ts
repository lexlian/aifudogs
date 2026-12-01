// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  assertReconciles,
  closePeriod,
  inPeriod,
  monthOf,
  splitInteger,
  toFocusCsv,
} from '../src/index.ts'

/**
 * Period close and allocation.
 *
 * The properties that matter: the close reads the row's immutable snapshot,
 * every policy conserves integer micros exactly, and the unattributed bucket
 * is explicit.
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

describe('chargeback periods', () => {
  it('uses the organization timezone for the month boundary', () => {
    expect(monthOf('2026-12-01T03:00:00.000Z', 'America/New_York')).toBe('2026-11')
    expect(monthOf('2026-12-01T03:00:00.000Z', 'UTC')).toBe('2026-12')
    expect(inPeriod('2026-11-30T23:30:00.000Z', '2026-11', 'UTC')).toBe(true)
  })
})

describe('period close', () => {
  it('groups directly by path and budget tag and reconciles to the ledger', () => {
    const rows = [
      record({ requestId: 'a', costMicros: 1_000 }),
      record({ requestId: 'b', costMicros: 2_000, attribution: { orgId: 'acme', path: 'acme/sales', budgetTagId: 'batch', budgetTagName: 'batch', keyId: 'key-2' } }),
      record({ requestId: 'c', costMicros: 500, attribution: { orgId: 'acme', keyId: 'key-3' } }),
    ]
    const statement = closePeriod(rows, { period: '2026-11', now: () => new Date('2026-12-01T00:00:00Z') })
    expect(statement.policy).toBe('direct')
    expect(statement.lines).toHaveLength(3)
    expect(statement.totals.costMicros).toBe(3_500)
    expect(statement.lines.at(-1)).toMatchObject({ path: 'unattributed', costMicros: 500 })
    expect(assertReconciles(statement, rows)).toEqual({ costMicros: 3_500, requests: 3 })
  })

  it('reads the row snapshot, so a later tag rename cannot rewrite a close', () => {
    const first = closePeriod([record()], { period: '2026-11', now: () => new Date('2026-12-01T00:00:00Z') })
    // A later row carries the renamed tag; the closed statement is a value.
    const later = record({
      requestId: 'later',
      completedAt: '2026-12-02T00:00:00.000Z',
      attribution: { orgId: 'acme', path: 'acme/eng', budgetTagId: 'batch', budgetTagName: 'batch-renamed', keyId: 'key-1' },
    })
    closePeriod([record(), later], { period: '2026-12' })
    expect(first.lines[0]?.budgetTagName).toBe('batch')
  })

  it('groups by budget tag only under the budget-tag policy (D35)', () => {
    const rows = [
      record({ requestId: 'a', costMicros: 1_000 }),
      record({ requestId: 'b', costMicros: 2_000, attribution: { orgId: 'acme', path: 'acme/sales', budgetTagId: 'batch', budgetTagName: 'batch' } }),
    ]
    const statement = closePeriod(rows, { period: '2026-11', policy: 'budget-tag' })
    expect(statement.lines).toHaveLength(1)
    expect(statement.lines[0]).toMatchObject({ budgetTagId: 'batch', costMicros: 3_000 })
    expect(statement.lines[0]?.path).toBeUndefined()
  })

  it('rejects the retired tag-based policy', () => {
    expect(() => closePeriod([], { period: '2026-11', policy: 'tag-based' as never }))
      .toThrow(/replaced by budget-tag/)
  })

  it('splits a shared key by token weight, summing exactly', () => {
    const rows = [
      record({ requestId: 'a', costMicros: 1_001, attribution: { orgId: 'acme', path: 'acme/eng', budgetTagId: 'batch', keyId: 'shared' }, usage: { inputTokens: 3, outputTokens: 0 } }),
      record({ requestId: 'b', costMicros: 1_001, attribution: { orgId: 'acme', path: 'acme/sales', budgetTagId: 'batch', keyId: 'shared' }, usage: { inputTokens: 1, outputTokens: 0 } }),
    ]
    const statement = closePeriod(rows, { period: '2026-11', policy: 'weighted-token-share' })
    expect(statement.totals.costMicros).toBe(2_002)
    const eng = statement.lines.find(line => line.path === 'acme/eng')!
    const sales = statement.lines.find(line => line.path === 'acme/sales')!
    // 3/4 of 2002 = 1501.5, 1/4 = 500.5; the remainder goes to the largest
    // fraction, and ties break by path order (eng before sales).
    expect(eng.costMicros + sales.costMicros).toBe(2_002)
    expect(Math.abs(eng.costMicros - 1_501.5)).toBeLessThanOrEqual(1)
    expect(assertReconciles(statement, rows).costMicros).toBe(2_002)
  })

  it('splits a shared key evenly or by headcount', () => {
    const rows = [
      record({ requestId: 'a', costMicros: 9_999, attribution: { orgId: 'acme', path: 'acme/a', keyId: 'shared' } }),
      record({ requestId: 'b', costMicros: 0, attribution: { orgId: 'acme', path: 'acme/b', keyId: 'shared' } }),
    ]
    const equal = closePeriod(rows, { period: '2026-11', policy: 'equal-split' })
    expect(equal.lines.reduce((total, line) => total + line.costMicros, 0)).toBe(9_999)

    const headcount = closePeriod(rows, {
      period: '2026-11',
      policy: 'headcount-share',
      headcounts: { 'acme/a': 1, 'acme/b': 3 },
    })
    const a = headcount.lines.find(line => line.path === 'acme/a')!
    const b = headcount.lines.find(line => line.path === 'acme/b')!
    expect(a.costMicros + b.costMicros).toBe(9_999)
    expect(b.costMicros).toBeGreaterThan(a.costMicros)
  })

  it('fails a headcount close when a path has no count', () => {
    expect(() => closePeriod(
      [record({ attribution: { orgId: 'acme', path: 'acme/eng', keyId: 'k' } })],
      { period: '2026-11', policy: 'headcount-share', headcounts: {} },
    )).toThrow(/no positive headcount/)
  })

  it('puts the whole period in the unattributed bucket when asked', () => {
    const statement = closePeriod([record(), record({ requestId: 'b' })], {
      period: '2026-11',
      policy: 'unattributed',
    })
    expect(statement.lines).toHaveLength(1)
    expect(statement.lines[0]).toMatchObject({ path: 'unattributed', costMicros: 2_000, requests: 2 })
  })

  it('ignores rows outside the period', () => {
    const statement = closePeriod([
      record(),
      record({ requestId: 'old', completedAt: '2026-10-31T23:59:59.000Z', costMicros: 999_999 }),
    ], { period: '2026-11' })
    expect(statement.totals.costMicros).toBe(1_000)
  })

  it('converts into the statement currency and freezes the fx snapshot (§6.6)', () => {
    const fx = { rates: { CNY: 6.7 }, asOf: '2026-11-01' }
    const usd = closePeriod([record()], { period: '2026-11' })
    expect(usd.currency).toBe('USD')
    expect(usd.totals.costMicros).toBe(1_000)
    expect(usd.fx).toBeUndefined()

    const cny = closePeriod([record()], { period: '2026-11', currency: 'CNY', fx })
    expect(cny.currency).toBe('CNY')
    expect(cny.fx).toEqual(fx)
    expect(cny.totals.costMicros).toBe(6_700)
    expect(assertReconciles(cny, [record()]).costMicros).toBe(6_700)
    expect(() => closePeriod([record()], { period: '2026-11', currency: 'CNY' }))
      .toThrow(/no FX rate is available to close a USD row into CNY/)
  })

  it('re-renders a frozen close identically after the live rate moves (§6.6)', () => {
    const fx = { rates: { CNY: 6.7 }, asOf: '2026-11-01' }
    const frozen = closePeriod([record()], { period: '2026-11', currency: 'CNY', fx })
    const before = toFocusCsv(frozen)

    // A new close at the new rate is a different artifact; the old one, read
    // from its own stamped snapshot, still renders the same bytes.
    const moved = closePeriod([record()], {
      period: '2026-11',
      currency: 'CNY',
      fx: { rates: { CNY: 7.2 }, asOf: '2026-12-01' },
    })
    expect(moved.totals.costMicros).toBe(7_200)
    expect(toFocusCsv(frozen)).toBe(before)
    expect(frozen.totals.costMicros).toBe(6_700)
  })
})

describe('splitInteger', () => {
  it('sums to the total for any weights', () => {
    for (const total of [0, 1, 7, 1_001, 8_675_309]) {
      for (const weights of [[1, 1, 1], [3, 1], [0, 0], [5, 2, 9, 4]]) {
        const shares = splitInteger(total, weights)
        expect(shares.reduce((left, right) => left + right, 0)).toBe(total)
        expect(shares.every(share => Number.isSafeInteger(share) && share >= 0)).toBe(true)
      }
    }
  })
})
