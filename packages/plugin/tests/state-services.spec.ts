// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createMemoryStateService, createNoopStateService } from '@aifudogs/gateway-plugin'
import type { BudgetReservation } from '@aifudogs/gateway-plugin'

/**
 * The two state services that are not Redis (A4).
 *
 * The contract suite already proves the shared behaviour; this suite proves
 * what is specific to each implementation: the in-memory store's accounting of
 * `used`, and the no-op store's refusal of a limit it cannot enforce. A no-op
 * store that silently accepted an over-limit reservation would be the "silently
 * unenforced" failure AP8 forbids.
 */

describe('the in-memory state service', () => {
  it('reports the used total a reservation charged', async () => {
    const state = createMemoryStateService()
    expect(state.used('team-a')).toBe(0)

    await state.reserve('team-a', 40)
    expect(state.used('team-a')).toBe(40)
  })

  it('charges each target its own amount in one reservation', async () => {
    const state = createMemoryStateService()
    const reservation = await state.reserveMany(
      [{ key: 'spend', amount: 7 }, { key: 'rpm' }],
      3,
    )

    expect(reservation.targets).toEqual([{ key: 'spend', amount: 7 }, { key: 'rpm', amount: 3 }])
    expect(state.used('spend')).toBe(7)
    expect(state.used('rpm')).toBe(3)
  })

  it('settles a reservation to the consumed amount and frees the rest', async () => {
    const state = createMemoryStateService()
    const reservation = await state.reserve('team-a', 100)

    await state.settle(reservation, 25)

    expect(reservation.settled).toBe(true)
    expect(reservation.amount).toBe(25)
    expect(state.used('team-a')).toBe(25)
  })

  it('leaves a counter untouched when its delta is zero', async () => {
    const state = createMemoryStateService()
    const reservation = await state.reserve('team-a', 10)

    await state.settleByKey(reservation, { 'team-a': 0, 'team-b': 5 })

    expect(state.used('team-a')).toBe(10)
    expect(state.used('team-b')).toBe(5)
  })

  it('does not adjust counters for an untracked reservation', async () => {
    const state = createMemoryStateService()
    const untracked: BudgetReservation = {
      id: 'res-foreign',
      scope: 'team-a',
      amount: 10,
      settled: false,
      targets: [{ key: 'team-a', amount: 10 }],
    }

    await state.settleByKey(untracked, { 'team-a': -10 })

    expect(untracked.settled).toBe(true)
    expect(state.used('team-a')).toBe(0)
  })

  it('never lets a release drive a counter below zero', async () => {
    const state = createMemoryStateService()
    const reservation = await state.reserve('team-a', 10)
    // A concurrent settle already consumed the reservation's headroom.
    await state.settleByKey(reservation, { 'team-a': -10 })

    await state.release(reservation)

    expect(state.used('team-a')).toBe(0)
  })

  it('reserves a single scope in the single-scope shape', async () => {
    const state = createMemoryStateService()
    const reservation = await state.reserve('team-a', 10, { ttlSeconds: 60 })

    expect(reservation.scope).toBe('team-a')
    expect(reservation).not.toHaveProperty('scopes')
    expect(reservation).not.toHaveProperty('used')
  })

  it('accepts an empty target set without tracking anything', async () => {
    const state = createMemoryStateService()
    const reservation = await state.reserveMany([], 5)

    expect(reservation.scope).toBe('')
    expect(reservation.tracked).toBe(false)
    expect(reservation.used).toEqual({})
  })

})

describe('the no-op state service', () => {
  it('discards counters instead of pretending to count them', async () => {
    const state = createNoopStateService()
    await state.increment('requests')
    await state.increment('requests', 5)

    expect(state.get('requests')).toBe(0)
    expect(state.used('team-a')).toBe(0)
  })

  it('discards a settlement without failing the request', async () => {
    const state = createNoopStateService()
    await expect(state.settle({ id: 'noop', scope: 'a', amount: 1, settled: false }, 1)).resolves.toBeUndefined()
    await expect(state.settleByKey({ id: 'noop', scope: 'a', amount: 1, settled: false }, {})).resolves.toBeUndefined()
    await expect(state.release({ id: 'noop', scope: 'a', amount: 1, settled: false })).resolves.toBeUndefined()
  })

  it('refuses a single reservation over its limit', async () => {
    const state = createNoopStateService()
    await expect(state.reserve('team-a', 5, { limit: 3 })).rejects.toMatchObject({
      code: 'budget_exceeded',
      details: { scope: 'team-a', limit: 3, used: 0, requested: 5 },
    })
  })

  it('accepts a single reservation at exactly its limit', async () => {
    const state = createNoopStateService()
    await expect(state.reserve('team-a', 3, { limit: 3 })).resolves.toMatchObject({
      id: 'noop',
      scope: 'team-a',
      amount: 3,
      settled: false,
    })
  })

  it('refuses a multi-target reservation that crosses one target limit', async () => {
    const state = createNoopStateService()
    await expect(state.reserveMany([{ key: 'spend', amount: 4, limit: 3 }], 1)).rejects.toMatchObject({
      code: 'budget_exceeded',
      details: { scope: 'spend', limit: 3, used: 0, requested: 4 },
    })
  })

  it('carries every target into an accepted multi-target reservation', async () => {
    const state = createNoopStateService()
    const reservation = await state.reserveMany(
      [{ key: 'spend', limit: 10 }, { key: 'rpm', amount: 2 }],
      5,
    )

    expect(reservation.targets).toEqual([{ key: 'spend', amount: 5 }, { key: 'rpm', amount: 2 }])
    expect(reservation.scope).toBe('spend')
  })

  it('accepts an empty target set with an empty scope', async () => {
    const state = createNoopStateService()
    const reservation = await state.reserveMany([], 5)

    expect(reservation.scope).toBe('')
    expect(reservation.targets).toEqual([])
  })
})
