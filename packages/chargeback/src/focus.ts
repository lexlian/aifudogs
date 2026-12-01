// SPDX-License-Identifier: Apache-2.0
/**
 * FOCUS v1.4 export.
 *
 * The statement is aggregated by path and budget tag, not by SKU, so the
 * export carries the allocation identity FOCUS v1.4 added —
 * `AllocatedMethodID` for the policy, `AllocatedResourceID` for the allocated
 * target, `AllocatedResourceName` for its display name, and `AllocatedTags`
 * for the tag list. A direct charge carries none of them: the spec makes
 * those columns null when the charge is not a split-cost allocation.
 *
 * **This is a subset, not a complete FOCUS dataset.** The constraints for the
 * exported columns are declared in `focus-constraints.ts`, transcribed from the
 * vendored specification under `docs/specs/focus/v1.4/`, and validated by
 * `focus-validate.ts` in CI. The omitted mandatory columns are listed in
 * `FOCUS_OMITTED_MANDATORY`; a consumer must not read their absence as zero.
 *
 * The file is CSV (RFC 4180 quoting) rather than Parquet: it needs no native
 * dependency, and the downstream FinOps pipeline can convert it. Null is an
 * empty, unquoted field (see `docs/specs/focus/README.md`).
 */

import { costOf, formatMoney } from '@aifudogs/gateway-accounting'
import type { ChargebackStatement, StatementLine } from './types.ts'
import { lineBudgetTags } from './types.ts'
import { monthWindow } from './period.ts'
import { lineResource } from './lines.ts'
import { BUDGET_TAG_NOTE } from './tags.ts'

/** The exported columns, in order. */
export const FOCUS_COLUMNS = [
  'BilledCost',
  'EffectiveCost',
  'ListCost',
  'BillingCurrency',
  'ChargePeriodStart',
  'ChargePeriodEnd',
  'ResourceId',
  'ResourceName',
  'ServiceName',
  'ServiceProviderName',
  'AllocatedMethodID',
  'AllocatedResourceID',
  'AllocatedResourceName',
  'AllocatedTags',
  'PricingQuantity',
  'PricingUnit',
  'ConsumedQuantity',
  'ConsumedUnit',
] as const

/** One exported column. */
export type FocusColumn = (typeof FOCUS_COLUMNS)[number]

/** One FOCUS row. */
export type FocusRow = Record<FocusColumn, string>

/**
 * Render integer micro-USD as a fixed six-decimal amount, without a symbol.
 *
 * Delegates to the accounting package's one formatter so the FOCUS column
 * and every other reading share the arithmetic. A FOCUS cost is non-negative by
 * the spec, so a negative amount is refused rather than rendered.
 * @param micros - integer micro-dollars.
 * @returns the amount, e.g. `0.003000`.
 */
export function focusMoney(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new Error('a FOCUS cost must be non-negative integer micros')
  return formatMoney({ micros }, { symbol: '', places: 6 })
}

/**
 * The inclusive start of a `YYYY-MM` period, as a FOCUS instant.
 *
 * The period is the organization's calendar month, so a non-UTC zone
 * begins at the zone's offset rather than at midnight UTC. The format keeps the
 * previous bytes for UTC (`2026-11-01T00:00:00Z`).
 * @param period - the month.
 * @param timezone - the organization's IANA zone; defaults to UTC.
 * @returns the start instant.
 */
export function periodStart(period: string, timezone = 'UTC'): string {
  return focusInstant(monthWindow(period, timezone).from)
}

/**
 * The exclusive end of a `YYYY-MM` period, as a FOCUS instant.
 * @param period - the month.
 * @param timezone - the organization's IANA zone; defaults to UTC.
 * @returns the end instant.
 */
export function periodEnd(period: string, timezone = 'UTC'): string {
  return focusInstant(monthWindow(period, timezone).to)
}

/** Render an instant the way FOCUS expects: second precision, `Z`. */
function focusInstant(at: Date): string {
  return at.toISOString().replace('.000Z', 'Z')
}

/** Quote one CSV field. */
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

/** The allocation identity a line carries, when it is a split-cost allocation. */
interface Allocation {
  /** `AllocatedMethodID`. */
  readonly method: string
  /** `AllocatedResourceID`. */
  readonly resourceId: string
  /** `AllocatedResourceName`. */
  readonly resourceName: string
  /** `AllocatedTags`, when the allocation target has tags. */
  readonly tags?: Readonly<Record<string, string>>
}

