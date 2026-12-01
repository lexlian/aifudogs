// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  mergeSnapshots,
  validateSnapshot,
} from '../src/snapshot.ts'
import type { BudgetException, BudgetLimit, BudgetSnapshot, RateLimit } from '../src/snapshot.ts'

/**
 * Snapshot validation (D32).
 *
 * A snapshot can be internally inconsistent — a warning above its hard limit,
 * a duplicate target, a negative amount. Every check below refuses the
 * **whole** snapshot, because a partially applied limit set would enforce some
 * budgets and silently ignore others.
 */

function limit(overrides: Partial<BudgetLimit> = {}): BudgetLimit {
  return {
    id: 'lim-1',
    orgId: 'acme',
    targetKind: 'unit',
    targetId: 'engineering',
    window: 'monthly',
    hardMicros: 10_000_000,
    anchorAt: '2026-11-11T10:00:00.000Z',
    createdAt: '2026-11-11T09:37:00.000Z',
    ...overrides,
  }
}

function rateLimit(overrides: Partial<RateLimit> = {}): RateLimit {
  return {
    id: 'rate-1',
    orgId: 'acme',
    targetKind: 'key',
    targetId: 'sk-gw-1',
    rpm: 60,
    createdAt: '2026-11-11T09:37:00.000Z',
    ...overrides,
  }
}

function exception(overrides: Partial<BudgetException> = {}): BudgetException {
  return {
    id: 'exc-1',
    orgId: 'acme',
    targetKind: 'unit',
    targetId: 'engineering',
    window: 'daily',
    extraMicros: 5_000_000,
    expiresAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-11-11T09:37:00.000Z',
    ...overrides,
  }
}

function snapshot(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    generation: 1,
    compiledAt: '2026-11-11T10:00:00.000Z',
    timezones: { acme: 'UTC' },
    limits: [limit()],
    exceptions: [],
    ...overrides,
  }
}

