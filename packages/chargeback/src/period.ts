// SPDX-License-Identifier: Apache-2.0
/**
 * Period boundaries for chargeback.
 *
 * A period is a calendar month in the organization's timezone, not a UTC
 * month. The ledger row's `completedAt` is an instant; the period is derived
 * from it with the same IANA zone the budget snapshot carries, so two nodes
 * close the same month on the same boundary.
 */

/**
 * Refuse a period that is not a real month.
 * @param period - the candidate (`YYYY-MM`).
 * @throws {Error} when it is malformed or names a month outside 01–12.
 */
function assertPeriod(period: string): void {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new Error(`"${period}" is not a YYYY-MM period`)
  const month = Number(period.slice(5, 7))
  if (month < 1 || month > 12) throw new Error(`"${period}" is not a YYYY-MM period`)
}

/** The calendar month of an instant in a timezone (`YYYY-MM`). */
export function monthOf(instant: Date | string, timezone = 'UTC'): string {
  const at = typeof instant === 'string' ? new Date(instant) : instant
  if (Number.isNaN(at.getTime())) throw new Error(`"${String(instant)}" is not an instant`)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at)
  const value = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  return `${value('year')}-${value('month')}`
}

/**
 * Whether an instant falls in a calendar month.
 * @param instant - the instant.
 * @param period - the month (`YYYY-MM`).
 * @param timezone - the organization's IANA zone.
 * @returns whether it does.
 */
export function inPeriod(instant: Date | string, period: string, timezone = 'UTC'): boolean {
  assertPeriod(period)
  return monthOf(instant, timezone) === period
}

/** The wall-clock fields of an instant in a zone, as if they were UTC. */
function wallClockMs(instant: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant)
  const value = (type: string): number => Number(parts.find(part => part.type === type)?.value ?? '0')
  // `hourCycle: h23` labels midnight `24` in some ICU versions.
  const hour = value('hour') % 24
  return Date.UTC(value('year'), value('month') - 1, value('day'), hour, value('minute'), value('second'))
}

/** The zone's offset from UTC at an instant, in milliseconds. */
function zoneOffsetMs(instant: Date, timezone: string): number {
  return wallClockMs(instant, timezone) - instant.getTime()
}

/**
 * The first instant of a calendar month in a zone.
 *
 * The month is a **local** month: `2026-10` in `America/Los_Angeles` begins at
 * `2026-10-01T07:00:00Z`, not at midnight UTC. The offset is read at the
 * boundary and re-read once after the correction, so a month whose first day is
 * a transition converges (a second transition inside the same hour does not
 * exist in the tz database).
 */
function monthStartInstant(period: string, timezone: string): Date {
  const [year, month] = period.split('-').map(Number) as [number, number]
  const midnightUtc = Date.UTC(year, month - 1, 1)
  let instant = midnightUtc - zoneOffsetMs(new Date(midnightUtc), timezone)
  instant = midnightUtc - zoneOffsetMs(new Date(instant), timezone)
  return new Date(instant)
}

/** The next month's `YYYY-MM`. */
function nextPeriod(period: string): string {
  const [year, month] = period.split('-').map(Number) as [number, number]
  return month === 12
    ? `${String(year + 1).padStart(4, '0')}-01`
    : `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`
}

/**
 * The instants a calendar month spans, in the zone the statement closes in.
 *
 * One home for the boundary: the period close, the FOCUS export and the invoice
 * reconciliation all read it, so a statement and the export generated from it
 * cannot describe different months.
 * @param period - the month (`YYYY-MM`).
 * @param timezone - the organization's IANA zone.
 * @returns the inclusive start and the exclusive end.
 */
export function monthWindow(period: string, timezone = 'UTC'): { readonly from: Date; readonly to: Date } {
  assertPeriod(period)
  return {
    from: monthStartInstant(period, timezone),
    to: monthStartInstant(nextPeriod(period), timezone),
  }
}

/**
 * The UTC window a calendar month can touch, for a database read.
 *
 * The local month can begin up to a day either side of the UTC month; the
 * margin makes the read a superset, and the caller filters exactly by the
 * organization timezone. Reading `monthWindow()` directly in SQL would be
 * wrong for a stored instant, because the rows are filtered by zone anyway.
 * @param period - the month (`YYYY-MM`).
 * @returns the inclusive lower and exclusive upper bounds, as ISO instants.
 */
export function monthReadWindow(period: string): { readonly from: string; readonly to: string } {
  assertPeriod(period)
  const [year, month] = period.split('-').map(Number) as [number, number]
  const margin = 2 * 24 * 60 * 60 * 1_000
  return {
    from: new Date(Date.UTC(year, month - 1, 1) - margin).toISOString(),
    to: new Date(Date.UTC(year, month, 1) + margin).toISOString(),
  }
}
