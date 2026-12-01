// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  FOCUS_COLUMNS,
  closePeriod,
  focusConstraints,
  focusRow,
  parseFocusCsv,
  periodEnd,
  renderStatementXlsx,
  toFocusCsv,
  validateFocusCsv,
} from '../src/index.ts'
import type {
  AllocationPolicy,
  ChargebackStatement,
  StatementLine,
  StatementTokens,
} from '../src/index.ts'

/**
 * FOCUS v1.4 edge cases.
 *
 * The happy path is covered elsewhere; these cases are the ones a FinOps
 * importer hits: a line with no owner, a December close, a file with no header,
 * a warning that must not fail the gate, and a timestamp that has the right
 * shape but is not a real instant.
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

const ZERO_TOKENS: StatementTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }

/** One statement line with no optional money fields, so the fallbacks apply. */
function line(overrides: Partial<StatementLine> = {}): StatementLine {
  return {
    costMicros: 1_000_000,
    tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    requests: 1,
    unpricedRequests: 0,
    ...overrides,
  }
}

/** A statement assembled by hand, for a line the allocator cannot produce. */
function statementOf(policy: AllocationPolicy, lines: readonly StatementLine[]): ChargebackStatement {
  const tokens = lines.reduce<StatementTokens>((total, entry) => ({
    input: total.input + entry.tokens.input,
    output: total.output + entry.tokens.output,
    cacheRead: total.cacheRead + entry.tokens.cacheRead,
    cacheWrite: total.cacheWrite + entry.tokens.cacheWrite,
    reasoning: total.reasoning + entry.tokens.reasoning,
  }), ZERO_TOKENS)
  return {
    period: '2026-11',
    timezone: 'UTC',
    policy,
    policyVersion: '1',
    closedAt: '2026-12-01T00:00:00.000Z',
    currency: 'USD',
    lines,
    totals: {
      costMicros: lines.reduce((total, entry) => total + entry.costMicros, 0),
      tokens,
      requests: lines.reduce((total, entry) => total + entry.requests, 0),
      unpricedRequests: lines.reduce((total, entry) => total + entry.unpricedRequests, 0),
    },
  }
}

/** Serialize a table the way the exporter does (RFC 4180). */
function serialize(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const quote = (value: string): string =>
    /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  return `${[header, ...rows].map(row => row.map(quote).join(',')).join('\n')}\n`
}

/** A valid CSV from one allocated statement. */
function validCsv(): string {
  return toFocusCsv(closePeriod([record()], { period: '2026-11', policy: 'budget-tag' }))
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

describe('the FOCUS period boundaries', () => {
  it('rolls a December period into the next calendar year', () => {
    expect(periodEnd('2026-12')).toBe('2027-01-01T00:00:00Z')
    expect(periodEnd('2026-11')).toBe('2026-12-01T00:00:00Z')
  })
})

describe('the FOCUS row resource and allocation identity', () => {
  it('names a budget-tag line by its id when the tag has no display name', () => {
    const statement = closePeriod([record({
      attribution: { orgId: 'acme', budgetTagId: 'batch' },
    })], { period: '2026-11', policy: 'budget-tag' })
    const row = focusRow(statement, statement.lines[0]!)
    expect(row.ResourceId).toBe('budget-tag/batch')
    expect(row.ResourceName).toBe('batch')
    expect(row.AllocatedResourceID).toBe('batch')
    expect(row.AllocatedResourceName).toBe('batch')
    expect(row.AllocatedTags).toBe('{"budget_tag":"batch","budget_tags":"batch"}')
  })

  it('renders a line with neither a path nor a tag as unattributed', () => {
    const statement = statementOf('direct', [line()])
    const row = focusRow(statement, statement.lines[0]!)
    expect(row.ResourceId).toBe('unattributed')
    expect(row.ResourceName).toBe('unattributed')
    expect(row.AllocatedMethodID).toBe('')
    // The money falls back to the contract cost when a legacy line has no
    // separate list/effective/contract amounts.
    expect(row.BilledCost).toBe('1.000000')
    expect(row.ListCost).toBe('1.000000')
    expect(row.EffectiveCost).toBe('1.000000')
  })

  it('leaves the allocation columns null for a budget-tag line with no tag', () => {
    const statement = closePeriod([record({
      attribution: { orgId: 'acme', path: 'acme/x' },
    })], { period: '2026-11', policy: 'budget-tag' })
    const row = focusRow(statement, statement.lines[0]!)
    expect(row.ResourceId).toBe('unattributed')
    expect(row.AllocatedMethodID).toBe('')
    expect(row.AllocatedResourceID).toBe('')
    expect(row.AllocatedTags).toBe('')
  })

  it('leaves the allocation columns null when a shared-cost line has no path', () => {
    const statement = statementOf('equal-split', [line()])
    const row = focusRow(statement, statement.lines[0]!)
    expect(row.AllocatedMethodID).toBe('')
    expect(row.AllocatedResourceID).toBe('')
  })
})

describe('the FOCUS row cost columns', () => {
  it('renders a contract-only line at its contract amount without throwing', () => {
    // `StatementLine.costMicros` is required by the type, but a hand-built line
    // can omit it — the shape that reached focusMoney(undefined) and threw.
    const contractOnly = {
      ...line(),
      costMicros: undefined,
      contractCostMicros: 2_500,
    } as unknown as StatementLine
    const statement = statementOf('direct', [contractOnly])

    const row = focusRow(statement, contractOnly)
    // One cost rule: a row carrying only the contract amount is worth that
    // amount in every column, rather than zero or a thrown error.
    expect(row.BilledCost).toBe('0.002500')
    expect(row.EffectiveCost).toBe('0.002500')
    expect(row.ListCost).toBe('0.002500')

    const table = parseFocusCsv(toFocusCsv(statement))
    expect(table.rows).toHaveLength(1)
    expect(table.rows[0]?.[0]).toBe('0.002500')
  })
})

describe('the FOCUS file-level validation', () => {
  it('reports a file with no header row', () => {
    const result = validateFocusCsv('')
    expect(result.valid).toBe(false)
    expect(result.rows).toBe(0)
    expect(result.issues).toContainEqual(expect.objectContaining({ row: 0, column: '', rule: 'header-missing' }))
    expect(parseFocusCsv('')).toEqual({ header: [], rows: [] })
  })

  it('reports malformed CSV as a file-level issue instead of throwing', () => {
    const result = validateFocusCsv('"unterminated')
    expect(result.valid).toBe(false)
    expect(result.rows).toBe(0)
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]).toMatchObject({ row: 0, column: '', rule: 'csv' })
    expect(result.issues[0]?.message).toMatch(/not closed/)
  })

  it('reports a duplicated column name', () => {
    const result = validateFocusCsv('a,a\n1,2\n')
    expect(result.issues).toContainEqual(expect.objectContaining({
      row: 0, column: 'a', rule: 'header-duplicate',
    }))
  })
})

