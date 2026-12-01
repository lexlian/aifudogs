// SPDX-License-Identifier: Apache-2.0
/**
 * One IANA-zone validity policy.
 *
 * `isValidTimeZone` is the single acceptance rule shared by the CLI config, the
 * control store, and the snapshot validator. This spec pins the accept/reject
 * set and proves the snapshot validator agrees with the helper over the corpus:
 * a zone accepted at one site must not be refused at another.
 */

import { describe, expect, it, vi } from 'vitest'
import { isValidTimeZone } from '../src/window.ts'
import { validateSnapshot } from '../src/snapshot.ts'
import type { BudgetSnapshot } from '../src/snapshot.ts'

/** The equivalence corpus: zones accepted today and zones refused today. */
const VALID_ZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'Asia/Shanghai',
  'Australia/Lord_Howe',
]

const INVALID_ZONES: readonly string[] = [
  '',
  'Not/AZone',
  'GMT+99',
  'undefined',
]

function snapshotWithZone(timezone: string): BudgetSnapshot {
  return {
    generation: 1,
    compiledAt: '2026-11-11T10:00:00.000Z',
    timezones: { acme: timezone },
    limits: [],
    exceptions: [],
  }
}

describe('isValidTimeZone — the shared IANA-zone acceptance rule', () => {
  it.each(VALID_ZONES)('accepts %s', (zone) => {
    expect(isValidTimeZone(zone)).toBe(true)
  })

  it.each(INVALID_ZONES)('refuses %s', (zone) => {
    expect(isValidTimeZone(zone)).toBe(false)
  })

  it('rethrows a non-RangeError instead of treating it as a bad zone', () => {
    const boom = new Error('ICU exploded')
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      throw boom
    } as never)
    try {
      expect(() => isValidTimeZone('UTC')).toThrow(boom)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('the snapshot validator agrees with isValidTimeZone', () => {
  it.each([...VALID_ZONES, ...INVALID_ZONES])('agrees on %s', (zone) => {
    const expected = isValidTimeZone(zone)
    const result = validateSnapshot(snapshotWithZone(zone))
    expect(result.ok).toBe(expected)
    if (expected) {
      expect(result).toMatchObject({ ok: true })
    } else if (zone !== '') {
      // The empty zone is refused by the earlier emptiness check; every other
      // invalid zone reaches the shared check and keeps the site's own message.
      expect(result).toMatchObject({ ok: false, reason: `the timezone "${zone}" is not an IANA zone` })
    }
  })
})
