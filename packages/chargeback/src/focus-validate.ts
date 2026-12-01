// SPDX-License-Identifier: Apache-2.0
/**
 * FOCUS v1.4 validation.
 *
 * The exporter's own contract test proves it agrees with `FOCUS_COLUMNS`; that
 * is self-consistency. This module checks the exported bytes against the
 * constraints the specification publishes for those columns, so a renamed
 * column, a date without a UTC time, a currency symbol, or an allocation field
 * that is empty where the spec requires null fails a gate instead of a
 * customer's FinOps import.
 *
 * The CSV null convention is the one `docs/specs/focus/README.md` records: an
 * empty, unquoted field is `null`. An empty string is never a placeholder.
 *
 * **The export is a subset.** Only `FOCUS_COLUMNS` is checked; the omitted
 * mandatory columns are declared in `FOCUS_OMITTED_MANDATORY` and documented as
 * absent by design, not as zero.
 */

import { FOCUS_COLUMNS } from './focus.ts'
import type { FocusColumn } from './focus.ts'
import { FOCUS_SUBSET } from './focus-constraints.ts'

/** One validation finding. */
export interface FocusIssue {
  /** The data row (1-based), or `0` for a file/header problem. */
  readonly row: number
  /** The column the finding is about; empty for a file-level problem. */
  readonly column: string
  /** A stable rule identifier. */
  readonly rule: string
  /** What the value was and why it is wrong. */
  readonly message: string
}

/** The result of validating one export. */
export interface FocusValidationResult {
  /** True when there are no issues (warnings do not fail). */
  readonly valid: boolean
  /** The number of data rows checked. */
  readonly rows: number
  /** Constraint violations — any one fails the gate. */
  readonly issues: readonly FocusIssue[]
  /** SHOULD-level departures, reported but not failing. */
  readonly warnings: readonly FocusIssue[]
}

/** A parsed CSV table. */
export interface FocusTable {
  /** The header row. */
  readonly header: readonly string[]
  /** The data rows, each with one cell per header column. */
  readonly rows: readonly (readonly string[])[]
}

/** Raised when the CSV text is not well formed. */
export class FocusCsvError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FocusCsvError'
  }
}

/**
 * Parse RFC 4180 CSV: quoted fields with doubled quotes, commas and newlines
 * inside quotes. A final line break is not a row.
 * @param text - the CSV text.
 * @returns the header and rows.
 * @throws FocusCsvError - when the text is not well-formed CSV.
 */
export function parseFocusCsv(text: string): FocusTable {
  const records: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let atFieldStart = true
  let index = 0

  while (index < text.length) {
    const character = text[index]!
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        quoted = false
        index++
        continue
      }
      field += character
      index++
      continue
    }
    if (character === '"') {
      if (!atFieldStart) throw new FocusCsvError(`a quote may only open a quoted field (offset ${index})`)
      quoted = true
      atFieldStart = false
      index++
      continue
    }
    if (character === ',') {
      row.push(field)
      field = ''
      atFieldStart = true
      index++
      continue
    }
    if (character === '\r' || character === '\n') {
      if (character === '\r' && text[index + 1] === '\n') index++
      row.push(field)
      records.push(row)
      row = []
      field = ''
      atFieldStart = true
      index++
      continue
    }
    field += character
    atFieldStart = false
    index++
  }

  if (quoted) throw new FocusCsvError('a quoted field is not closed')
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    records.push(row)
  }

  const nonEmpty = records.filter(record => !(record.length === 1 && record[0] === ''))
  const [header, ...rows] = nonEmpty
  return { header: header ?? [], rows }
}

/**
 * Validate a FOCUS export against the published v1.4 constraints.
 * @param text - the CSV text produced by `toFocusCsv`.
 * @returns the issues and warnings.
 */
export function validateFocusCsv(text: string): FocusValidationResult {
  const issues: FocusIssue[] = []
  const warnings: FocusIssue[] = []
  const add = (row: number, column: string, rule: string, message: string): void => {
    issues.push({ row, column, rule, message })
  }

  let table: FocusTable
  try {
    table = parseFocusCsv(text)
  } catch (error) {
    return {
      valid: false,
      rows: 0,
      issues: [{
        row: 0,
        column: '',
        rule: 'csv',
        message: error instanceof Error ? error.message : 'the CSV is malformed',
      }],
      warnings,
    }
  }

  const header = [...table.header]
  if (header.length === 0) add(0, '', 'header-missing', 'the export has no header row')
  const seen = new Set<string>()
  for (const name of header) {
    if (seen.has(name)) add(0, name, 'header-duplicate', `the column \`${name}\` appears more than once`)
    seen.add(name)
  }
  for (const expected of FOCUS_COLUMNS) {
    if (!seen.has(expected)) add(0, expected, 'header-missing', `the exported subset requires \`${expected}\``)
  }
  for (const name of header) {
    if (!(FOCUS_COLUMNS as readonly string[]).includes(name)) {
      add(0, name, 'header-unknown', `\`${name}\` is not in the declared FOCUS subset`)
    }
  }

  const indexes = new Map<string, number>()
  header.forEach((name, position) => indexes.set(name, position))

  table.rows.forEach((cells, offset) => {
    const rowNumber = offset + 1
    if (cells.length !== header.length) {
      add(rowNumber, '', 'column-count', `expected ${header.length} cells, found ${cells.length}`)
      return
    }
    const row = new Map<string, string>()
    header.forEach((name, position) => row.set(name, cells[position] ?? ''))
    const valueOf = (name: FocusColumn): string | null => {
      const value = row.get(name)
      return value === undefined || value === '' ? null : value
    }

    for (const name of FOCUS_COLUMNS) {
      const constraint = FOCUS_SUBSET[name]
      const value = valueOf(name)
      if (value === null) {
        if (!constraint.allowsNulls) add(rowNumber, name, 'not-null', 'the column does not allow null')
        continue
      }
      checkValue(rowNumber, name, value, constraint.dataType, constraint.valueFormat, add, warnings)
    }

    checkCrossField(rowNumber, valueOf, add)
  })

  return { valid: issues.length === 0, rows: table.rows.length, issues, warnings }
}

