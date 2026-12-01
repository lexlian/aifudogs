// SPDX-License-Identifier: Apache-2.0
/**
 * The one rendering of a budget target.
 *
 * A refusal (`402`/`429` `details.scope`), a warning header
 * (`X-Gateway-Budget-Warning: scope=…`) and the console all name the same
 * target, so the string has one home. It used to be rendered three times in
 * one plugin — once while building identities, once from a `switch` for the
 * spend limits, and once from nested ternaries for the rate limits — which
 * meant a warning and its refusal could name one scope differently and a new
 * target kind silently fell through a `default` branch.
 *
 * A **unit** label is the credential's real path cut at the target (D85): a
 * node of a tenant-defined kind is named the way it exists, never rebuilt from
 * the retired flat level fields. Every other kind is its prefix and id.
 */

import { scopeSegments } from '@aifudogs/gateway-core'
import { BUDGET_TARGET_KINDS_TABLE } from './snapshot.ts'
import type { BudgetLimit, BudgetTargetKind, RateLimit } from './snapshot.ts'

/** The target identity a rate limit or a limit binds. */
export type TargetIdentity = Pick<BudgetLimit, 'targetKind' | 'targetId'>

/**
 * The prefix-and-id label of a non-path target.
 *
 * A unit's label is the path-prefixed form ({@link unitPathLabel}); this is
 * the fallback when no path is available, and the whole label for the other
 * three kinds.
 * @param kind - the target kind.
 * @param id - the unit, tag, key or principal id.
 * @returns the label.
 */
export function targetLabel(kind: BudgetTargetKind, id: string): string {
  return `${BUDGET_TARGET_KINDS_TABLE[kind].label}/${id}`
}

/**
 * The label of an org-unit target, cut at the node the limit binds.
 *
 * The path is the credential's materialized snapshot; the label renders its
 * `level/id` pairs in order and stops at the target. A target the path does
 * not name renders the whole path, which is what the previous in-plugin copy
 * did — a refusal still names a real scope rather than an empty string.
 * @param path - the materialized org path.
 * @param targetId - the unit the limit binds.
 * @returns the label.
 */
export function unitPathLabel(path: string, targetId: string): string {
  const ids = scopeSegments(path).map(segment => segment.id)
  const index = ids.indexOf(targetId)
  const parts = index >= 0 ? ids.slice(0, index + 1) : ids
  return parts.length === 0 ? targetLabel('unit', targetId) : parts.join('/')
}

/**
 * The label a spend limit names.
 * @param limit - the limit, or any target identity.
 * @param path - the credential's materialized path, when it has one.
 * @returns the label.
 */
export function spendLabel(limit: TargetIdentity, path?: string): string {
  if (limit.targetKind !== 'unit') return targetLabel(limit.targetKind, limit.targetId)
  return path === undefined || path.length === 0
    ? targetLabel('unit', limit.targetId)
    : unitPathLabel(path, limit.targetId)
}

/**
 * The label a rate-limit refusal names.
 *
 * The dimension is derived from which thresholds the limit declares, so a
 * limit that carries both is named `RPM/TPM` rather than by whichever was
 * checked first.
 * @param limit - the rate limit.
 * @returns the label.
 */
export function rateLabel(limit: RateLimit | (TargetIdentity & { readonly rpm?: number; readonly tpm?: number })): string {
  const dimension = limit.rpm === undefined ? 'TPM' : limit.tpm === undefined ? 'RPM' : 'RPM/TPM'
  return `${dimension} ${targetLabel(limit.targetKind, limit.targetId)}`
}
