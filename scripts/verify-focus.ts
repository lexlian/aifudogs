// SPDX-License-Identifier: Apache-2.0
/**
 * The FOCUS conformance gate.
 *
 * Three checks, all offline (the specification is vendored under
 * `docs/specs/focus/v1.4/`):
 *
 * 1. The declared constraints in `focus-constraints.ts` still match the
 *    `## Content Constraints` table of the vendored column files.
 * 2. A real statement exports and validates against those constraints.
 * 3. A deliberately violated column is caught — if the validator ever stops
 *    catching it, this gate fails rather than passing an invalid export.
 *
 * A subset is checked, not a complete FOCUS dataset; the omissions are listed
 * in `FOCUS_OMITTED_MANDATORY` and documented in `docs/specs/focus/README.md`.
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FOCUS_COLUMNS,
  FOCUS_OMITTED_MANDATORY,
  FOCUS_SPEC_VERSION,
  FOCUS_SUBSET,
  closePeriod,
  toFocusCsv,
  validateFocusCsv,
} from '@aifudogs/gateway-chargeback'
import type { FocusValueFormat } from '@aifudogs/gateway-chargeback'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** Fail loudly with one line per problem. */
function fail(problems: readonly string[]): never {
  console.error('✗ the FOCUS gate failed:')
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}

/** Map a spec attribute name to the declared union member. */
function valueFormatOf(link: string): FocusValueFormat {
  if (link.includes('Numeric Format')) return 'NumericFormat'
  if (link.includes('Currency Format')) return 'CurrencyFormat'
  if (link.includes('Date/Time Format')) return 'DateTimeFormat'
  if (link.includes('Key-Value Format')) return 'KeyValueFormat'
  if (link.includes('Unit Format')) return 'UnitFormat'
  return 'none'
}

/** Read the `## Content Constraints` table of one vendored column file. */
function readConstraints(file: string): {
  featureLevel: string
  allowsNulls: string
  dataType: string
  valueFormat: string
} | undefined {
  const text = readFileSync(join(root, file), 'utf8')
  const section = text.split('## Content Constraints')[1]
  if (section === undefined) return undefined
  const table = section.split('## ')[0] ?? ''
  const values = new Map<string, string>()
  for (const line of table.split('\n')) {
    const match = /^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|\s*$/.exec(line)
    if (match === null) continue
    const key = match[1]!
    if (key === 'Constraint' || key.startsWith(':')) continue
    values.set(key, match[2]!)
  }
  const featureLevel = values.get('Feature level')
  const allowsNulls = values.get('Allows nulls')
  const dataType = values.get('Data type')
  const rawFormat = values.get('Value format')
  if (featureLevel === undefined || allowsNulls === undefined || dataType === undefined || rawFormat === undefined) {
    return undefined
  }
  return { featureLevel, allowsNulls, dataType, valueFormat: valueFormatOf(rawFormat) }
}

/** Read the dataset-level mandatory columns from the vendored dataset file. */
function readDatasetMandatory(): Set<string> {
  const text = readFileSync(join(root, 'docs/specs/focus/v1.4/specification/datasets/cost_and_usage/dataset.md'), 'utf8')
  const mandatory = new Set<string>()
  for (const line of text.split('\n')) {
    const match = /^\|\s*\[([^\]]+)\]\([^)]+\)\s*\|\s*[^|]+\|\s*Mandatory\s*\|/.exec(line)
    if (match !== null) mandatory.add(normalizeName(match[1]!))
  }
  return mandatory
}

/** Normalize a display name or a column id for comparison. */
function normalizeName(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z0-9]/g, '')
}

const problems: string[] = []

// 1. The declaration still matches the vendored spec.
for (const column of FOCUS_COLUMNS) {
  const declared = FOCUS_SUBSET[column]
  const published = readConstraints(declared.specFile)
  if (published === undefined) {
    problems.push(`${column}: ${declared.specFile} has no Content Constraints table`)
    continue
  }
  if (published.featureLevel !== declared.featureLevel) {
    problems.push(`${column}: feature level is "${published.featureLevel}", declared "${declared.featureLevel}"`)
  }
  if ((published.allowsNulls === 'True') !== declared.allowsNulls) {
    problems.push(`${column}: allows nulls is ${published.allowsNulls}, declared ${String(declared.allowsNulls)}`)
  }
  if (published.dataType !== declared.dataType) {
    problems.push(`${column}: data type is "${published.dataType}", declared "${declared.dataType}"`)
  }
  if (published.valueFormat !== declared.valueFormat) {
    problems.push(`${column}: value format is "${published.valueFormat}", declared "${declared.valueFormat}"`)
  }
}

// The declared omissions must be truthful: every omitted column is Mandatory
// in the dataset table, and no omitted column is silently exported.
const mandatory = readDatasetMandatory()
for (const omitted of FOCUS_OMITTED_MANDATORY) {
  if (!mandatory.has(normalizeName(omitted))) {
    problems.push(`${omitted}: declared omitted as mandatory, but the spec does not list it as Mandatory`)
  }
  if ((FOCUS_COLUMNS as readonly string[]).some(column => normalizeName(column) === normalizeName(omitted))) {
    problems.push(`${omitted}: declared omitted but also exported`)
  }
}

// 2. A real statement validates.
const record: LedgerRecord = {
  requestId: 'req-focus-gate',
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
    path: 'org/acme/dept/eng',
    budgetTagId: 'batch',
    budgetTagName: 'Batch jobs',
    keyId: 'key-1',
  },
}
const csv = toFocusCsv(closePeriod([record], { period: '2026-11', policy: 'budget-tag' }))
const result = validateFocusCsv(csv)
if (!result.valid) {
  for (const issue of result.issues) {
    problems.push(`export row ${issue.row} ${issue.column}: ${issue.rule} — ${issue.message}`)
  }
}

// 3. A deliberate violation must be caught.
const broken = csv.replace(/USD/, 'US dollars')
const brokenResult = validateFocusCsv(broken)
if (brokenResult.valid) {
  problems.push('a BillingCurrency of "US dollars" passed validation; the validator is not checking the spec')
}

if (problems.length > 0) fail(problems)

console.log(`✓ the FOCUS v${FOCUS_SPEC_VERSION} gate holds: ${FOCUS_COLUMNS.length} exported columns match the vendored constraints; ${FOCUS_OMITTED_MANDATORY.length} mandatory columns are declared omitted; a broken currency is rejected.`)
