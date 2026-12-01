// SPDX-License-Identifier: Apache-2.0
/**
 * The budget snapshot (D32).
 *
 * The control plane owns the budget rows; the data plane must never call it on
 * the request path. The delivery is therefore a **versioned snapshot** held in
 * memory: the signed gateway config bundle authenticates the envelope, and
 * the data plane validates the shape and swaps a single immutable reference.
 *
 * The validation here is deliberately stricter than a type check. A snapshot
 * can be internally inconsistent — a warning above its hard limit, a duplicate
 * target, a negative amount. A snapshot that fails any check is refused
 * **whole**: a partially applied limit set would enforce some budgets and
 * quietly ignore others.
 */

import { isValidTimeZone } from './window.ts'

/** The budget windows (D28; `weekly` added by D-BILL-6). */
export type BudgetWindow = '5hour' | 'daily' | 'weekly' | 'monthly'

/** Every window, in the order the documentation lists them. */
export const BUDGET_WINDOWS: readonly BudgetWindow[] = ['5hour', 'daily', 'weekly', 'monthly']

/**
 * The one keyed home of the budget target-kind closed set.
 *
 * The exported type, the label prefix and the reservation-key segment are all
 * derived from this table, so adding a kind is a single edit here. The
 * key-entitlement kind set in `control` is a **different** closed set (they
 * share only `budget_tag`) and must not be merged into this one.
 */
export const BUDGET_TARGET_KINDS_TABLE = {
  unit:       { label: 'unit',       segment: 'u'  },
  budget_tag: { label: 'budget-tag', segment: 'bt' },
  key:        { label: 'key',        segment: 'k'  },
  principal:  { label: 'principal',  segment: 'p'  },
} as const satisfies Record<string, { readonly label: string; readonly segment: string }>

/** What a budget or rate limit applies to (D26, D27, D-BILL-6). */
export type BudgetTargetKind = keyof typeof BUDGET_TARGET_KINDS_TABLE

/** Every target kind, in declaration order. */
export const BUDGET_TARGET_KINDS: readonly BudgetTargetKind[] =
  Object.keys(BUDGET_TARGET_KINDS_TABLE) as BudgetTargetKind[]

/** One budget limit. */
export interface BudgetLimit {
  /** The limit's id, unique within its organization. */
  readonly id: string
  /** The organization the limit belongs to. */
  readonly orgId: string
  /** Whether the target is an org unit or a budget tag. */
  readonly targetKind: BudgetTargetKind
  /** The unit id or budget-tag id. Ids, never paths: a move must not split a counter. */
  readonly targetId: string
  /** The window the limit applies to. */
  readonly window: BudgetWindow
  /**
   * The currency the thresholds were written in. The writer stamps the
   * global currency when the limit is created; historical rows read as USD, so
   * a limit written before this field existed never silently becomes CNY.
   */
  readonly currency?: 'USD' | 'CNY'
  /** The warning threshold, in micros; the request is admitted and flagged. */
  readonly warnMicros?: number
  /** The hard threshold, in micros; the request is refused with 402. */
  readonly hardMicros?: number
  /**
   * The 5-hour window's anchor, ISO 8601.
   *
   * The budget's creation time rounded **up** to the next whole hour. Immutable
   * after creation, so editing a threshold never resets the counter.
   */
  readonly anchorAt: string
  /** When the limit was created. */
  readonly createdAt: string
}

/** One RPM/TPM limit, in the same snapshot as spend (D-BILL-7). */
export interface RateLimit {
  /** The limit's id, unique within its organization. */
  readonly id: string
  /** The organization. */
  readonly orgId: string
  /** The target the limit binds. */
  readonly targetKind: BudgetTargetKind
  /** The unit, tag, key or principal id. */
  readonly targetId: string
  /** Requests per UTC minute; absent means no request-rate limit. */
  readonly rpm?: number
  /** Tokens per UTC minute; absent means no token-rate limit. */
  readonly tpm?: number
  /** When the limit was created. */
  readonly createdAt: string
}

/** A temporary increase to one limit's headroom. */
export interface BudgetException {
  /** The exception's id. */
  readonly id: string
  /** The organization. */
  readonly orgId: string
  /** The target kind. */
  readonly targetKind: BudgetTargetKind
  /** The unit id or budget-tag id. */
  readonly targetId: string
  /** The window it extends. */
  readonly window: BudgetWindow
  /** The extra headroom, in micros. */
  readonly extraMicros: number
  /** When the exception stops applying (ISO 8601). */
  readonly expiresAt: string
  /** When it was created. */
  readonly createdAt: string
}

/** A registered budget tag, carried so a row can snapshot its name. */
export interface BudgetTagInfo {
  /** The organization. */
  readonly orgId: string
  /** The tag id. */
  readonly id: string
  /** The display name at the instant the snapshot was compiled. */
  readonly name: string
}

