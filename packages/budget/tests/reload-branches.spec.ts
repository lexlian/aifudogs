// SPDX-License-Identifier: Apache-2.0
/**
 * Edge branches of `installVerified()` lost with the dead transport deletion
 * (f43ea6c8). The old event-driven reload specs covered them; this file restores
 * the observable facts against the pre-verified seam that replaced them:
 * no age before the first install, a refused preflight, a refused first
 * snapshot with no generation or staleness to report, and the trailing install
 * a mid-flight request queues instead of being dropped.
 */
import { describe, expect, it } from 'vitest'
import { BudgetReloader } from '../src/reload.ts'
import type { ReloadTrigger } from '../src/reload.ts'
import type { BudgetLimit, BudgetSnapshot } from '../src/snapshot.ts'

const limit: BudgetLimit = {
  id: 'lim-v',
  orgId: 'acme',
  targetKind: 'unit',
  targetId: 'engineering',
  window: 'monthly',
  warnMicros: 1_000_000,
  hardMicros: 10_000_000,
  anchorAt: '2026-11-11T10:00:00.000Z',
  createdAt: '2026-11-11T09:37:00.000Z',
}

function snapshot(generation: number): BudgetSnapshot {
  return {
    generation,
    compiledAt: '2026-11-23T10:00:00.000Z',
    timezones: { acme: 'UTC' },
    limits: [limit],
    exceptions: [],
  }
}

/** Internally inconsistent: the warning reaches the hard limit. */
function invalid(generation: number): BudgetSnapshot {
  return { ...snapshot(generation), limits: [{ ...limit, warnMicros: 20_000_000 }] }
}

describe('BudgetReloader installVerified() edges', () => {
  it('has no age or generation before the first install, then counts from the injected clock', async () => {
    let now = new Date('2026-11-30T12:00:00.000Z')
    const reloader = new BudgetReloader({ now: () => now })

    expect(reloader.ageSeconds()).toBeUndefined()
    expect(reloader.generation()).toBeUndefined()
    expect(reloader.current()).toBeUndefined()

    await expect(reloader.installVerified(snapshot(4))).resolves.toMatchObject({ applied: true, generation: 4 })
    expect(reloader.generation()).toBe(4)
    expect(reloader.ageSeconds()).toBe(0)

    now = new Date('2026-11-30T12:00:09.000Z')
    expect(reloader.ageSeconds()).toBe(9)
  })

  it('preflights shape and internal consistency without swapping the snapshot', async () => {
    const reloader = new BudgetReloader({})

    expect(reloader.preflightVerified(snapshot(2))).toEqual({ ok: true })
    expect(reloader.preflightVerified(invalid(2))).toEqual({
      ok: false,
      reason: 'the limit "lim-v" warns at or above its hard limit',
    })
    expect(reloader.current()).toBeUndefined()
    expect(reloader.generation()).toBeUndefined()
  })

  it('refuses an invalid first snapshot without naming a generation, source or staleness', async () => {
    const errors: Array<{ error: Error; trigger: ReloadTrigger }> = []
    const reloader = new BudgetReloader({
      onError: (error, trigger) => errors.push({ error, trigger }),
    })

    const outcome = await reloader.installVerified(invalid(9), 'sighup')

    // Nothing was ever installed, so nothing can be stale:
    // the refusal is carried by `reason: 'invalid'` alone.
    expect(outcome).toEqual({ applied: false, reason: 'invalid', stale: false })
    expect(reloader.current()).toBeUndefined()
    expect(reloader.generation()).toBeUndefined()
    expect(reloader.ageSeconds()).toBeUndefined()
    expect(reloader.lastFailure()?.message).toBe(
      'the budget snapshot was refused: the limit "lim-v" warns at or above its hard limit',
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]?.trigger).toBe('sighup')
    expect(errors[0]?.error).toBe(reloader.lastFailure())
  })

  it('labels a refused install with no trigger as manual', async () => {
    const triggers: ReloadTrigger[] = []
    const reloader = new BudgetReloader({ onError: (_error, trigger) => triggers.push(trigger) })

    await expect(reloader.installVerified(invalid(1))).resolves.toMatchObject({ reason: 'invalid' })
    expect(triggers).toEqual(['manual'])
  })

  it('installs a newer generation that arrives while an install is in flight', async () => {
    const reloader = new BudgetReloader({})

    const first = reloader.installVerified(snapshot(11), 'event')
    // The second caller arrives before the first install settles.
    const joined = reloader.installVerified(snapshot(12), 'resync')

    const outcomes = await Promise.all([first, joined])
    // The in-flight install is not duplicated, and the newer generation is not
    // dropped: it runs once, on the trailing edge.
    expect(outcomes[0]).toEqual({ applied: true, reason: 'applied', generation: 11, source: 'control', stale: false })
    expect(outcomes[1]).toEqual({ applied: true, reason: 'applied', generation: 12, source: 'control', stale: false })
    expect(reloader.current()).toEqual(snapshot(12))
    expect(reloader.generation()).toBe(12)
  })

  it('coalesces a burst into one trailing install of the newest generation', async () => {
    const reloader = new BudgetReloader({})

    const first = reloader.installVerified(snapshot(11), 'event')
    const queued12 = reloader.installVerified(snapshot(12), 'resync')
    const queued13 = reloader.installVerified(snapshot(13), 'resync')

    const [head, older, newest] = await Promise.all([first, queued12, queued13])
    expect(head).toMatchObject({ applied: true, generation: 11 })
    // Only the newest queued request survives; both coalesced callers observe
    // the one trailing install's outcome.
    expect(newest).toMatchObject({ applied: true, reason: 'applied', generation: 13 })
    expect(older).toBe(newest)
    expect(reloader.current()).toEqual(snapshot(13))
    expect(reloader.generation()).toBe(13)
  })

  it('refuses an invalid trailing generation and reports the kept snapshot as stale', async () => {
    const reloader = new BudgetReloader({})

    const first = reloader.installVerified(snapshot(11), 'event')
    const queued = reloader.installVerified(invalid(12), 'resync')

    await expect(first).resolves.toMatchObject({ applied: true, generation: 11 })
    await expect(queued).resolves.toEqual({
      applied: false,
      reason: 'invalid',
      generation: 11,
      source: 'control',
      stale: true,
    })
    expect(reloader.current()).toEqual(snapshot(11))
  })

  it('keeps the last good snapshot on a refusal and clears the failure on a later success', async () => {
    const errors: Error[] = []
    const reloader = new BudgetReloader({ onError: error => errors.push(error) })

    await expect(reloader.installVerified(snapshot(6))).resolves.toMatchObject({ applied: true })
    await expect(reloader.installVerified(invalid(9), 'event')).resolves.toEqual({
      applied: false,
      reason: 'invalid',
      generation: 6,
      source: 'control',
      stale: true,
    })
    expect(reloader.current()).toEqual(snapshot(6))
    expect(reloader.generation()).toBe(6)
    expect(errors).toHaveLength(1)

    await expect(reloader.installVerified(snapshot(7), 'resync')).resolves.toMatchObject({
      applied: true,
      generation: 7,
    })
    expect(reloader.current()).toEqual(snapshot(7))
    expect(reloader.lastFailure()).toBeUndefined()
    expect(errors).toHaveLength(1)
  })
})