const invalid: Array<{ name: string; candidate: unknown; reason: RegExp }> = [
  { name: 'a non-object snapshot', candidate: null, reason: /not an object/ },
  { name: 'a negative generation', candidate: snapshot({ generation: -1 }), reason: /generation is not a non-negative integer/ },
  { name: 'a fractional generation', candidate: snapshot({ generation: 1.5 }), reason: /generation is not a non-negative integer/ },
  { name: 'an unparseable compiledAt', candidate: snapshot({ compiledAt: 'yesterday' }), reason: /compiledAt is not an ISO 8601 instant/ },
  { name: 'a non-object timezone map', candidate: snapshot({ timezones: null as unknown as Record<string, string> }), reason: /timezone map is not an object/ },
  { name: 'an empty organization id', candidate: snapshot({ timezones: { '': 'UTC' } }), reason: /names an empty organization/ },
  { name: 'an empty timezone', candidate: snapshot({ timezones: { acme: '' } }), reason: /timezone for "acme" is empty/ },
  { name: 'a non-array limit list', candidate: snapshot({ limits: 'nope' as unknown as BudgetLimit[] }), reason: /limits and exceptions must be arrays/ },
  { name: 'a non-array exception list', candidate: snapshot({ exceptions: 'nope' as unknown as BudgetException[] }), reason: /limits and exceptions must be arrays/ },
  { name: 'a non-array rate limit list', candidate: snapshot({ rateLimits: {} as unknown as RateLimit[] }), reason: /rateLimits must be an array/ },
  { name: 'a non-array tag list', candidate: snapshot({ tags: 'nope' as unknown as BudgetSnapshot['tags'] }), reason: /tags must be an array/ },
  { name: 'a tag with an empty id', candidate: snapshot({ tags: [{ orgId: 'acme', id: '', name: 'Batch' }] }), reason: /missing an organization, id, or name/ },
  {
    name: 'the same tag twice',
    candidate: snapshot({ tags: [{ orgId: 'acme', id: 'tag-1', name: 'Batch' }, { orgId: 'acme', id: 'tag-1', name: 'Batch' }] }),
    reason: /budget tag "tag-1" appears twice/,
  },
  { name: 'a limit with an empty id', candidate: snapshot({ limits: [limit({ id: '' })] }), reason: /missing an id, organization, or target/ },
  { name: 'an unknown target kind', candidate: snapshot({ limits: [limit({ targetKind: 'planet' as unknown as BudgetLimit['targetKind'] })] }), reason: /unknown target kind/ },
  { name: 'an unknown window', candidate: snapshot({ limits: [limit({ window: 'hourly' as unknown as BudgetLimit['window'] })] }), reason: /unknown window/ },
  { name: 'a negative warning', candidate: snapshot({ limits: [limit({ warnMicros: -1 })] }), reason: /warning on "lim-1" is not micros/ },
  { name: 'a fractional hard limit', candidate: snapshot({ limits: [limit({ hardMicros: 1.5 })] }), reason: /hard limit on "lim-1" is not micros/ },
  {
    name: 'the same limit id twice',
    candidate: snapshot({ limits: [limit(), limit({ targetId: 'platform' })] }),
    reason: /limit id "lim-1" appears twice/,
  },
  { name: 'an unparseable anchor', candidate: snapshot({ limits: [limit({ anchorAt: 'not-a-date' })] }), reason: /unparseable timestamp/ },
  { name: 'an unparseable limit createdAt', candidate: snapshot({ limits: [limit({ createdAt: 'not-a-date' })] }), reason: /unparseable timestamp/ },
  { name: 'a rate limit with an empty id', candidate: snapshot({ rateLimits: [rateLimit({ id: '' })] }), reason: /rate limit is missing an id/ },
  { name: 'an unknown rate target kind', candidate: snapshot({ rateLimits: [rateLimit({ targetKind: 'planet' as unknown as RateLimit['targetKind'] })] }), reason: /unknown target kind/ },
  { name: 'a zero RPM', candidate: snapshot({ rateLimits: [rateLimit({ rpm: 0 })] }), reason: /non-positive RPM\/TPM value/ },
  { name: 'a negative TPM', candidate: snapshot({ rateLimits: [rateLimit({ rpm: undefined, tpm: -5 })] }), reason: /non-positive RPM\/TPM value/ },
  { name: 'a rate limit with neither dimension', candidate: snapshot({ rateLimits: [rateLimit({ rpm: undefined })] }), reason: /neither RPM nor TPM/ },
  { name: 'an unparseable rate createdAt', candidate: snapshot({ rateLimits: [rateLimit({ createdAt: 'not-a-date' })] }), reason: /unparseable timestamp/ },
  {
    name: 'the same rate id twice',
    candidate: snapshot({ rateLimits: [rateLimit(), rateLimit({ targetId: 'sk-gw-2' })] }),
    reason: /rate limit id "rate-1" appears twice/,
  },
  {
    name: 'two rate limits on one target',
    candidate: snapshot({ rateLimits: [rateLimit(), rateLimit({ id: 'rate-2' })] }),
    reason: /target "sk-gw-1" has two rate limits/,
  },
  { name: 'an exception with an empty id', candidate: snapshot({ exceptions: [exception({ id: '' })] }), reason: /exception is missing an id/ },
  { name: 'an exception with an unknown window', candidate: snapshot({ exceptions: [exception({ window: 'hourly' as unknown as BudgetException['window'] })] }), reason: /unknown target or window/ },
  { name: 'an exception that adds nothing', candidate: snapshot({ exceptions: [exception({ extraMicros: 0 })] }), reason: /adds no headroom/ },
  { name: 'a negative exception', candidate: snapshot({ exceptions: [exception({ extraMicros: -1 })] }), reason: /adds no headroom/ },
  { name: 'an unparseable exception expiry', candidate: snapshot({ exceptions: [exception({ expiresAt: 'soon' })] }), reason: /unparseable timestamp/ },
  { name: 'an unparseable exception createdAt', candidate: snapshot({ exceptions: [exception({ createdAt: 'soon' })] }), reason: /unparseable timestamp/ },
]