/** Validate one non-null cell against its data type and value format. */
function checkValue(
  row: number,
  column: FocusColumn,
  value: string,
  dataType: string,
  valueFormat: string,
  add: (row: number, column: string, rule: string, message: string) => void,
  warnings: FocusIssue[],
): void {
  switch (dataType) {
    case 'Decimal':
    case 'String':
      break
    case 'Date/Time':
      if (!isDateTime(value)) {
        add(row, column, 'datetime-format', `\`${value}\` is not an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ssZ)`)
      }
      return
    case 'JSON':
      if (!isKeyValueObject(value)) {
        add(row, column, 'key-value-format', `\`${value}\` is not a serialized object of scalar key-value pairs`)
      }
      return
    default:
      add(row, column, 'data-type', `the declared data type \`${dataType}\` is not one the validator knows`)
      return
  }

  switch (valueFormat) {
    case 'NumericFormat':
      if (!isDecimal(value)) {
        add(row, column, 'numeric-format', `\`${value}\` is not a FOCUS numeric value (no commas, symbols or positive sign)`)
      }
      return
    case 'CurrencyFormat':
      if (!/^[A-Z]{3}$/.test(value)) {
        add(row, column, 'currency-format', `\`${value}\` is not a three-letter ISO 4217 code`)
      }
      return
    case 'UnitFormat':
      if (!/^[0-9A-Z]/.test(value)) {
        warnings.push({
          row,
          column,
          rule: 'unit-format-recommended',
          message: `\`${value}\` should use a capitalized unit name (Unit Format)`,
        })
      }
      return
    default:
      return
  }
}

/** Cross-column rules the specification states as MUSTs. */
function checkCrossField(
  row: number,
  valueOf: (column: FocusColumn) => string | null,
  add: (row: number, column: string, rule: string, message: string) => void,
): void {
  const start = valueOf('ChargePeriodStart')
  const end = valueOf('ChargePeriodEnd')
  if (start !== null && end !== null && Date.parse(start) >= Date.parse(end)) {
    add(row, 'ChargePeriodEnd', 'period-order', `\`${end}\` must be after \`${start}\``)
  }

  const pairs: Array<[FocusColumn, FocusColumn]> = [
    ['PricingQuantity', 'PricingUnit'],
    ['ConsumedQuantity', 'ConsumedUnit'],
    ['AllocatedResourceID', 'AllocatedResourceName'],
  ]
  for (const [quantity, unit] of pairs) {
    const hasQuantity = valueOf(quantity) !== null
    const hasUnit = valueOf(unit) !== null
    if (hasQuantity !== hasUnit) {
      add(row, unit, 'null-pair', `\`${unit}\` must be ${hasQuantity ? 'present' : 'null'} when \`${quantity}\` is ${hasQuantity ? 'present' : 'null'}`)
    }
  }

  const method = valueOf('AllocatedMethodID')
  const resource = valueOf('AllocatedResourceID')
  const tags = valueOf('AllocatedTags')
  if (resource !== null && method === null) {
    add(row, 'AllocatedMethodID', 'allocation-method', 'an allocated resource requires an AllocatedMethodID')
  }
  if (resource === null && tags !== null) {
    add(row, 'AllocatedTags', 'allocation-tags', 'AllocatedTags must be null when the charge is not allocation-related')
  }
}

/** Whether a value is a valid FOCUS numeric literal. */
function isDecimal(value: string): boolean {
  return /^-?\d+(?:\.\d+)?(?:[Ee]-?\d+)?$/.test(value)
}

/** Whether a value is `YYYY-MM-DDTHH:mm:ssZ` and a real instant. */
function isDateTime(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return false
  return parsed.toISOString().replace('.000Z', 'Z') === value
}

/** Whether a value is a serialized JSON object of scalar key-value pairs. */
function isKeyValueObject(value: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return false
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  return Object.values(parsed as Record<string, unknown>).every(entry =>
    entry === null
    || typeof entry === 'string'
    || typeof entry === 'number'
    || typeof entry === 'boolean',
  )
}
