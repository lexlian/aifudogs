// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-chargeback` — cost allocation and export.
 *
 * | Concern | Module |
 * |---|---|
 * | Calendar-month periods in the org timezone | {@link period.ts} |
 * | Period close, allocation policies, integer-exact split | {@link close.ts} |
 * | FOCUS v1.4 CSV | {@link focus.ts} |
 * | Per-tag dimension view (non-additive) | {@link tags.ts} |
 * | Invoice reconciliation and the drift freeze | {@link reconcile.ts} |
 *
 * The close reads the ledger's immutable path and budget-tag snapshot, not the
 * current tree (D26, D27, D34). A line carries 0-N flat tags as metadata while
 * its identity stays the path; {@link totalsByBudgetTag} is a dimension view,
 * never a partition of the statement total. The statement
 * PDF/XLSX render is deliberately not here yet: its library choice is
 * D36.
 */

export { inPeriod, monthOf, monthReadWindow, monthWindow } from './period.ts'

export {
  assertReconciles,
  closePeriod,
  splitInteger,
} from './close.ts'

export { lineDisplayName, lineResource, UNATTRIBUTED } from './lines.ts'
export type { LineIdentity } from './lines.ts'

export { lineBudgetTags } from './types.ts'
export type { BudgetTagList } from './types.ts'
export { BUDGET_TAG_NOTE, totalsByBudgetTag } from './tags.ts'
export type { BudgetTagTotal, BudgetTagTotals } from './tags.ts'

export type {
  AllocationPolicy,
  BudgetTagFields,
  ChargebackRecord,
  ChargebackStatement,
  ClosePeriodOptions,
  StatementLine,
  StatementTokens,
  StatementTotals,
} from './types.ts'
export { ALLOCATION_POLICIES } from './types.ts'

export {
  FOCUS_COLUMNS,
  focusMoney,
  focusRow,
  periodEnd,
  periodStart,
  toFocusCsv,
} from './focus.ts'
export type { FocusColumn, FocusRow } from './focus.ts'

export {
  FOCUS_OMITTED_MANDATORY,
  FOCUS_SPEC_COMMIT,
  FOCUS_SPEC_SOURCE,
  FOCUS_SPEC_VERSION,
  FOCUS_SUBSET,
  focusConstraints,
} from './focus-constraints.ts'
export type {
  FocusColumnConstraint,
  FocusDataType,
  FocusFeatureLevel,
  FocusValueFormat,
} from './focus-constraints.ts'

export { FocusCsvError, parseFocusCsv, validateFocusCsv } from './focus-validate.ts'
export type { FocusIssue, FocusTable, FocusValidationResult } from './focus-validate.ts'

export { renderStatementPdf, renderStatementXlsx } from './render.ts'

export { reconcileInvoice } from './reconcile.ts'
export { DEFAULT_DRIFT_THRESHOLD } from './reconcile.ts'
export type {
  InvoiceLine,
  ReconciliationResult,
  ReconcileOptions,
  SkuReconciliation,
} from './reconcile.ts'
