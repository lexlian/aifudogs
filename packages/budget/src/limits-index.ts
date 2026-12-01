// SPDX-License-Identifier: Apache-2.0
/**
 * The request-path view of a signed budget snapshot.
 *
 * A snapshot is immutable per generation: it is verified once, swapped by
 * reference, and read by every request until the next generation. The two facts
 * the `budget` phase needs from it — "which limits bind this identity" and "what
 * is this tag called" — therefore belong to the snapshot, not to the request.
 *
 * They used to be derived per request with two `Array.filter` passes over every
 * limit in the fleet's snapshot plus a `find` over the tag list, on the hot path
 * that decides whether a request is admitted at all. The index here is built
 * once per snapshot (memoised on the object) and answers by lookup.
 *
 * Ordering is preserved: a match list is sorted by the limit's position in the
 * snapshot, so the refusal and the warning name the same target in the same
 * order as before.
 */

import type { BudgetLimit, BudgetSnapshot, BudgetTargetKind, RateLimit } from './snapshot.ts'

/** One limit and the position it held in its snapshot. */
interface Indexed<T> {
  readonly limit: T
  readonly ordinal: number
}

/** The lookup view of one snapshot. */
export interface BudgetIndex {
  /**
   * The spend limits binding an organization's identity set, in snapshot order.
   * @param orgId - the organization.
   * @param identities - the target identities the request draws on.
   * @returns the applicable limits.
   */
  spendLimits(orgId: string, identities: Iterable<{ readonly kind: BudgetTargetKind; readonly id: string }>): BudgetLimit[]
  /**
   * The rate limits binding an organization's identity set, in snapshot order.
   * @param orgId - the organization.
   * @param identities - the target identities the request draws on.
   * @returns the applicable limits.
   */
  rateLimits(orgId: string, identities: Iterable<{ readonly kind: BudgetTargetKind; readonly id: string }>): RateLimit[]
  /**
   * A budget tag's display name at the instant the snapshot was compiled.
   * @param orgId - the organization.
   * @param tagId - the tag id.
   * @returns the name, when the snapshot carries it.
   */
  tagName(orgId: string, tagId: string): string | undefined
}

/** The map key for one target. */
function targetKey(orgId: string, kind: BudgetTargetKind, id: string): string {
  return `${orgId}\u0000${kind}\u0000${id}`
}

/** Collect matches in snapshot order. */
function matches<T>(
  byTarget: Map<string, Indexed<T>[]>,
  orgId: string,
  identities: Iterable<{ readonly kind: BudgetTargetKind; readonly id: string }>,
): T[] {
  const found: Indexed<T>[] = []
  for (const identity of identities) {
    const entries = byTarget.get(targetKey(orgId, identity.kind, identity.id))
    if (entries !== undefined) found.push(...entries)
  }
  found.sort((left, right) => left.ordinal - right.ordinal)
  return found.map(entry => entry.limit)
}

/** Index one limit list. */
function indexLimits<T>(limits: readonly T[], keyOf: (limit: T) => string): Map<string, Indexed<T>[]> {
  const byTarget = new Map<string, Indexed<T>[]>()
  limits.forEach((limit, ordinal) => {
    const key = keyOf(limit)
    const entries = byTarget.get(key)
    if (entries === undefined) byTarget.set(key, [{ limit, ordinal }])
    else entries.push({ limit, ordinal })
  })
  return byTarget
}

/**
 * Build the lookup view of one snapshot.
 * @param snapshot - the verified snapshot.
 * @returns the index.
 */
export function buildBudgetIndex(snapshot: BudgetSnapshot): BudgetIndex {
  const spend = indexLimits(snapshot.limits, limit => targetKey(limit.orgId, limit.targetKind, limit.targetId))
  const rates = indexLimits(snapshot.rateLimits ?? [], limit => targetKey(limit.orgId, limit.targetKind, limit.targetId))
  const tags = new Map((snapshot.tags ?? []).map(tag => [`${tag.orgId}\u0000${tag.id}`, tag.name]))

  return {
    spendLimits(orgId, identities) {
      return matches(spend, orgId, identities)
    },
    rateLimits(orgId, identities) {
      return matches(rates, orgId, identities)
    },
    tagName(orgId, tagId) {
      return tags.get(`${orgId}\u0000${tagId}`)
    },
  }
}

/** The memoised indexes, one per snapshot object. */
const indexes = new WeakMap<BudgetSnapshot, BudgetIndex>()

/**
 * The index of a snapshot, built once and reused for its lifetime.
 *
 * The snapshot is immutable and swapped by reference on reload, so the object
 * *is* the generation: an identity check is the build-once property, and a new
 * generation gets a new index without any invalidation logic.
 * @param snapshot - the verified snapshot.
 * @returns the shared index.
 */
export function budgetIndexFor(snapshot: BudgetSnapshot): BudgetIndex {
  const existing = indexes.get(snapshot)
  if (existing !== undefined) return existing
  const built = buildBudgetIndex(snapshot)
  indexes.set(snapshot, built)
  return built
}
