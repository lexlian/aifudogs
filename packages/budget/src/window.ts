// SPDX-License-Identifier: Apache-2.0
/**
 * Budget windows and reservation keys.
 *
 * A counter is keyed on the window **start**, not on "now", so every node in a
 * fleet computes the same key for the same request. That property is what makes
 * a shared Redis counter meaningful: two nodes that disagree about where a day
 * begins are two budgets.
 *
 * | window | boundary |
 * |---|---|
 * | `5hour` | tumbling, anchored per budget at the next whole hour after creation |
 * | `daily` | the organization's calendar day in its IANA timezone |
 * | `monthly` | the organization's calendar month in the same timezone |
 *
 * The 5-hour anchor is **per budget target**, not per credential: a shared node
 * or budget tag must not fragment into one counter per key. It is immutable, so
 * editing a threshold never resets the window.
 */

import { BUDGET_TARGET_KINDS_TABLE } from './snapshot.ts'
import type { BudgetTargetKind, BudgetWindow } from './snapshot.ts'

/** The 5-hour window's length in milliseconds. */
export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000

/** The weekly window's length in milliseconds. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Round a creation instant **up** to the next whole hour.
 *
 * Created at 09:37 → 10:00; created exactly at 10:00 → 10:00. This is the
 * budget's immutable anchor.
 * @param createdAt - the budget's creation instant.
 * @returns the anchor, ISO 8601.
 */
export function anchorAtFor(createdAt: Date): string {
  const ms = createdAt.getTime()
  return new Date(Math.ceil(ms / 3_600_000) * 3_600_000).toISOString()
}

/** The calendar parts of an instant in a timezone. */
function calendarParts(at: Date, timezone: string): { year: string; month: string; day: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at)
  const value = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  return { year: value('year'), month: value('month'), day: value('day') }
}

/** Truncate an instant to the minute, UTC. */
function isoMinute(at: Date): string {
  return at.toISOString().slice(0, 16)
}

/**
 * The start of the window an instant falls in.
 *
 * `5hour` and `weekly` return the anchored boundary as a minute-precision ISO
 * instant; `daily` returns `YYYY-MM-DD`; `monthly` returns `YYYY-MM`. The
 * different shapes are intentional — a daily boundary is a calendar day, not an
 * instant.
 * @param window - the window.
 * @param at - the instant.
 * @param anchorAt - the budget's 5-hour anchor (ignored by the calendar windows).
 * @param timezone - the organization's IANA timezone; defaults to UTC.
 * @returns the window start.
 */
export function windowStart(
  window: BudgetWindow,
  at: Date,
  anchorAt: string,
  timezone = 'UTC',
): string {
  if (window === '5hour' || window === 'weekly') {
    const anchor = Date.parse(anchorAt)
    if (Number.isNaN(anchor)) throw new Error(`the ${window} anchor "${anchorAt}" is not an instant`)
    const length = window === '5hour' ? FIVE_HOURS_MS : WEEK_MS
    const elapsed = at.getTime() - anchor
    const index = elapsed <= 0 ? 0 : Math.floor(elapsed / length)
    return isoMinute(new Date(anchor + index * length))
  }
  const parts = calendarParts(at, timezone)
  return window === 'daily'
    ? `${parts.year}-${parts.month}-${parts.day}`
    : `${parts.year}-${parts.month}`
}

/**
 * The IANA zone of the machine this process runs on.
 *
 * The default an organization inherits when it has no timezone of its own
 * (decision 3, 2026-11-14): a single-host deployment closes its month where the
 * host's clock says the month is. A runtime that cannot name a zone — a
 * stripped ICU, a locked-down sandbox — falls back to UTC rather than guessing.
 * @param fallback - the zone when the runtime reports none.
 * @returns the IANA zone name.
 */
export function systemTimezone(fallback = 'UTC'): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone.length > 0 ? zone : fallback
  } catch {
    return fallback
  }
}

