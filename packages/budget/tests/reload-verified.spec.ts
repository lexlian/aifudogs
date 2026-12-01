// SPDX-License-Identifier: Apache-2.0
/**
 * §10.6 pre-verified budget installs.
 *
 * `installVerified()` is the seam the gateway config bundle calls after it has
 * authenticated the enclosing envelope. These tests pin the facts that make
 * it safe: the snapshot is accepted as-is, and everything else — validation,
 * monotonic ordering and the single immutable swap — is unchanged.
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

describe('BudgetReloader.installVerified()', () => {
  it('validates and swaps the snapshot', async () => {
    const triggers: ReloadTrigger[] = []
    const reloader = new BudgetReloader({ onError: (_e, trigger) => triggers.push(trigger) })

    const outcome = await reloader.installVerified(snapshot(7), 'event')

    expect(outcome).toMatchObject({ applied: true, reason: 'applied', generation: 7, source: 'control', stale: false })
    expect(reloader.current()).toEqual(snapshot(7))
    expect(triggers).toEqual([])
  })

  it('accepts an unsigned document as-is: the bundle envelope is the trust root', async () => {
    const reloader = new BudgetReloader({})
    const outcome = await reloader.installVerified(snapshot(2))
    expect(outcome.applied).toBe(true)
    expect(reloader.current()?.generation).toBe(2)
  })

  it('still validates internal consistency and keeps the last good snapshot', async () => {
    const errors: Error[] = []
    const reloader = new BudgetReloader({
      onError: error => errors.push(error),
    })
    await reloader.installVerified(snapshot(3))

    const invalid: BudgetSnapshot = {
      ...snapshot(9),
      limits: [{ ...limit, warnMicros: 20_000_000 }],
    }
    const outcome = await reloader.installVerified(invalid)
    expect(outcome).toMatchObject({ applied: false, reason: 'invalid', generation: 3, stale: true })
    expect(reloader.current()?.generation).toBe(3)
    expect(errors[0]?.message).toMatch(/warns at or above its hard limit/)
    expect(reloader.lastFailure()?.message).toMatch(/refused/)
  })

  it('reports stale:false when a refusal has no snapshot to be stale', async () => {
    const reloader = new BudgetReloader({})

    const outcome = await reloader.installVerified({
      ...snapshot(9),
      limits: [{ ...limit, warnMicros: 20_000_000 }],
    })

    // Nothing was ever installed: `stale` would describe a snapshot that does
    // not exist, so the refusal is `invalid` and `stale: false`.
    expect(outcome).toEqual({ applied: false, reason: 'invalid', stale: false })
    expect(reloader.current()).toBeUndefined()
    expect(reloader.generation()).toBeUndefined()
  })

  it('reports stale:false when a successful install becomes current', async () => {
    const reloader = new BudgetReloader({})
    const outcome = await reloader.installVerified(snapshot(1))

    expect(outcome).toEqual({ applied: true, reason: 'applied', generation: 1, source: 'control', stale: false })
    expect(reloader.current()).toEqual(snapshot(1))
  })

  it('refuses equal and older generations monotonically', async () => {
    const reloader = new BudgetReloader({})
    await expect(reloader.installVerified(snapshot(5))).resolves.toMatchObject({ applied: true })
    await expect(reloader.installVerified(snapshot(5))).resolves.toMatchObject({ applied: false, reason: 'up-to-date' })
    await expect(reloader.installVerified(snapshot(4))).resolves.toMatchObject({ applied: false, reason: 'up-to-date' })
    expect(reloader.current()?.generation).toBe(5)
  })
})

describe('BudgetReloader in bundle mode', () => {
  it('installs the already-authenticated document', async () => {
    const errors: Error[] = []
    const reloader = new BudgetReloader({ onError: error => errors.push(error) })

    await expect(reloader.installVerified(snapshot(3), 'event')).resolves.toMatchObject({
      applied: true,
      generation: 3,
      source: 'control',
    })
    expect(reloader.current()).toEqual(snapshot(3))
    expect(reloader.ageSeconds()).toBeDefined()
    expect(errors).toEqual([])
  })
})
