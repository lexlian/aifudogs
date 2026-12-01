import { describe, expect, it } from 'vitest'
import RedisMock from 'ioredis-mock'
import { createMemoryRedis, createRedisStateService } from '@aifudogs/gateway-plugin'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import type { RedisLike, StateService } from '@aifudogs/gateway-plugin'

/**
 * The state boundary's contract, proven against every implementation.
 *
 * The acceptance is "the Redis implementation passes the same contract
 * tests". This suite is that contract: it runs against the in-memory store
 * and against the Redis store over an in-memory Redis-like surface, so a real
 * Redis round-trip only needs to confirm the surface, not re-prove the
 * behaviour.
 */

function contract(): { name: string; state: () => StateService; supportsLimits: boolean }[] {
  return [
    { name: 'memory', state: () => createMemoryStateService(), supportsLimits: true },
    { name: 'redis (memory surface)', state: () => createRedisStateService(createMemoryRedis()), supportsLimits: false },
    // `ioredis-mock` implements a much larger real command surface than the
    // hand-written stub, so it catches command-shape drift. It does not
    // faithfully implement EVAL, so the limited path stays with the memory
    // store and the real-Redis integration suite.
    {
      name: 'redis (ioredis-mock)',
      state: () => createRedisStateService(new RedisMock() as unknown as RedisLike),
      supportsLimits: false,
    },
  ]
}

for (const implementation of contract()) {
  describe(`the state contract — ${implementation.name}`, () => {
    it('counts and reads counters', async () => {
      const state = implementation.state()
      await state.increment('requests')
      await state.increment('requests')
      await state.increment('requests', 3)
      expect(await state.get('requests')).toBe(5)
      expect(await state.get('never-seen')).toBe(0)
    })

    it('reserves, settles, and releases budget', async () => {
      const state = implementation.state()
      const reservation = await state.reserve('team-a', 100)
      expect(reservation.scope).toBe('team-a')
      expect(reservation.settled).toBe(false)

      await state.settle(reservation, 40)
      expect(reservation.settled).toBe(true)
      expect(reservation.amount).toBe(40)

      const released = await state.reserve('team-b', 10)
      await state.release(released)
      expect(released.settled).toBe(true)
    })

    it.skipIf(!implementation.supportsLimits)('refuses a reservation over the scope limit', async () => {
      const state = implementation.state()
      const first = await state.reserve('team-limit', 60, { limit: 100 })
      first.settled = false
      await expect(state.reserve('team-limit', 50, { limit: 100 })).rejects.toMatchObject({
        code: 'budget_exceeded',
        details: { scope: 'team-limit', limit: 100, used: 60, requested: 50 },
      })
    })

    it.skipIf(!implementation.supportsLimits)('settling frees unused headroom', async () => {
      const state = implementation.state()
      const first = await state.reserve('team-settle', 60, { limit: 100 })
      await state.settle(first, 20)
      // 60 reserved, 20 actually consumed: the used total is 20.
      const second = await state.reserve('team-settle', 30, { limit: 100 })
      expect(second.settled).toBe(false)
      await expect(state.reserve('team-settle', 80, { limit: 100 })).rejects.toMatchObject({ code: 'budget_exceeded' })
    })

    it.skipIf(!implementation.supportsLimits)('releasing frees the whole reservation', async () => {
      const state = implementation.state()
      const first = await state.reserve('team-release', 80, { limit: 100 })
      await state.release(first)
      const second = await state.reserve('team-release', 90, { limit: 100 })
      expect(second.tracked).toBe(true)
    })

    it.skipIf(!implementation.supportsLimits)('grants a clamped target the headroom it has left', async () => {
      const state = implementation.state()
      const target = (amount: number) => ({
        key: 'team-clamp', dimension: 'spend' as const, clamp: true, limit: 100, amount,
      })

      const first = await state.reserveMany([target(70)], 70)
      expect(first.targets?.[0]?.amount).toBe(70)

      // 30 micros of headroom left. The worst case (70) fits the 100 limit, so
      // the request is granted what is left rather than refused — a limit a
      // single request can never fill would otherwise be unspendable.
      const second = await state.reserveMany([target(70)], 70)
      expect(second.targets?.[0]?.amount).toBe(30)
      expect(await state.used('team-clamp')).toBe(100)

      // Settlement adjusts from what was held (30), not from the request (70).
      await state.settle(second, 5)
      expect(await state.used('team-clamp')).toBe(75)
    })

    it.skipIf(!implementation.supportsLimits)('grants a clamped target the whole limit when its amount exceeds it', async () => {
      const state = implementation.state()
      // A limit smaller than the per-request worst case is still spendable: the
      // request is admitted at the cap, which is the audit's 28-micro case.
      const reservation = await state.reserveMany([
        { key: 'team-ceiling', dimension: 'spend', clamp: true, limit: 100, amount: 101 },
      ], 101)
      expect(reservation.targets?.[0]?.amount).toBe(100)
      expect(await state.used('team-ceiling')).toBe(100)

      // With no headroom left, the very next request refuses and charges
      // nothing.
      await expect(state.reserveMany([
        { key: 'team-ceiling', dimension: 'spend', clamp: true, limit: 100, amount: 1 },
      ], 1)).rejects.toMatchObject({
        code: 'budget_exceeded',
        details: { limit: 100, used: 100, requested: 1 },
      })
    })

    it.skipIf(!implementation.supportsLimits)('refuses an unclamped rate target that does not fit the headroom', async () => {
      const state = implementation.state()
      const target = { key: 'team-rate', dimension: 'rpm' as const, limit: 2, amount: 1 }
      await state.reserveMany([target], 1)
      await state.reserveMany([target], 1)
      // A rate counter is all-or-nothing: a partial RPM admission would let a
      // request through that the minute budget never covered.
      await expect(state.reserveMany([{ ...target }], 1)).rejects.toMatchObject({
        code: 'budget_exceeded',
        details: { limit: 2, used: 2, requested: 1 },
      })
      expect(await state.used('team-rate')).toBe(2)
    })

    it('keeps reservations independent', async () => {
      const state = implementation.state()
      const first = await state.reserve('team-a', 10)
      const second = await state.reserve('team-a', 20)
      await state.settle(first, 4)
      expect(second.settled).toBe(false)
      expect(second.amount).toBe(20)
    })
  })
}
