// SPDX-License-Identifier: Apache-2.0
/**
 * One month boundary.
 *
 * A period is a calendar month in the organization's timezone, not a UTC month.
 * Before this spec the boundary had four homes: `monthOf` (zone-aware),
 * `focus.periodStart/periodEnd` (UTC literals), an inlined copy of the read
 * window in the close route, and a console form that always sent `UTC`. A row
 * at `2026-10-01T03:00:00Z` was October in one place and September in another,
 * so two closed periods could each claim it.
 */

import { describe, expect, it } from 'vitest'
import {
  closePeriod,
  focusRow,
  inPeriod,
  monthReadWindow,
  monthWindow,
  periodEnd,
  periodStart,
} from '../src/index.ts'
import type { ChargebackStatement, LedgerRecord } from '../src/index.ts'

/** One row at an instant, attributed to a path. */
function rowAt(completedAt: string, costMicros = 1_000): LedgerRecord {
  return {
    requestId: `req-${completedAt}`,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 10 },
    estimated: false,
    completedAt,
    costMicros,
    attribution: { orgId: 'acme', path: 'acme', keyId: 'k1' },
  } as unknown as LedgerRecord
}

describe('the month boundary has one home', () => {
  it('derives the first instant from the zone, not from midnight UTC', () => {
    expect(monthWindow('2026-10', 'UTC').from.toISOString()).toBe('2026-10-01T00:00:00.000Z')
    expect(monthWindow('2026-10', 'Asia/Shanghai').from.toISOString()).toBe('2026-09-30T16:00:00.000Z')
    expect(monthWindow('2026-10', 'America/Los_Angeles').from.toISOString()).toBe('2026-10-01T07:00:00.000Z')
    expect(monthWindow('2026-10', 'Europe/Berlin').from.toISOString()).toBe('2026-09-30T22:00:00.000Z')
    // A half-hour zone, to prove the offset is read rather than assumed whole.
    expect(monthWindow('2026-07', 'Australia/Lord_Howe').from.toISOString()).toBe('2026-06-30T13:30:00.000Z')
  })

  it('ends where the next month begins, across a daylight-saving change', () => {
    // DST ends in Berlin on 2026-10-25: November begins at CET (+1), not CEST.
    expect(monthWindow('2026-10', 'Europe/Berlin').to.toISOString()).toBe('2026-10-31T23:00:00.000Z')
    // DST began in Los Angeles on 2026-03-08: April begins at PDT (-7).
    expect(monthWindow('2026-03', 'America/Los_Angeles').from.toISOString()).toBe('2026-03-01T08:00:00.000Z')
    expect(monthWindow('2026-03', 'America/Los_Angeles').to.toISOString()).toBe('2026-04-01T07:00:00.000Z')
    expect(monthWindow('2026-11', 'America/Los_Angeles').to.toISOString()).toBe('2026-12-01T08:00:00.000Z')
  })

  it('wraps the year', () => {
    expect(monthWindow('2026-12', 'UTC').to.toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(periodEnd('2026-12', 'UTC')).toBe('2027-01-01T00:00:00Z')
  })

  it('refuses a period that is not YYYY-MM', () => {
    expect(() => monthWindow('2026-13')).toThrow(/YYYY-MM/)
    expect(() => monthReadWindow('October')).toThrow(/YYYY-MM/)
  })

  it('reads a superset that contains the local month', () => {
    for (const timezone of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai', 'Pacific/Kiritimati']) {
      const { from, to } = monthWindow('2026-10', timezone)
      const read = monthReadWindow('2026-10')
      expect(read.from <= from.toISOString()).toBe(true)
      expect(read.to >= to.toISOString()).toBe(true)
    }
  })
})

describe('a statement files a row in the month its zone says', () => {
  it('places the boundary row in September under a negative offset and October under UTC', () => {
    const row = rowAt('2026-10-01T03:00:00.000Z')
    expect(closePeriod([row], { period: '2026-10', timezone: 'UTC' }).totals.requests).toBe(1)
    expect(closePeriod([row], { period: '2026-10', timezone: 'America/Los_Angeles' }).totals.requests).toBe(0)
    expect(closePeriod([row], { period: '2026-09', timezone: 'America/Los_Angeles' }).totals.requests).toBe(1)
    expect(inPeriod(row.completedAt, '2026-10', 'America/Los_Angeles')).toBe(false)
  })
})

describe('FOCUS declares the charge period the statement closed', () => {
  const statement = (timezone: string): ChargebackStatement => ({
    period: '2026-10',
    timezone,
    policy: 'direct',
    policyVersion: '1',
    closedAt: '2026-11-01T00:00:00.000Z',
    currency: 'USD',
    lines: [{
      path: 'acme',
      costMicros: 1_000,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      requests: 1,
      unpricedRequests: 0,
    }],
    totals: {
      costMicros: 1_000,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      requests: 1,
      unpricedRequests: 0,
    },
  })

  it('keeps the previous bytes for a UTC statement', () => {
    expect(periodStart('2026-10')).toBe('2026-10-01T00:00:00Z')
    expect(periodStart('2026-10', 'UTC')).toBe('2026-10-01T00:00:00Z')
    expect(periodEnd('2026-10', 'UTC')).toBe('2026-11-01T00:00:00Z')
    const focus = focusRow(statement('UTC'), statement('UTC').lines[0]!)
    expect(focus.ChargePeriodStart).toBe('2026-10-01T00:00:00Z')
    expect(focus.ChargePeriodEnd).toBe('2026-11-01T00:00:00Z')
  })

  it('declares the zone-derived instants for a non-UTC statement', () => {
    const la = statement('America/Los_Angeles')
    const focus = focusRow(la, la.lines[0]!)
    expect(focus.ChargePeriodStart).toBe('2026-10-01T07:00:00Z')
    expect(focus.ChargePeriodEnd).toBe('2026-11-01T07:00:00Z')
  })
})