describe('snapshot validation', () => {
  it.each(invalid)('refuses $name', ({ candidate, reason }) => {
    const result = validateSnapshot(candidate as BudgetSnapshot)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(reason)
  })

  it('accepts a snapshot that carries tags, rate limits, and an exception', () => {
    const result = validateSnapshot(snapshot({
      tags: [{ orgId: 'acme', id: 'tag-1', name: 'Batch' }],
      rateLimits: [rateLimit()],
      exceptions: [exception()],
    }))

    expect(result).toEqual({ ok: true, snapshot: expect.objectContaining({ generation: 1 }) })
  })

  it('refuses a warning at or above the hard limit', () => {
    const result = validateSnapshot(snapshot({
      limits: [limit({ warnMicros: 10_000_000 })],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/warns at or above/)
  })

  it('refuses two limits on the same target and window', () => {
    const result = validateSnapshot(snapshot({
      limits: [limit(), limit({ id: 'lim-2' })],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/two "monthly" limits/)
  })

  it('refuses an unknown timezone', () => {
    const result = validateSnapshot(snapshot({ timezones: { acme: 'Mars/Olympus' } }))
    expect(result.ok).toBe(false)
  })

  it('refuses a limit with no threshold', () => {
    const result = validateSnapshot(snapshot({
      limits: [limit({ hardMicros: undefined })],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/no threshold/)
  })
})

describe('merging per-organization snapshots', () => {
  it('sums generations and keeps the newest compiledAt', () => {
    const merged = mergeSnapshots([
      snapshot({ generation: 4, compiledAt: '2026-11-11T10:00:00.000Z', limits: [limit()] }),
      snapshot({
        generation: 6,
        compiledAt: '2026-11-12T10:00:00.000Z',
        limits: [limit({ id: 'lim-b', orgId: 'beta' })],
        timezones: { beta: 'Europe/Berlin' },
        tags: [{ orgId: 'beta', id: 'tag-b', name: 'Batch' }],
        rateLimits: [rateLimit({ id: 'rate-b', orgId: 'beta' })],
        exceptions: [exception({ id: 'exc-b', orgId: 'beta' })],
      }),
    ])

    expect(merged.generation).toBe(10)
    expect(merged.compiledAt).toBe('2026-11-12T10:00:00.000Z')
    expect(merged.timezones).toEqual({ acme: 'UTC', beta: 'Europe/Berlin' })
    expect(merged.tags).toEqual([{ orgId: 'beta', id: 'tag-b', name: 'Batch' }])
    expect(merged.rateLimits).toEqual([expect.objectContaining({ id: 'rate-b' })])
    expect(merged.exceptions).toEqual([expect.objectContaining({ id: 'exc-b' })])
  })

  it('defaults the optional collections on a snapshot that omits them', () => {
    const merged = mergeSnapshots([snapshot()])

    expect(merged.tags).toEqual([])
    expect(merged.rateLimits).toEqual([])
    expect(merged.exceptions).toEqual([])
    expect(merged.compiledAt).toBe('2026-11-11T10:00:00.000Z')
  })

  it('merges per-organization generations by summing them', () => {
    const merged = mergeSnapshots([
      snapshot({ generation: 5, limits: [limit()] }),
      snapshot({
        generation: 2,
        limits: [limit({ id: 'lim-b', orgId: 'beta', targetId: 'team' })],
        timezones: { beta: 'Europe/Berlin' },
      }),
    ])
    expect(merged.generation).toBe(7)
    expect(merged.limits).toHaveLength(2)
    expect(merged.timezones).toEqual({ acme: 'UTC', beta: 'Europe/Berlin' })
    expect(validateSnapshot(merged).ok).toBe(true)
    // A change in the lower-numbered tenant still moves the sum.
    const bumped = mergeSnapshots([
      snapshot({ generation: 5, limits: [limit()] }),
      snapshot({
        generation: 3,
        limits: [limit({ id: 'lim-b', orgId: 'beta', targetId: 'team' })],
        timezones: { beta: 'Europe/Berlin' },
      }),
    ])
    expect(bumped.generation).toBe(8)
  })
})