/** The full limit set for every tenant an instance serves (D32). */
export interface BudgetSnapshot {
  /** The monotonic generation; a value not greater than the current one is ignored. */
  readonly generation: number
  /** When the snapshot was compiled. */
  readonly compiledAt: string
  /** Each organization's IANA timezone, keyed by org id; absent means UTC. */
  readonly timezones: Readonly<Record<string, string>>
  /** The registered tags, so a ledger row can snapshot the name at request time. */
  readonly tags?: readonly BudgetTagInfo[]
  /** Every spend limit. */
  readonly limits: readonly BudgetLimit[]
  /** Every RPM/TPM limit (D-BILL-7). Absent on a snapshot written before them. */
  readonly rateLimits?: readonly RateLimit[]
  /** Every temporary exception. */
  readonly exceptions: readonly BudgetException[]
}

/**
 * Serialize a value deterministically.
 *
 * Object keys are sorted recursively, so two processes compiling the same rows
 * produce the same bytes — which is what makes a digest verifiable across the
 * fleet. This is the same rule as the policy bundle's canonical JSON; it is
 * reimplemented here so the budget package does not depend on the plugin
 * runtime and creates no cycle through `plugins`.
 * @param value - the value.
 * @returns the canonical JSON.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
  return `{${entries.join(',')}}`
}

/** The result of verifying a snapshot. */
export type SnapshotVerification =
  | { readonly ok: true; readonly snapshot: BudgetSnapshot }
  | { readonly ok: false; readonly reason: string }

