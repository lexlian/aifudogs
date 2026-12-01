// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane's budget namespace (D26–D28).
 *
 * Two independent mechanisms live here:
 *
 * - a **unit budget** binds to an `org_unit` and participates in the ancestor
 *   walk;
 * - a **budget tag budget** binds to a flat, registered `budget_tag` and does
 *   not.
 *
 * They share one limit table because the evaluation is one call, but the
 * `targetKind` discriminator keeps their semantics apart: a tag never inherits
 * a unit's limit, and a unit never rolls a tag up.
 *
 * Every write bumps `budget_config_version` **in the same transaction**, so the
 * signed snapshot a data plane loads is a version, not a hope.
 */

import { BUDGET_TARGET_KINDS, BUDGET_WINDOWS } from '@aifudogs/gateway-budget'
import type { BudgetTargetKind, BudgetWindow } from '@aifudogs/gateway-budget'

/** A flat, key-bound budget family (D27). */
export interface BudgetTag {
  /** The organization. */
  readonly orgId: string
  /** The tag's id. */
  readonly id: string
  /** The tag's display name; unique within the organization. */
  readonly name: string
  /** When it was created. */
  readonly createdAt: string
}

/**
 * What a limit applies to, and the windows a limit spans.
 *
 * One declaration, in the package that owns the signed snapshot
 * (`@aifudogs/gateway-budget`); the control plane re-exports it rather than
 * repeating the union, so a new kind or window cannot reach the data plane and
 * miss the admin routes.
 */
export type { BudgetTargetKind, BudgetWindow }

/** The budget windows, under the control plane's older name. */
export type BudgetWindowName = BudgetWindow

/** Whether a value names a known window. */
export function isBudgetWindow(value: unknown): value is BudgetWindowName {
  return typeof value === 'string' && (BUDGET_WINDOWS as readonly string[]).includes(value)
}

/** Whether a value names a known target kind. */
export function isBudgetTargetKind(value: unknown): value is BudgetTargetKind {
  return typeof value === 'string' && (BUDGET_TARGET_KINDS as readonly string[]).includes(value)
}

/** One stored RPM/TPM limit (D-BILL-7). */
export interface StoredRateLimit {
  readonly id: string
  readonly orgId: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly rpm?: number
  readonly tpm?: number
  readonly createdAt: string
}

/** The input to a rate-limit creation. */
export interface CreateRateLimitInput {
  readonly id?: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly rpm?: number
  readonly tpm?: number
}

/** The input to a rate-limit update. */
export interface UpdateRateLimitInput {
  readonly rpm?: number | null
  readonly tpm?: number | null
}

/** One stored limit, as the control plane sees it. */
export interface StoredBudgetLimit {
  readonly id: string
  readonly orgId: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindowName
  readonly warnMicros?: number
  readonly hardMicros?: number
  readonly anchorAt: string
  readonly createdAt: string
}

/** One target's consumption inside the window the data plane enforces. */
export interface BudgetConsumptionEntry {
  /** Whether the limit binds a tree node or a budget tag. */
  readonly targetKind: BudgetTargetKind
  /** The node or tag id. */
  readonly targetId: string
  /** The window the limit uses. */
  readonly window: BudgetWindowName
  /** The window's start key, computed exactly as the data plane computes it. */
  readonly windowStart: string
  /** Spent micro-USD in the window. */
  readonly spentMicros: number
  /** Requests that settled in the window. */
  readonly requests: number
}

/** One stored temporary exception. */
export interface StoredBudgetException {
  readonly id: string
  readonly orgId: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindowName
  readonly extraMicros: number
  readonly expiresAt: string
  readonly createdAt: string
}

/** The input to a budget-tag creation. */
export interface CreateBudgetTagInput {
  readonly id?: string
  readonly name: string
}

/** The input to a limit creation. */
export interface CreateBudgetLimitInput {
  readonly id?: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindowName
  readonly warnMicros?: number
  readonly hardMicros?: number
  /**
   * The 5-hour anchor.
   *
   * Callers do not normally supply it: it defaults to the creation instant
   * rounded up to the next whole hour, and it is immutable afterwards.
   */
  readonly anchorAt?: string
}

/** The input to a limit update. */
export interface UpdateBudgetLimitInput {
  readonly warnMicros?: number | null
  readonly hardMicros?: number | null
}

/** The input to an exception creation. */
export interface CreateBudgetExceptionInput {
  readonly id?: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindowName
  readonly extraMicros: number
  readonly expiresAt: string
}

/** A durable service-account revocation. */
export interface ServiceAccountRevocation {
  readonly orgId: string
  readonly jti: string
  readonly principalId: string
  /** The assertion's own expiry: after it, the entry is garbage. */
  readonly expiresAt: string
  readonly revokedAt: string
  readonly reason?: string
}

/** One org unit, as the budget view needs it. */
export interface BudgetUnit {
  readonly id: string
  readonly parentId?: string
  readonly kind: string
  readonly name: string
  readonly path: string
}
