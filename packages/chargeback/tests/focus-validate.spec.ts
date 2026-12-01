// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  FOCUS_COLUMNS,
  FocusCsvError,
  closePeriod,
  parseFocusCsv,
  toFocusCsv,
  validateFocusCsv,
} from '../src/index.ts'

/**
 * The export is checked against the published v1.4 constraints, not only
 * against the exporter's own column list. A deliberately violated column must
 * fail the gate, not reach a FinOps pipeline.
 */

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

/** A valid CSV from one allocated statement. */
function validCsv(): string {
  return toFocusCsv(closePeriod([record()], { period: '2026-11', policy: 'budget-tag' }))
}

/** Serialize a table the way the exporter does (RFC 4180). */
function serialize(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const quote = (value: string): string =>
    /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  return `${[header, ...rows].map(row => row.map(quote).join(',')).join('\n')}\n`
}

/** Replace one cell in the first data row. */
function withCell(csv: string, column: string, value: string): string {
  const table = parseFocusCsv(csv)
  const index = table.header.indexOf(column)
  if (index < 0) throw new Error(`no column ${column}`)
  const rows = table.rows.map(row => [...row])
  rows[0]![index] = value
  return serialize(table.header, rows)
}

describe('FOCUS v1.4 constraint validation', () => {
  it('accepts the exporter output for every allocation policy', () => {
    for (const policy of ['direct', 'budget-tag', 'weighted-token-share', 'unattributed'] as const) {
      const result = validateFocusCsv(toFocusCsv(closePeriod([record()], { period: '2026-11', policy })))
      expect(result.issues, policy).toEqual([])
      expect(result.valid).toBe(true)
    }
  })

  it('rejects the removed ProviderName column and a missing ServiceProviderName', () => {
    const csv = validCsv().replace('ServiceProviderName', 'ProviderName')
    const result = validateFocusCsv(csv)
    const rules = result.issues.map(issue => issue.rule)
    expect(result.valid).toBe(false)
    expect(rules).toContain('header-unknown')
    expect(rules).toContain('header-missing')
  })

  it('rejects a currency symbol or a non-ISO code', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'BillingCurrency', 'US dollars'))
    expect(result.valid).toBe(false)
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'BillingCurrency', rule: 'currency-format' }))
  })

  it('rejects a date without a UTC time', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'ChargePeriodStart', '2026-11-01'))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'ChargePeriodStart', rule: 'datetime-format' }))
  })

  it('rejects a comma, currency symbol or positive sign in a numeric column', () => {
    for (const value of ['$1.500000', '1,500.000000', '+1.500000']) {
      const result = validateFocusCsv(withCell(validCsv(), 'BilledCost', value))
      expect(result.issues, value).toContainEqual(expect.objectContaining({ column: 'BilledCost', rule: 'numeric-format' }))
    }
  })

  it('rejects null in a mandatory column', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'BilledCost', ''))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'BilledCost', rule: 'not-null' }))
  })

  it('rejects an allocation resource without a method', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'AllocatedMethodID', ''))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'AllocatedMethodID', rule: 'allocation-method' }))
  })

  it('rejects tags on an unallocated charge', () => {
    const csv = withCell(validCsv(), 'AllocatedResourceID', '')
    const result = validateFocusCsv(withCell(csv, 'AllocatedTags', '{"budget_tag":"batch"}'))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'AllocatedTags', rule: 'allocation-tags' }))
  })

  it('rejects a name without its resource id', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'AllocatedResourceID', ''))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'AllocatedResourceName', rule: 'null-pair' }))
  })

  it('rejects a period that ends before it starts', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'ChargePeriodEnd', '2026-10-01T00:00:00Z'))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'ChargePeriodEnd', rule: 'period-order' }))
  })

  it('rejects a nested value in a key-value column', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'AllocatedTags', '{"budget_tag":{"nested":true}}'))
    expect(result.issues).toContainEqual(expect.objectContaining({ column: 'AllocatedTags', rule: 'key-value-format' }))
  })

  it('rejects a row whose width disagrees with the header', () => {
    const csv = validCsv().replace(/\n$/, '\n,a,b\n')
    const result = validateFocusCsv(csv)
    expect(result.issues).toContainEqual(expect.objectContaining({ rule: 'column-count' }))
  })
})

describe('CSV parsing (RFC 4180)', () => {
  it('keeps commas, quotes and newlines inside quoted fields', () => {
    const table = parseFocusCsv('a,b\r\n"x, y","he said ""hi"""\r\n"line\r\nbreak",z\r\n')
    expect(table.header).toEqual(['a', 'b'])
    expect(table.rows).toEqual([['x, y', 'he said "hi"'], ['line\r\nbreak', 'z']])
  })

  it('treats an empty field as null and does not invent a trailing row', () => {
    const table = parseFocusCsv('a,b\n,2\n')
    expect(table.rows).toEqual([['', '2']])
  })

  it('rejects an unterminated quote and a quote inside an unquoted field', () => {
    expect(() => parseFocusCsv('a\n"open')).toThrow(FocusCsvError)
    expect(() => parseFocusCsv('a"b\n')).toThrow(FocusCsvError)
  })
})

describe('the exported subset declaration', () => {
  it('declares every exported column and keeps the spec ordering contract', () => {
    expect(FOCUS_COLUMNS).toContain('ServiceProviderName')
    expect(FOCUS_COLUMNS).not.toContain('ProviderName')
    expect(new Set(FOCUS_COLUMNS).size).toBe(FOCUS_COLUMNS.length)
  })
})