/** Whether a value is a non-negative integer. */
function isMicros(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Whether a value is a usable identifier. */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

/** Whether a string is a parseable instant. */
function isInstant(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/**
 * Validate a snapshot's internal consistency.
 *
 * The checks are the ones a buggy compiler could violate, and every one of them
 * is a reason to refuse the whole snapshot rather than apply part of it:
 *
 * - the generation is a non-negative safe integer;
 * - every target kind and window is known;
 * - a warning is below its hard limit;
 * - no two limits name the same `(org, target, window)`;
 * - a budget tag limit's target is a non-empty id (the registry owns existence);
 * - an exception's expiry parses and its amount is positive.
 * @param snapshot - the candidate.
 * @returns whether it is usable.
 */
export function validateSnapshot(snapshot: BudgetSnapshot): SnapshotVerification {
  if (typeof snapshot !== 'object' || snapshot === null) {
    return { ok: false, reason: 'the snapshot is not an object' }
  }
  if (!Number.isSafeInteger(snapshot.generation) || snapshot.generation < 0) {
    return { ok: false, reason: 'the generation is not a non-negative integer' }
  }
  if (!isInstant(snapshot.compiledAt)) {
    return { ok: false, reason: 'compiledAt is not an ISO 8601 instant' }
  }
  if (typeof snapshot.timezones !== 'object' || snapshot.timezones === null) {
    return { ok: false, reason: 'the timezone map is not an object' }
  }
  for (const [orgId, timezone] of Object.entries(snapshot.timezones)) {
    if (!isId(orgId)) return { ok: false, reason: 'a timezone names an empty organization' }
    if (typeof timezone !== 'string' || timezone.length === 0) {
      return { ok: false, reason: `the timezone for "${orgId}" is empty` }
    }
    // An unknown IANA zone must not reach the data plane.
    if (!isValidTimeZone(timezone)) {
      return { ok: false, reason: `the timezone "${timezone}" is not an IANA zone` }
    }
  }
  if (!Array.isArray(snapshot.limits) || !Array.isArray(snapshot.exceptions)) {
    return { ok: false, reason: 'limits and exceptions must be arrays' }
  }
  if (snapshot.rateLimits !== undefined && !Array.isArray(snapshot.rateLimits)) {
    return { ok: false, reason: 'rateLimits must be an array' }
  }
  if (snapshot.tags !== undefined) {
    if (!Array.isArray(snapshot.tags)) return { ok: false, reason: 'tags must be an array' }
    const tagIds = new Set<string>()
    for (const tag of snapshot.tags) {
      if (!isId(tag.orgId) || !isId(tag.id) || typeof tag.name !== 'string' || tag.name.length === 0) {
        return { ok: false, reason: 'a budget tag is missing an organization, id, or name' }
      }
      const key = `${tag.orgId}\u0000${tag.id}`
      if (tagIds.has(key)) return { ok: false, reason: `the budget tag "${tag.id}" appears twice` }
      tagIds.add(key)
    }
  }

  const ids = new Set<string>()
  const targets = new Set<string>()
  for (const limit of snapshot.limits) {
    if (!isId(limit.id) || !isId(limit.orgId) || !isId(limit.targetId)) {
      return { ok: false, reason: 'a limit is missing an id, organization, or target' }
    }
    if (!BUDGET_TARGET_KINDS.includes(limit.targetKind)) {
      return { ok: false, reason: `the limit "${limit.id}" has an unknown target kind` }
    }
    if (!BUDGET_WINDOWS.includes(limit.window)) {
      return { ok: false, reason: `the limit "${limit.id}" has an unknown window` }
    }
    if (limit.warnMicros !== undefined && !isMicros(limit.warnMicros)) {
      return { ok: false, reason: `the warning on "${limit.id}" is not micros` }
    }
    if (limit.hardMicros !== undefined && !isMicros(limit.hardMicros)) {
      return { ok: false, reason: `the hard limit on "${limit.id}" is not micros` }
    }
    if (limit.warnMicros !== undefined && limit.hardMicros !== undefined && limit.warnMicros >= limit.hardMicros) {
      return { ok: false, reason: `the limit "${limit.id}" warns at or above its hard limit` }
    }
    if (limit.warnMicros === undefined && limit.hardMicros === undefined) {
      return { ok: false, reason: `the limit "${limit.id}" has no threshold` }
    }
    if (!isInstant(limit.anchorAt) || !isInstant(limit.createdAt)) {
      return { ok: false, reason: `the limit "${limit.id}" has an unparseable timestamp` }
    }
    if (ids.has(limit.id)) return { ok: false, reason: `the limit id "${limit.id}" appears twice` }
    ids.add(limit.id)
    const target = `${limit.orgId}\u0000${limit.targetKind}\u0000${limit.targetId}\u0000${limit.window}`
    if (targets.has(target)) {
      return { ok: false, reason: `the target "${limit.targetId}" has two "${limit.window}" limits` }
    }
    targets.add(target)
  }

  const rateIds = new Set<string>()
  const rateTargets = new Set<string>()
  for (const limit of snapshot.rateLimits ?? []) {
    if (!isId(limit.id) || !isId(limit.orgId) || !isId(limit.targetId)) {
      return { ok: false, reason: 'a rate limit is missing an id, organization, or target' }
    }
    if (!BUDGET_TARGET_KINDS.includes(limit.targetKind)) {
      return { ok: false, reason: `the rate limit "${limit.id}" has an unknown target kind` }
    }
    for (const value of [limit.rpm, limit.tpm]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        return { ok: false, reason: `the rate limit "${limit.id}" has a non-positive RPM/TPM value` }
      }
    }
    if (limit.rpm === undefined && limit.tpm === undefined) {
      return { ok: false, reason: `the rate limit "${limit.id}" has neither RPM nor TPM` }
    }
    if (!isInstant(limit.createdAt)) {
      return { ok: false, reason: `the rate limit "${limit.id}" has an unparseable timestamp` }
    }
    if (rateIds.has(limit.id)) return { ok: false, reason: `the rate limit id "${limit.id}" appears twice` }
    rateIds.add(limit.id)
    const target = `${limit.orgId}\u0000${limit.targetKind}\u0000${limit.targetId}`
    if (rateTargets.has(target)) {
      return { ok: false, reason: `the target "${limit.targetId}" has two rate limits` }
    }
    rateTargets.add(target)
  }

  for (const exception of snapshot.exceptions) {
    if (!isId(exception.id) || !isId(exception.orgId) || !isId(exception.targetId)) {
      return { ok: false, reason: 'an exception is missing an id, organization, or target' }
    }
    if (!BUDGET_TARGET_KINDS.includes(exception.targetKind) || !BUDGET_WINDOWS.includes(exception.window)) {
      return { ok: false, reason: `the exception "${exception.id}" has an unknown target or window` }
    }
    if (!isMicros(exception.extraMicros) || exception.extraMicros === 0) {
      return { ok: false, reason: `the exception "${exception.id}" adds no headroom` }
    }
    if (!isInstant(exception.expiresAt) || !isInstant(exception.createdAt)) {
      return { ok: false, reason: `the exception "${exception.id}" has an unparseable timestamp` }
    }
  }

  return { ok: true, snapshot }
}

/**
 * Merge per-organization snapshots into the one a data plane holds.
 *
 * The generation is the **sum** of the per-organization versions. Summing is
 * monotonic for any organization's change — a max would hide a lower-numbered
 * tenant's bump — and a single-tenant deployment's generation is exactly its
 * configuration version.
 * @param snapshots - the per-organization snapshots.
 * @returns the merged snapshot.
 */
export function mergeSnapshots(snapshots: readonly BudgetSnapshot[]): BudgetSnapshot {
  const timezones: Record<string, string> = {}
  const tags: BudgetTagInfo[] = []
  const limits: BudgetLimit[] = []
  const rateLimits: RateLimit[] = []
  const exceptions: BudgetException[] = []
  let generation = 0
  let compiledAt = new Date(0).toISOString()
  for (const snapshot of snapshots) {
    generation += snapshot.generation
    if (Date.parse(snapshot.compiledAt) > Date.parse(compiledAt)) compiledAt = snapshot.compiledAt
    Object.assign(timezones, snapshot.timezones)
    tags.push(...(snapshot.tags ?? []))
    limits.push(...snapshot.limits)
    rateLimits.push(...(snapshot.rateLimits ?? []))
    exceptions.push(...snapshot.exceptions)
  }
  return { generation, compiledAt, timezones, tags, limits, rateLimits, exceptions }
}
