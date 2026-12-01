// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  closePeriod,
  FOCUS_COLUMNS,
  focusMoney,
  parseFocusCsv,
  reconcileInvoice,
  renderStatementPdf,
  renderStatementXlsx,
  toFocusCsv,
  validateFocusCsv,
} from '../src/index.ts'

/**
 * FOCUS export and invoice reconciliation.
 *
 * The export must carry the allocation identity a FinOps pipeline reads, and
 * the reconciliation must freeze price updates at the documented threshold.
 */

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

describe('the FOCUS v1.4 export', () => {
  it('renders the allocation policy, resource, tag, and token quantities', () => {
    const statement = closePeriod([record()], { period: '2026-11', policy: 'budget-tag' })
    const csv = toFocusCsv(statement)
    const table = parseFocusCsv(csv)
    expect(table.header).toEqual([...FOCUS_COLUMNS])
    expect(table.header).toContain('AllocatedMethodID')
    expect(table.header).toContain('AllocatedTags')

    const values = table.rows[0]!
    const at = (column: (typeof FOCUS_COLUMNS)[number]): string => values[table.header.indexOf(column)]!
    expect(at('BilledCost')).toBe('1.500000')
    expect(at('BillingCurrency')).toBe('USD')
    expect(at('ChargePeriodStart')).toBe('2026-11-01T00:00:00Z')
    expect(at('ChargePeriodEnd')).toBe('2026-12-01T00:00:00Z')
    expect(at('AllocatedMethodID')).toBe('budget-tag')
    expect(at('AllocatedResourceID')).toBe('batch')
    expect(at('AllocatedResourceName')).toBe('Batch jobs')
    expect(at('AllocatedTags')).toBe('{"budget_tag":"batch","budget_tags":"batch","budget_tag_names":"Batch jobs"}')
    expect(at('PricingQuantity')).toBe('35')
    expect(at('PricingUnit')).toBe('Tokens')
    expect(at('ServiceName')).toBe('aifudogs')
    expect(at('ServiceProviderName')).toBe('aifudogs')
  })

  it('leaves the allocation columns null for a direct charge (D58/FOCUS v1.4)', () => {
    const statement = closePeriod([record()], { period: '2026-11' })
    const table = parseFocusCsv(toFocusCsv(statement))
    const values = table.rows[0]!
    const at = (column: (typeof FOCUS_COLUMNS)[number]): string => values[table.header.indexOf(column)]!
    expect(statement.policy).toBe('direct')
    expect(at('AllocatedMethodID')).toBe('')
    expect(at('AllocatedResourceID')).toBe('')
    expect(at('AllocatedResourceName')).toBe('')
    expect(at('AllocatedTags')).toBe('')
  })

  it('validates against the published v1.4 constraints', () => {
    const statement = closePeriod([record()], { period: '2026-11', policy: 'budget-tag' })
    const result = validateFocusCsv(toFocusCsv(statement))
    expect(result.issues).toEqual([])
    expect(result.valid).toBe(true)
    expect(result.rows).toBe(1)
  })

  it('quotes a comma in a resource name', () => {
    const statement = closePeriod([record({
      attribution: { orgId: 'acme', path: 'acme/eng, platform', keyId: 'k' },
    })], { period: '2026-11' })
    const csv = toFocusCsv(statement)
    expect(csv).toContain('"acme/eng, platform"')
  })

  it('preserves list, effective, and billed cost instead of flattening a discount (D-BILL-5)', () => {
    const statement = closePeriod([record({
      costMicros: 800_000,
      listCostMicros: 1_000_000,
      effectiveCostMicros: 900_000,
      contractCostMicros: 800_000,
    })], { period: '2026-11' })
    const table = parseFocusCsv(toFocusCsv(statement))
    const values = table.rows[0]!
    const at = (column: (typeof FOCUS_COLUMNS)[number]): string => values[table.header.indexOf(column)]!
    expect(at('ListCost')).toBe('1.000000')
    expect(at('EffectiveCost')).toBe('0.900000')
    expect(at('BilledCost')).toBe('0.800000')
    expect(statement.totals.listCostMicros).toBe(1_000_000)
    expect(statement.totals.contractCostMicros).toBe(800_000)
  })

  it('formats micros without floating point', () => {
    expect(focusMoney(0)).toBe('0.000000')
    expect(focusMoney(1)).toBe('0.000001')
    expect(focusMoney(1_500_000)).toBe('1.500000')
    expect(focusMoney(12_345_678)).toBe('12.345678')
    expect(() => focusMoney(-1)).toThrow()
  })
})

