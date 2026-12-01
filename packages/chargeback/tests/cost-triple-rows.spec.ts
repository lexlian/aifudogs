// SPDX-License-Identifier: Apache-2.0
/**
 * One cost rule for one row.
 *
 * The cost triple was re-derived with five fallback rules across six readers,
 * and one function disagreed with itself: a row carrying `contractCostMicros`
 * and no `costMicros` was **charged 1,000 micros and counted as one unpriced
 * request in the same statement**, while the reconciliation could not see it.
 * This spec pins the single rule — `costOf()` / `isPriced()` — across every
 * reader that decides an amount or a pricedness.
 */

import { describe, expect, it } from 'vitest'
import { costOf, isPriced } from '@aifudogs/gateway-accounting'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  assertReconciles,
  closePeriod,
  focusRow,
  reconcileInvoice,
} from '../src/index.ts'

const PERIOD = '2026-10'
const AT = '2026-10-10T12:00:00.000Z'

/** One row with the given price fields. */
function row(requestId: string, price: Record<string, number>): LedgerRecord {
  return {
    requestId,
    tenant: 'acme',
    model: 'mock-chat',
    skuId: 'mock:mock-chat:-:-:text',
    usage: { inputTokens: 10, outputTokens: 5 },
    estimated: false,
    completedAt: AT,
    attribution: { orgId: 'acme', path: 'acme', keyId: 'k1' },
    ...price,
  } as unknown as LedgerRecord
}

/** The five shapes a ledger row can have. */
const SHAPES = {
  /** A row written before the triple existed (D-BILL-4). */
  legacy: row('legacy', { costMicros: 1_000 }),
  /** A row from the shipped routes. */
  both: row('both', { costMicros: 1_000, contractCostMicros: 1_000, listCostMicros: 4_000, effectiveCostMicros: 2_000 }),
  /** A producer that fills only the triple's contract amount. */
  contractOnly: row('contract-only', { contractCostMicros: 1_000 }),
  /** A row an estimate never priced. */
  unpriced: row('unpriced', {}),
} as const

describe('costOf and isPriced are the one rule', () => {
  it('reads the contract amount from either field and never invents one', () => {
    expect(costOf(SHAPES.legacy).contract.micros).toBe(1_000)
    expect(costOf(SHAPES.contractOnly).contract.micros).toBe(1_000)
    expect(costOf(SHAPES.unpriced).contract.micros).toBe(0)
    expect(isPriced(SHAPES.contractOnly)).toBe(true)
    expect(isPriced(SHAPES.unpriced)).toBe(false)
  })

  it('falls back to the contract amount for a legacy row and keeps a real triple', () => {
    // A row written before the currency was stamped is a USD row.
    expect(costOf(SHAPES.legacy)).toEqual({
      list: { micros: 1_000, currency: 'USD' },
      effective: { micros: 1_000, currency: 'USD' },
      contract: { micros: 1_000, currency: 'USD' },
    })
    expect(costOf(SHAPES.both)).toEqual({
      list: { micros: 4_000, currency: 'USD' },
      effective: { micros: 2_000, currency: 'USD' },
      contract: { micros: 1_000, currency: 'USD' },
    })
    // A contract-only row is worth its contract amount in every column rather
    // than zero, which is what a fallback to the missing `costMicros` produced.
    expect(costOf(SHAPES.contractOnly)).toEqual({
      list: { micros: 1_000, currency: 'USD' },
      effective: { micros: 1_000, currency: 'USD' },
      contract: { micros: 1_000, currency: 'USD' },
    })
  })
})

describe('the close, the export and the reconciliation agree about every shape', () => {
  const records = Object.values(SHAPES)

  it('charges a contract-only row and does not call it unpriced', () => {
    const statement = closePeriod([SHAPES.contractOnly], { period: PERIOD, timezone: 'UTC' })
    expect(statement.totals.costMicros).toBe(1_000)
    expect(statement.totals.requests).toBe(1)
    expect(statement.totals.unpricedRequests).toBe(0)
  })

  it('counts exactly the rows with no contract amount as unpriced', () => {
    const statement = closePeriod(records, { period: PERIOD, timezone: 'UTC' })
    expect(statement.totals.requests).toBe(4)
    expect(statement.totals.unpricedRequests).toBe(1)
    expect(statement.totals.costMicros).toBe(3_000)
    expect(() => assertReconciles(statement, records)).not.toThrow()
  })

  it('reconciles to the close total and sees the contract-only row', () => {
    const statement = closePeriod(records, { period: PERIOD, timezone: 'UTC' })
    const result = reconcileInvoice(records, [
      { skuId: 'mock:mock-chat:-:-:text', costMicros: statement.totals.costMicros },
    ], { period: PERIOD, timezone: 'UTC' })
    const line = result.skus.find(entry => entry.skuId === 'mock:mock-chat:-:-:text')
    expect(line?.gatewayMicros).toBe(statement.totals.costMicros)
    expect(result.drift).toBe(0)
    expect(result.exceeds).toBe(false)
    expect(result.unpricedRequests).toBe(1)
  })

  it('writes the same billed amount into FOCUS as the statement line', () => {
    const statement = closePeriod(records, { period: PERIOD, timezone: 'UTC' })
    const line = statement.lines.find(entry => entry.path === 'acme')!
    const focus = focusRow(statement, line)
    expect(focus.BilledCost).toBe('0.003000')
    expect(focus.ListCost).toBe('0.006000')
    expect(focus.EffectiveCost).toBe('0.004000')
  })
})
