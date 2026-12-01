// SPDX-License-Identifier: Apache-2.0
/**
 * The chargeback statement's shape (D34, D35).
 *
 * A close is **immutable**: it is computed from ledger rows that already carry
 * their path and budget-tag snapshot, and the allocation policy version is
 * stamped on the statement. Re-running a close with a different policy is a
 * new statement, not a rewrite of the old one.
 *
 * There is no cost-centre dimension yet (D34). The dimensions are the node
 * path and the key-bound budget tags; an unresolvable owner is the explicit
 * `unattributed` bucket, never an absorbed row. With 0-N tags a line carries
 * the whole flat list as metadata while its identity stays the path: a
 * per-tag report is a dimension view, not a partition.
 */

import { attributionBudgetTags } from '@aifudogs/gateway-core'
import type { FxRates, GatewayCurrency, LedgerRecord } from '@aifudogs/gateway-accounting'

/** The allocation policies v1 supports (D35 replaced `tag-based`). */
export type AllocationPolicy =
  | 'direct'
  | 'budget-tag'
  | 'weighted-token-share'
  | 'equal-split'
  | 'headcount-share'
  | 'unattributed'

/** Every policy, in the documented order. */
export const ALLOCATION_POLICIES: readonly AllocationPolicy[] = [
  'direct',
  'budget-tag',
  'weighted-token-share',
  'equal-split',
  'headcount-share',
  'unattributed',
]

/** Token totals carried by a statement line. */
export interface StatementTokens {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
}

/**
 * The budget-tag fields a line or an attribution carries.
 *
 * A credential gates a request against **0-N flat tags** (D88), so the
 * authoritative shape is the two lists. The singular pair stays for one format
 * generation as the **first-tag alias**, and every reader applies one rule,
 * {@link lineBudgetTags}, rather than an `??` chain of its own.
 */
export interface BudgetTagFields {
  /**
   * The first budget tag the credential carried at request time.
   *
   * @deprecated Use {@link BudgetTagFields.budgetTagIds} (0-N, D88). Kept as
   * `budgetTagIds[0]` for one format generation.
   */
  readonly budgetTagId?: string
  /**
   * The first tag's name at request time, so a rename cannot rewrite the line.
   *
   * @deprecated Use {@link BudgetTagFields.budgetTagNames} (0-N, D88). Kept as
   * the first tag's name for one format generation.
   */
  readonly budgetTagName?: string
  /**
   * Every budget tag the line carries, in request order (D88).
   *
   * The list is flat: the tags are independent dimensions, not a hierarchy, and
   * a line carrying several does not split its spend between them.
   */
  readonly budgetTagIds?: readonly string[]
  /**
   * The display names of {@link BudgetTagFields.budgetTagIds}, index-aligned.
   *
   * A writer sets this list only when it knows every name; a reader that finds
   * none falls back to the ids rather than inventing a pairing.
   */
  readonly budgetTagNames?: readonly string[]
}

/** The normalised tag list a line carries. */
export interface BudgetTagList {
  /** The tag ids, in request order; one element for a legacy singular line. */
  readonly ids: readonly string[]
  /** The display names, index-aligned with {@link BudgetTagList.ids}. */
  readonly names: readonly string[]
}

/**
 * Read a line's budget tags, v2 or legacy, by the one rule.
 *
 * A non-empty `budgetTagIds` wins; a line that carries only the deprecated
 * singular `budgetTagId` reads as a **one-element list**. The names follow the
 * same shape, and the reading delegates to the core's
 * `attributionBudgetTags` so a statement line and the ledger row it came from
 * cannot disagree about what a tag list means.
 * @param line - the statement line, or any object with the tag fields.
 * @returns the ids and their aligned names; both empty when the line has no tag.
 */
export function lineBudgetTags(line: BudgetTagFields): BudgetTagList {
  return attributionBudgetTags(line)
}

/** One statement line. */
export interface StatementLine extends BudgetTagFields {
  /**
   * The node path, or `unattributed`. Absent for a budget-tag line.
   *
   * The path is the line's identity: the tag list never competes with it.
   */
  readonly path?: string
  /**
   * The human label the console shows, decided once at close.
   *
   * Absent on a statement written before this field existed; a reader then
   * falls back to the path, then the tag names, then the tag ids.
   */
  readonly displayName?: string
  /** The allocated contract cost in integer micro-USD. */
  readonly costMicros: number
  /** The allocated undiscounted list cost (D-BILL-5). */
  readonly listCostMicros?: number
  /** The allocated cost after batch/contract multipliers. */
  readonly effectiveCostMicros?: number
  /** The allocated final contract cost; equal to `costMicros` on new closes. */
  readonly contractCostMicros?: number
  /** The allocated tokens. */
  readonly tokens: StatementTokens
  /** The allocated request count. */
  readonly requests: number
  /** The allocated requests that had no price. */
  readonly unpricedRequests: number
}

/** The totals a statement must reconcile to. */
export interface StatementTotals {
  readonly costMicros: number
  readonly listCostMicros?: number
  readonly effectiveCostMicros?: number
  readonly contractCostMicros?: number
  readonly tokens: StatementTokens
  readonly requests: number
  readonly unpricedRequests: number
}

/** A closed period. */
export interface ChargebackStatement {
  /** The calendar month (`YYYY-MM`). */
  readonly period: string
  /** The organization's IANA timezone. */
  readonly timezone: string
  /** The allocation policy. */
  readonly policy: AllocationPolicy
  /** The policy's version, stamped so a past statement is re-derivable. */
  readonly policyVersion: string
  /** When the close ran. */
  readonly closedAt: string
  /** The currency the frozen amounts are denominated in. */
  readonly currency: GatewayCurrency
  /**
   * The FX snapshot frozen at close, absent on a same-currency statement and
   * on statements written before this field existed. An invoice artifact must
   * not move when the live rate moves.
   */
  readonly fx?: FxRates
  /** The lines, deterministically ordered. */
  readonly lines: readonly StatementLine[]
  /** The totals. */
  readonly totals: StatementTotals
}

/** The options a close takes. */
export interface ClosePeriodOptions {
  /** The month to close (`YYYY-MM`). */
  readonly period: string
  /** The organization's IANA timezone; defaults to UTC. */
  readonly timezone?: string
  /** The allocation policy; defaults to `direct`. */
  readonly policy?: AllocationPolicy
  /** The policy's version; defaults to `1`. */
  readonly policyVersion?: string
  /** The clock for `closedAt`; defaults to the wall clock. */
  readonly now?: () => Date
  /**
   * FTE counts per path, required by `headcount-share`.
   *
   * A path in the period without a positive count is a configuration error and
   * fails the close rather than silently dropping or zero-weighting its cost.
   */
  readonly headcounts?: Readonly<Record<string, number>>
  /** The currency label for the statement; defaults to `USD`. */
  readonly currency?: GatewayCurrency
  /** The FX snapshot to freeze into the statement, when it converts. */
  readonly fx?: FxRates
}

/** A ledger row, as the close reads it. */
export type ChargebackRecord = LedgerRecord
