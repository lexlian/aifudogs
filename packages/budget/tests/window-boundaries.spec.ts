// SPDX-License-Identifier: Apache-2.0
/**
 * BUD-02 — the budget window boundaries.
 *
 * A counter is keyed on the window **start**, so every node must compute the
 * same key for the same request. The interesting cases are the boundaries: the
 * 5-hour anchor rounding, the calendar day in the organization's timezone, the
 * month across a year boundary, and the weekly tumble. These are the cases a
 * "now minus 24 hours" implementation gets wrong.
 *
 * NOTE: this package is midway through a refactor; its shape may still move.
 * The suite is executed in the last batch for that reason.
 */

import { describe, expect, it } from 'vitest'
import {
  FIVE_HOURS_MS,
  WEEK_MS,
  anchorAtFor,
  budgetKey,
  rateLimitKey,
  resolveTimezone,
  systemTimezone,
  windowSegment,
  windowStart,
  windowTtlSeconds,
} from '../src/window.ts'
import type { BudgetWindow } from '../src/snapshot.ts'

const HOUR = 3_600_000

describe('the budget window boundaries', () => {
  it('rounds an anchor up to the next whole hour', () => {
    expect(anchorAtFor(new Date('2026-03-01T09:37:12.000Z'))).toBe('2026-03-01T10:00:00.000Z')
    expect(anchorAtFor(new Date('2026-03-01T09:00:00.001Z'))).toBe('2026-03-01T10:00:00.000Z')
  })

  it('keeps an exact-hour anchor unchanged', () => {
    expect(anchorAtFor(new Date('2026-03-01T10:00:00.000Z'))).toBe('2026-03-01T10:00:00.000Z')
  })

  it('tumbles the 5-hour window from the anchor, not from midnight', () => {
    const anchor = '2026-03-01T10:00:00.000Z'
    const at = (iso: string): string => windowStart('5hour', new Date(iso), anchor)

    expect(at('2026-03-01T10:00:00.000Z')).toBe('2026-03-01T10:00')
    expect(at('2026-03-01T14:59:59.999Z')).toBe('2026-03-01T10:00')
    expect(at('2026-03-01T15:00:00.000Z')).toBe('2026-03-01T15:00')
    expect(at('2026-03-01T20:00:00.000Z')).toBe('2026-03-01T20:00')
  })

  it('tumbles the weekly window from the same anchor rule', () => {
    const anchor = '2026-01-01T00:00:00.000Z'
    expect(windowStart('weekly', new Date('2026-01-08T00:00:00.000Z'), anchor)).toBe('2026-01-08T00:00')
    expect(windowStart('weekly', new Date('2026-01-08T00:00:00.001Z'), anchor)).toBe('2026-01-08T00:00')
  })

  it('resolves the daily boundary in the organization timezone', () => {
    const at = new Date('2026-01-01T20:00:00.000Z')
    // 20:00 UTC is 04:00 on 2 January in Shanghai.
    expect(windowStart('daily', at, 'ignored', 'Asia/Shanghai')).toBe('2026-01-02')
    expect(windowStart('daily', at, 'ignored', 'UTC')).toBe('2026-01-01')
  })

  it('resolves the monthly boundary in the organization timezone', () => {
    const at = new Date('2026-02-01T00:30:00.000Z')
    // 00:30 UTC on 1 February is 08:30 on 1 February in Shanghai; UTC is the
    // same month, so use an instant where the month actually differs.
    expect(windowStart('monthly', at, 'ignored', 'Asia/Shanghai')).toBe('2026-02')

    const crossing = new Date('2026-01-31T20:00:00.000Z')
    expect(windowStart('monthly', crossing, 'ignored', 'Asia/Shanghai')).toBe('2026-02')
    expect(windowStart('monthly', crossing, 'ignored', 'UTC')).toBe('2026-01')
  })

  it('rejects an unparseable anchor for the anchored windows', () => {
    expect(() => windowStart('5hour', new Date(), 'not-a-date')).toThrow()
    expect(() => windowStart('weekly', new Date(), 'not-a-date')).toThrow()
  })

  it('gives every window a TTL longer than the window itself', () => {
    const lengths: Record<BudgetWindow, number> = {
      '5hour': FIVE_HOURS_MS,
      daily: 24 * HOUR,
      weekly: WEEK_MS,
      monthly: 28 * 24 * HOUR,
    }
    for (const window of ['5hour', 'daily', 'weekly', 'monthly'] as const) {
      expect(windowTtlSeconds(window) * 1_000, window).toBeGreaterThan(lengths[window])
    }
  })

  it('computes one reservation key per window for every node', () => {
    const args = ['acme', 'daily', 'unit', 'dept-eng', '2026-03-01'] as const
    expect(budgetKey(...args)).toBe(budgetKey(...args))
    expect(budgetKey(...args)).toBe('aifudogs:budget:acme:d:u:dept-eng:2026-03-01')
    expect(budgetKey(...args)).not.toBe(budgetKey('other', 'daily', 'unit', 'dept-eng', '2026-03-01'))
    expect(budgetKey(...args)).not.toBe(budgetKey('acme', 'weekly', 'unit', 'dept-eng', '2026-03-01'))
    expect(windowSegment('5hour')).toBe('5h')

    // Every documented window/target segment pair, merged from the retired
    // `window.spec.ts` so the switch arms stay covered.
    expect(budgetKey('acme', '5hour', 'unit', 'platform', '2026-11-11T05:00'))
      .toBe('aifudogs:budget:acme:5h:u:platform:2026-11-11T05:00')
    expect(budgetKey('acme', 'daily', 'budget_tag', 'batch', '2026-11-11'))
      .toBe('aifudogs:budget:acme:d:bt:batch:2026-11-11')
    expect(budgetKey('acme', 'weekly', 'key', 'key-1', '2026-11-11T10:00'))
      .toBe('aifudogs:budget:acme:w:k:key-1:2026-11-11T10:00')
    expect(windowSegment('weekly')).toBe('w')
  })

  it('keys an RPM/TPM counter to the UTC minute', () => {
    const first = rateLimitKey('acme', 'rpm', 'key', 'k-1', new Date('2026-03-01T10:00:01.000Z'))
    const sameMinute = rateLimitKey('acme', 'rpm', 'key', 'k-1', new Date('2026-03-01T10:00:59.999Z'))
    const nextMinute = rateLimitKey('acme', 'rpm', 'key', 'k-1', new Date('2026-03-01T10:01:00.000Z'))
    expect(first).toBe(sameMinute)
    expect(first).not.toBe(nextMinute)
    expect(first).toBe('aifudogs:rate:acme:rpm:k:k-1:2026-03-01T10:00')
    expect(rateLimitKey('acme', 'rpm', 'principal', 'service-1', new Date('2026-11-11T12:34:56Z')))
      .toBe('aifudogs:rate:acme:rpm:p:service-1:2026-11-11T12:34')
  })

  it('uses the gateway fallback only when there is no configured zone', () => {
    expect(resolveTimezone(undefined, 'Asia/Shanghai')).toBe('Asia/Shanghai')
    expect(resolveTimezone('', 'Asia/Shanghai')).toBe('Asia/Shanghai')
    expect(resolveTimezone('Europe/Berlin', 'Asia/Shanghai')).toBe('Europe/Berlin')
    expect(resolveTimezone()).toBe(systemTimezone())
  })
})