/**
 * The allocation identity for a line, or `undefined` for a direct/unallocated
 * charge.
 *
 * FOCUS v1.4: `AllocatedMethodId` and `AllocatedResourceId` must be null when
 * the charge is not related to a data-generator split allocation, and
 * `AllocatedResourceId` must be null for the unallocated portion. A `direct`
 * or `unattributed` statement therefore carries no allocation fields; the
 * budget-tag and shared-cost policies do.
 *
 * **The tag list is metadata, not a second identity.** A FOCUS row has exactly
 * one `AllocatedResourceID`, so the budget-tag policy keeps writing the **first
 * tag** there — the key an existing consumer already joins on — and carries the
 * whole list in `AllocatedTags` under three comma-separated keys:
 *
 * - `budget_tag` — the first id (the stable key, unchanged from before 0-N);
 * - `budget_tags` — every id, in request order;
 * - `budget_tag_names` — the aligned names, when the row knew them;
 * - `budget_tags_note` — the non-additivity caveat, on a multi-tag row only,
 *   so the artefact states it itself.
 *
 * `AllocatedTags` is a flat **reporting map**: the ids are a list, not a
 * hierarchy, and a consumer that groups rows by `budget_tag` (or any list
 * element) must not sum the groups — a row carrying two tags appears under both.
 * @param statement - the statement, for its policy.
 * @param line - the line.
 * @returns the allocation identity, or `undefined`.
 */
function allocationOf(statement: ChargebackStatement, line: StatementLine): Allocation | undefined {
  const policy = statement.policy
  if (policy === 'direct' || policy === 'unattributed') return undefined
  if (policy === 'budget-tag') {
    const { ids, names } = lineBudgetTags(line)
    const first = ids[0]
    if (first === undefined) return undefined
    return {
      method: policy,
      resourceId: first,
      resourceName: names[0] ?? first,
      tags: {
        budget_tag: first,
        budget_tags: ids.join(','),
        ...(names.length > 0 ? { budget_tag_names: names.join(',') } : {}),
        ...(ids.length > 1 ? { budget_tags_note: BUDGET_TAG_NOTE } : {}),
      },
    }
  }
  // The shared-cost policies allocate to a node path; the path is the
  // allocated resource, and there is no tag to assert.
  if (line.path === undefined) return undefined
  return { method: policy, resourceId: line.path, resourceName: line.path }
}

/**
 * Render one statement row as FOCUS columns.
 * @param statement - the statement the row belongs to.
 * @param line - the line.
 * @returns the row.
 */
export function focusRow(statement: ChargebackStatement, line: StatementLine): FocusRow {
  const resource = lineResource(line)
  const allocation = allocationOf(statement, line)
  const tokens = line.tokens.input + line.tokens.output + line.tokens.cacheRead
    + line.tokens.cacheWrite + line.tokens.reasoning
  // The one cost rule also covers a contract-only line: it is worth its
  // contract amount in every column rather than falling back to a missing
  // `costMicros` and throwing on an undefined money value.
  const cost = costOf(line)
  const billed = focusMoney(cost.contract.micros)
  const effective = focusMoney(cost.effective.micros)
  const list = focusMoney(cost.list.micros)
  return {
    BilledCost: billed,
    EffectiveCost: effective,
    ListCost: list,
    BillingCurrency: statement.currency,
    ChargePeriodStart: periodStart(statement.period, statement.timezone),
    ChargePeriodEnd: periodEnd(statement.period, statement.timezone),
    ResourceId: resource.id,
    ResourceName: resource.name,
    ServiceName: 'aifudogs',
    ServiceProviderName: 'aifudogs',
    // A null FOCUS value is an empty CSV field; see the module doc.
    AllocatedMethodID: allocation?.method ?? '',
    AllocatedResourceID: allocation?.resourceId ?? '',
    AllocatedResourceName: allocation?.resourceName ?? '',
    AllocatedTags: allocation?.tags === undefined ? '' : JSON.stringify(allocation.tags),
    PricingQuantity: String(tokens),
    PricingUnit: 'Tokens',
    ConsumedQuantity: String(tokens),
    ConsumedUnit: 'Tokens',
  }
}

/**
 * Render a statement as FOCUS CSV.
 * @param statement - the statement.
 * @returns the CSV text, with a trailing newline.
 */
export function toFocusCsv(statement: ChargebackStatement): string {
  const header = FOCUS_COLUMNS.join(',')
  const lines = statement.lines.map((line) => {
    const row = focusRow(statement, line)
    return FOCUS_COLUMNS.map(column => csvField(row[column])).join(',')
  })
  return `${[header, ...lines].join('\n')}\n`
}