describe('the FOCUS cell validation', () => {
  it('warns about a unit that is not capitalized without failing the gate', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'ConsumedUnit', 'tokens'))
    expect(result.valid).toBe(true)
    expect(result.warnings).toContainEqual(expect.objectContaining({
      column: 'ConsumedUnit', rule: 'unit-format-recommended',
    }))
  })

  it('rejects a unit that is present while its quantity is null', () => {
    const result = validateFocusCsv(withCell(validCsv(), 'ConsumedQuantity', ''))
    expect(result.valid).toBe(false)
    expect(result.issues).toContainEqual(expect.objectContaining({
      column: 'ConsumedUnit', rule: 'null-pair',
    }))
  })

  it('rejects a key-value column that is not JSON or not an object', () => {
    for (const value of ['not json', '123', '["a"]']) {
      const result = validateFocusCsv(withCell(validCsv(), 'AllocatedTags', value))
      expect(result.issues, value).toContainEqual(expect.objectContaining({
        column: 'AllocatedTags', rule: 'key-value-format',
      }))
    }
  })

  it('rejects a timestamp that has the shape but is not a real instant', () => {
    for (const value of ['2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z']) {
      const result = validateFocusCsv(withCell(validCsv(), 'ChargePeriodStart', value))
      expect(result.issues, value).toContainEqual(expect.objectContaining({
        column: 'ChargePeriodStart', rule: 'datetime-format',
      }))
    }
  })
})

describe('the CSV parser edges', () => {
  it('keeps a final row that has no trailing line break', () => {
    expect(parseFocusCsv('a,b\n1,2')).toEqual({ header: ['a', 'b'], rows: [['1', '2']] })
  })
})

describe('the constraint declaration', () => {
  it('declares a constraint for every exported column in export order', () => {
    const declared = focusConstraints()
    expect(declared.map(entry => entry.name)).toEqual([...FOCUS_COLUMNS])
    for (const entry of declared) {
      expect(entry.specFile, entry.name).toMatch(/^docs\/specs\/focus\/v1\.4\//)
    }
  })
})

describe('the statement render edge cases', () => {
  it('renders the unpriced count and labels a tag-only line', async () => {
    const statement = closePeriod([
      record({ requestId: 'tagged', costMicros: 1_000 }),
      record({ requestId: 'unpriced', costMicros: undefined, attribution: { orgId: 'acme' } }),
    ], { period: '2026-11', policy: 'budget-tag' })
    expect(statement.totals.unpricedRequests).toBe(1)
    const ExcelJS = (await import('exceljs')).default
    const workbook = new ExcelJS.Workbook()
    const bytes = await renderStatementXlsx(statement)
    await workbook.xlsx.load(bytes as never)
    const sheet = workbook.worksheets[0]!
    expect(sheet.getCell('A4').value).toBe('Unpriced requests: 1')
    expect(sheet.getCell('A7').value).toBe('budget-tag/batch')
    expect(sheet.getCell('B7').value).toBe('Batch jobs')
    expect(sheet.getCell('A8').value).toBe('unattributed')
  })

  it('labels a line with neither a path nor a tag as unattributed', async () => {
    const statement = statementOf('direct', [line()])
    const ExcelJS = (await import('exceljs')).default
    const workbook = new ExcelJS.Workbook()
    const bytes = await renderStatementXlsx(statement)
    await workbook.xlsx.load(bytes as never)
    const sheet = workbook.worksheets[0]!
    expect(sheet.getCell('A6').value).toBe('unattributed')
    expect(sheet.getCell('B6').value ?? '').toBe('')
  })
})