/**
 * The zone a billing window or a statement closes in.
 *
 * One resolution order: an explicit setting, then the gateway's fallback (which
 * itself defaults to the host's zone). The control plane copies the result into
 * the signed budget snapshot, so the data plane's window arithmetic and the
 * control plane's close cannot disagree about where a month begins (decision 3).
 * @param configured - the organization's setting, when it has one.
 * @param fallback - the gateway-level zone when there is no setting; defaults to the host's zone.
 * @returns the IANA zone name.
 */
export function resolveTimezone(configured?: string, fallback = systemTimezone()): string {
  return configured === undefined || configured.length === 0 ? fallback : configured
}

/**
 * Whether a string names a zone the runtime's ICU data accepts.
 *
 * One acceptance rule for every consumer of an IANA zone — the CLI config, the
 * control store, and the snapshot validator — so a zone accepted at config time
 * cannot be refused later, or the other way round. `Intl.DateTimeFormat`
 * throws `RangeError` for an unknown zone; any other error is a runtime fault
 * and must surface rather than be mistaken for a bad zone.
 * @param zone - the candidate zone name.
 * @returns true when the runtime accepts the zone.
 */
export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date(0))
    return true
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

/**
 * How long a window's counter should live.
 *
 * Longer than the window by a margin, so a counter cannot expire while a
 * request admitted at the very end of its window is still settling. The value is
 * an admission cache's TTL, not a retention rule — the ledger is the record.
 * @param window - the window.
 * @returns the TTL in seconds.
 */
export function windowTtlSeconds(window: BudgetWindow): number {
  switch (window) {
    case '5hour': return 6 * 60 * 60
    case 'daily': return 26 * 60 * 60
    case 'weekly': return 8 * 24 * 60 * 60
    case 'monthly': return 32 * 24 * 60 * 60
  }
}

/** The short window name used in a reservation key. */
export function windowSegment(window: BudgetWindow): '5h' | 'd' | 'w' | 'm' {
  return window === '5hour' ? '5h' : window === 'daily' ? 'd' : window === 'weekly' ? 'w' : 'm'
}

/** The segment vocabulary, derived from the one target-kind table. */
type TargetSegment = (typeof BUDGET_TARGET_KINDS_TABLE)[BudgetTargetKind]['segment']

/** The short target-kind name used in a reservation key. */
export function targetSegment(kind: BudgetTargetKind): TargetSegment {
  return BUDGET_TARGET_KINDS_TABLE[kind].segment
}

/** The dimension of a rate-limit counter. */
export type RateLimitDimension = 'rpm' | 'tpm'

/**
 * Build an RPM/TPM counter key for one UTC minute (D-BILL-7).
 *
 * `aifudogs:rate:<orgId>:<rpm|tpm>:<u|bt|k|p>:<id>:<YYYY-MM-DDTHH:MM>`
 * @param orgId - the organization.
 * @param dimension - requests or tokens.
 * @param targetKind - the target kind.
 * @param targetId - the unit, tag, key or principal id.
 * @param at - an instant in the minute.
 * @param prefix - the key namespace; defaults to `aifudogs`.
 * @returns the counter key.
 */
export function rateLimitKey(
  orgId: string,
  dimension: RateLimitDimension,
  targetKind: BudgetTargetKind,
  targetId: string,
  at: Date,
  prefix = 'aifudogs',
): string {
  const minute = at.toISOString().slice(0, 16)
  return `${prefix}:rate:${orgId}:${dimension}:${targetSegment(targetKind)}:${targetId}:${minute}`
}

/**
 * Build a reservation key.
 *
 * `aifudogs:budget:<orgId>:<5h|d|m>:<u|bt>:<id>:<windowStart>`
 * @param orgId - the organization.
 * @param window - the window.
 * @param targetKind - the target kind.
 * @param targetId - the unit or budget-tag id.
 * @param start - the window start.
 * @param prefix - the key namespace; defaults to `aifudogs`.
 * @returns the key.
 */
export function budgetKey(
  orgId: string,
  window: BudgetWindow,
  targetKind: BudgetTargetKind,
  targetId: string,
  start: string,
  prefix = 'aifudogs',
): string {
  return `${prefix}:budget:${orgId}:${windowSegment(window)}:${targetSegment(targetKind)}:${targetId}:${start}`
}
