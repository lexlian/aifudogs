// SPDX-License-Identifier: Apache-2.0
/**
 * T-CHG-02 — the FOCUS CSV byte contract.
 *
 * The export is consumed by a FinOps pipeline, so the bytes matter: the exact
 * header order, RFC 4180 quoting, LF line endings, six decimal places, and the
 * null convention (an empty, unquoted field). The v1.4 constraints are checked
 * by `verify-focus`; this suite pins the serialization the constraints assume.
 *
 * NOTE: this package is midway through a refactor; its shape may still move.
 * The suite is executed in the last batch for that reason.
 */

import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  FOCUS_COLUMNS,
  closePeriod,
  focusMoney,
  parseFocusCsv,
  periodEnd,
  periodStart,
  toFocusCsv,
} from '@aifudogs/gateway-chargeback'

/** A priced ledger row. */
function record(overrides: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    requestId: 'req-1',
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, totalTokens: 35 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-10T00:00:00.000Z',
    completedAt: '2026-11-11T00:00:00.000Z',
    durationMs: 10,
    costMicros: 1_500_000,
    skuId: 'mock:mock-chat:-:-:text',
    attribution: {
      orgId: 'acme',
      path: 'acme/eng',
      budgetTagId: 'batch',
      budgetTagName: 'Batch jobs',
      keyId: 'key-1',
    },
    ...overrides,
  }
}

/** A statement with one allocated line. */
function statement(policy: 'direct' | 'budget-tag' = 'budget-tag') {
  return closePeriod([record()], { period: '2026-11', policy })
}

describe('the FOCUS CSV byte contract', () => {
  it('writes the exact header in the published order', () => {
    const csv = toFocusCsv(statement())
    const [header] = csv.split('\n')
    expect(header).toBe(FOCUS_COLUMNS.join(','))
    expect(header).toBe('BilledCost,EffectiveCost,ListCost,BillingCurrency,ChargePeriodStart,ChargePeriodEnd,ResourceId,ResourceName,ServiceName,ServiceProviderName,AllocatedMethodID,AllocatedResourceID,AllocatedResourceName,AllocatedTags,PricingQuantity,PricingUnit,ConsumedQuantity,ConsumedUnit')
  })

  it('uses LF line endings and one trailing newline', () => {
    const csv = toFocusCsv(statement())
    expect(csv).not.toContain('\r\n')
    expect(csv.endsWith('\n')).toBe(true)
    expect(csv.endsWith('\n\n')).toBe(false)
  })

  it('quotes a field containing a comma, a quote, or a newline', () => {
    const csv = toFocusCsv(statement())
    const table = parseFocusCsv(csv)
    const nameIndex = table.header.indexOf('ResourceName')
    expect(nameIndex).toBeGreaterThanOrEqual(0)
    const cell = table.rows[0]![nameIndex]!
    expect(cell).toBe('Batch jobs')

    const awkward = closePeriod([record({
      attribution: {
        orgId: 'acme',
        path: 'acme/eng',
        budgetTagId: 'batch',
        budgetTagName: 'Batch, "urgent"\nline',
        keyId: 'key-1',
      },
    })], { period: '2026-11', policy: 'budget-tag' })
    const text = toFocusCsv(awkward)
    expect(text).toContain('"Batch, ""urgent""')
    // The embedded newline is inside a quoted field, so the parser still sees
    // one data row.
    const parsed = parseFocusCsv(text)
    expect(parsed.rows).toHaveLength(1)
    expect(parsed.rows[0]![nameIndex]).toBe('Batch, "urgent"\nline')
  })

  it('renders a null allocation as an empty, unquoted field', () => {
    const direct = parseFocusCsv(toFocusCsv(statement('direct')))
    const method = direct.header.indexOf('AllocatedMethodID')
    const resource = direct.header.indexOf('AllocatedResourceID')
    const tags = direct.header.indexOf('AllocatedTags')
    expect(direct.rows[0]![method]).toBe('')
    expect(direct.rows[0]![resource]).toBe('')
    expect(direct.rows[0]![tags]).toBe('')

    const allocated = parseFocusCsv(toFocusCsv(statement('budget-tag')))
    expect(allocated.rows[0]![method]).toBe('budget-tag')
    expect(allocated.rows[0]![resource]).toBe('batch')
    expect(JSON.parse(allocated.rows[0]![tags]!)).toEqual({ budget_tag: 'batch', budget_tags: 'batch', budget_tag_names: 'Batch jobs' })
  })

  it('writes six decimal places for every cost', () => {
    expect(focusMoney(0)).toBe('0.000000')
    expect(focusMoney(1)).toBe('0.000001')
    expect(focusMoney(1_500_000)).toBe('1.500000')
    expect(focusMoney(12_345_678_901)).toBe('12345.678901')
    expect(() => focusMoney(-1)).toThrow()
    expect(() => focusMoney(1.5)).toThrow()
  })

  it('round-trips through the parser', () => {
    const csv = toFocusCsv(statement())
    const table = parseFocusCsv(csv)
    expect(table.header).toEqual([...FOCUS_COLUMNS])
    expect(table.rows).toHaveLength(1)
    expect(table.rows[0]).toHaveLength(FOCUS_COLUMNS.length)
  })

  it('computes the period bounds across a year boundary', () => {
    expect(periodStart('2026-11')).toBe('2026-11-01T00:00:00Z')
    expect(periodEnd('2026-11')).toBe('2026-12-01T00:00:00Z')
    expect(periodEnd('2026-12')).toBe('2027-01-01T00:00:00Z')
  })

  it('preserves unicode in a name', () => {
    const unicode = closePeriod([record({
      attribution: {
        orgId: 'acme',
        path: 'acme/eng',
        budgetTagId: 'batch',
        budgetTagName: '批量作业 — 東京',
        keyId: 'key-1',
      },
    })], { period: '2026-11', policy: 'budget-tag' })
    const table = parseFocusCsv(toFocusCsv(unicode))
    expect(table.rows[0]![table.header.indexOf('ResourceName')]).toBe('批量作业 — 東京')
  })
})