describe('the statement render (D36)', () => {
  it('writes an XLSX workbook the finance team can open', async () => {
    const statement = closePeriod([record()], { period: '2026-11', now: () => new Date('2026-12-01T00:00:00Z') })
    const bytes = await renderStatementXlsx(statement)
    expect(bytes.subarray(0, 2).toString()).toBe('PK')
    const ExcelJS = (await import('exceljs')).default
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(bytes as never)
    const sheet = workbook.worksheets[0]!
    expect(sheet.getCell('A1').value).toContain('Chargeback statement')
    expect(sheet.getCell('A5').value).toBe('Path')
    expect(sheet.getCell('C6').value).toBe('1.500000')
  })

  it('writes a PDF', async () => {
    const statement = closePeriod([record()], { period: '2026-11' })
    const bytes = await renderStatementPdf(statement)
    expect(bytes.subarray(0, 4).toString()).toBe('%PDF')
    expect(bytes.length).toBeGreaterThan(500)
  })
})

describe('invoice reconciliation', () => {
  const invoice = [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_500_000 }]

  it('does not freeze when the drift is inside the threshold', () => {
    const result = reconcileInvoice([record()], invoice, { period: '2026-11' })
    expect(result.drift).toBe(0)
    expect(result.exceeds).toBe(false)
    expect(result.freeze).toBe(false)
    expect(result.skus[0]).toMatchObject({ skuId: invoice[0]!.skuId, gatewayMicros: 1_500_000 })
  })

  it('freezes when a SKU drifts beyond 0.5%', () => {
    const drifted = reconcileInvoice(
      [record({ costMicros: 1_520_000 })],
      invoice,
      { period: '2026-11' },
    )
    expect(drifted.drift).toBeCloseTo(0.013333, 5)
    expect(drifted.exceeds).toBe(true)
    expect(drifted.freeze).toBe(true)
    expect(drifted.skus[0]?.exceeds).toBe(true)
  })

  it('detects a SKU the gateway priced but the invoice did not', () => {
    const result = reconcileInvoice([record()], [], { period: '2026-11' })
    expect(result.skus[0]?.drift).toBe(1)
    expect(result.freeze).toBe(true)
  })

  it('excludes unpriced requests from the drift and reports them', () => {
    const result = reconcileInvoice(
      [record(), record({ requestId: 'unpriced', costMicros: undefined })],
      invoice,
      { period: '2026-11' },
    )
    expect(result.unpricedRequests).toBe(1)
    expect(result.drift).toBe(0)
  })

  it('ignores rows outside the period', () => {
    const result = reconcileInvoice(
      [record(), record({ requestId: 'old', completedAt: '2026-10-31T00:00:00.000Z', costMicros: 99_000_000 })],
      invoice,
      { period: '2026-11' },
    )
    expect(result.skus[0]?.gatewayMicros).toBe(1_500_000)
  })

  it('refuses a mismatched invoice currency unless a rate is supplied and recorded (§6.6)', () => {
    const row = record({ costMicros: 6_700_000, currency: 'CNY' })
    const usdInvoice = [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000_000 }]
    expect(() => reconcileInvoice([row], usdInvoice, { period: '2026-11', currency: 'USD' }))
      .toThrow(/no FX rate is available to reconcile/)

    const fx = { rates: { CNY: 6.7 }, asOf: '2026-11-01' }
    const result = reconcileInvoice([row], usdInvoice, { period: '2026-11', currency: 'USD', fx })
    expect(result.currency).toBe('USD')
    expect(result.fx).toEqual(fx)
    expect(result.drift).toBe(0)
    expect(result.freeze).toBe(false)

    // The invoice may itself be labelled CNY; the same rate converts it.
    const cnyResult = reconcileInvoice(
      [row],
      [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 6_700_000, currency: 'CNY' }],
      { period: '2026-11', currency: 'USD', fx },
    )
    expect(cnyResult.drift).toBe(0)
  })

  it('converts the gateway row itself into the statement currency', () => {
    const row = record({ costMicros: 6_700_000, currency: 'CNY' })
    const fx = { rates: { CNY: 6.7 }, asOf: '2026-11-01' }
    const result = reconcileInvoice(
      [row],
      [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 6_700_000, currency: 'CNY' }],
      { period: '2026-11', currency: 'CNY' },
    )
    expect(result.currency).toBe('CNY')
    expect(result.fx).toBeUndefined()
    expect(result.drift).toBe(0)
    expect(reconcileInvoice([row], [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000_000 }],
      { period: '2026-11', currency: 'USD', fx }).skus[0]?.invoiceMicros).toBe(1_000_000)
  })
})
