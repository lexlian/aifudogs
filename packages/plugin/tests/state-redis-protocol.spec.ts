// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import RedisMock from 'ioredis-mock'
import { createMemoryRedis, createRedisStateService } from '@aifudogs/gateway-plugin'
import type { BudgetReservation, RedisLike } from '@aifudogs/gateway-plugin'

/**
 * The Redis reservation protocol (D-BILL-7).
 *
 * `ioredis-mock` does not implement `EVAL` faithfully, so the limited path is
 * driven through a scripted client: the test supplies the outcome Redis would
 * return and asserts the exact keys and arguments the service marshals into the
 * script. A drift in the key count, the millisecond TTLs, the per-target triple
 * order, or the refusal parsing fails here even though the real Redis round
 * trip lives in `tests/integration`.
 *
 * The unlimited path is pinned to `SETEX key seconds value` — the portable
 * form. The product injects **ioredis**, which reads a third `SET` argument as
 * a literal command argument, so the node-redis `{ ex }` object form reaches
 * the wire as `[object Object]` and fails every reservation. `ioredis-mock`
 * *accepts* that object form silently, so only a client that records the call
 * (the scripted one below) can pin the regression.
 */

interface EvalCall {
  readonly script: string
  readonly numKeys: number
  readonly args: ReadonlyArray<string | number>
}

interface SetexCall {
  readonly key: string
  readonly seconds: number
  readonly value: string
}

/** A client whose non-script surface is the in-memory fake and whose `EVAL` is scripted. */
function scriptedRedis(outcomes: unknown[]) {
  const base = createMemoryRedis()
  const evals: EvalCall[] = []
  const setexs: SetexCall[] = []
  const dels: string[][] = []
  const client: RedisLike = {
    incr: key => base.incr(key),
    get: key => base.get(key),
    set: (key, value) => base.set(key, value),
    setex: (key, seconds, value) => {
      setexs.push({ key, seconds, value })
      return base.setex(key, seconds, value)
    },
    del: (...keys) => {
      dels.push(keys)
      return base.del(...keys)
    },
    rpush: (key, value) => base.rpush(key, value),
    async eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown> {
      evals.push({ script, numKeys, args })
      return outcomes.shift()
    },
  }
  return { client, base, evals, setexs, dels }
}

/** A reservation shaped by hand, for the settlement paths. */
function reservation(overrides: Partial<BudgetReservation> = {}): BudgetReservation {
  return {
    id: 'res_manual',
    scope: 'team-a',
    amount: 30,
    settled: false,
    tracked: true,
    targets: [{ key: 'team-a', amount: 10 }, { key: 'team-b', amount: 20 }],
    ...overrides,
  }
}

describe('the Redis state service', () => {
  it('reads a budget counter without taking a reservation', async () => {
    const redis = new RedisMock()
    await redis.set('aifudogs:used:team-a', '42')
    const state = createRedisStateService(redis as unknown as RedisLike)

    await expect(state.used('team-a')).resolves.toBe(42)
    await expect(state.used('never-charged')).resolves.toBe(0)
  })

  it('stores an unlimited reservation under its key with the default TTL', async () => {
    const { client, base, setexs } = scriptedRedis([])
    const state = createRedisStateService(client, 'gw')

    const reserved = await state.reserve('team-a', 40)

    expect(setexs).toHaveLength(1)
    expect(setexs[0]?.key).toBe(`gw:res:${reserved.id}`)
    // The default reservation TTL is one hour, and it is the argument SETEX takes.
    expect(setexs[0]?.seconds).toBe(3_600)
    expect(JSON.parse(setexs[0]!.value) as unknown).toEqual({ scope: 'team-a', amount: 40 })
    expect(await base.get(`gw:res:${reserved.id}`)).toBe(setexs[0]!.value)
    expect(reserved).toMatchObject({ scope: 'team-a', amount: 40, settled: false })
  })

  it('passes an explicit reservation TTL through to SETEX', async () => {
    const { client, setexs } = scriptedRedis([])
    const state = createRedisStateService(client)

    await state.reserve('team-a', 40, { ttlSeconds: 90 })

    expect(setexs).toHaveLength(1)
    expect(setexs[0]?.seconds).toBe(90)
  })

  it('marshals a limited reservation into one atomic EVAL with per-target triples', async () => {
    const { client, evals } = scriptedRedis([[1, 55]])
    const state = createRedisStateService(client, 'gw')

    const reserved = await state.reserve('team-a', 40, { limit: 100, ttlSeconds: 120 })

    const call = evals[0]!
    expect(call.script).toContain('reservationTtl')
    expect(call.numKeys).toBe(2)
    // KEYS: the reservation record, then one used counter per target.
    expect(call.args[0]).toBe(`gw:res:${reserved.id}`)
    expect(call.args[1]).toBe('gw:used:team-a')
    // ARGV: the record TTL in ms, the record, then (limit, amount, clamp, counter TTL ms).
    expect(call.args[2]).toBe(120_000)
    expect(JSON.parse(String(call.args[3])) as unknown).toEqual({ scope: 'team-a', amount: 40 })
    expect(call.args.slice(4)).toEqual([100, 40, '', 120_000])
    expect(reserved).toMatchObject({ tracked: true, used: { 'team-a': 55 } })
  })

  it('lets each target carry its own amount, limit, and TTL', async () => {
    const { client, evals } = scriptedRedis([[1, 10, 20]])
    const state = createRedisStateService(client)

    const reserved = await state.reserveMany(
      [{ key: 'spend', limit: 1_000, amount: 7, ttlSeconds: 900 }, { key: 'rpm' }],
      3,
      { ttlSeconds: 60 },
    )

    const call = evals[0]!
    expect(call.numKeys).toBe(3)
    // Two KEYS come first (the reservation, then each used counter), then ARGV.
    expect(call.args[2]).toBe('aifudogs:used:rpm')
    expect(call.args[3]).toBe(900_000)
    expect(call.args.slice(5)).toEqual([
      // Neither target is clamped: only a spend counter explicitly marked by
      // the budget plugin is.
      1_000, 7, '', 900_000,
      // No limit is the empty string the script compares against.
      '', 3, '', 60_000,
    ])
    expect(reserved.targets).toEqual([{ key: 'spend', amount: 7 }, { key: 'rpm', amount: 3 }])
    expect(reserved.scopes).toEqual(['spend', 'rpm'])
    expect(reserved.used).toEqual({ spend: 10, rpm: 20 })
  })

  it('names the blocking target and its used total when the script refuses', async () => {
    const { client } = scriptedRedis([[0, 2, 99]])
    const state = createRedisStateService(client)

    await expect(state.reserveMany(
      [{ key: 'spend', limit: 1_000 }, { key: 'rpm', limit: 5, amount: 3 }],
      1,
    )).rejects.toMatchObject({
      code: 'budget_exceeded',
      details: { scope: 'rpm', limit: 5, used: 99, requested: 3 },
    })
  })

  it('falls back to the first target when a refusal names no index', async () => {
    const { client } = scriptedRedis([[0]])
    const state = createRedisStateService(client)

    await expect(state.reserve('team-a', 40, { limit: 10 })).rejects.toMatchObject({
      code: 'budget_exceeded',
      details: { scope: 'team-a', limit: 10, used: 0, requested: 40 },
    })
  })

  it('returns an untracked reservation for an empty target set without a script', async () => {
    const { client, evals } = scriptedRedis([])
    const state = createRedisStateService(client)

    const reserved = await state.reserveMany([], 5)

    expect(evals).toHaveLength(0)
    expect(reserved).toMatchObject({ scope: '', scopes: [], targets: [] })
    expect(reserved.tracked).toBeUndefined()
  })

  it('refuses an atomic reservation when the client cannot EVAL', async () => {
    const state = createRedisStateService(createMemoryRedis())

    await expect(state.reserve('team-a', 10, { limit: 100 }))
      .rejects.toThrow(/requires a Redis client with EVAL/)
  })

  it('settles a tracked reservation by one delta per counter', async () => {
    const { client, evals } = scriptedRedis([[1]])
    const state = createRedisStateService(client, 'gw')
    const held = reservation()

    await state.settle(held, 30)

    const call = evals[0]!
    expect(call.script).toContain("redis.call('DEL'")
    expect(call.numKeys).toBe(3)
    expect(call.args[0]).toBe(`gw:res:${held.id}`)
    expect(call.args.slice(1, 3)).toEqual(['gw:used:team-a', 'gw:used:team-b'])
    // 30 actual against 10 and 20 reserved.
    expect(call.args.slice(3)).toEqual([20, 10])
    expect(held.settled).toBe(true)
    expect(held.amount).toBe(30)
  })

  it('deletes the record directly when a tracked settlement has no deltas', async () => {
    const { client, evals, dels } = scriptedRedis([])
    const state = createRedisStateService(client, 'gw')
    const held = reservation({ targets: [] })

    await state.settle(held, 0)

    expect(evals).toHaveLength(0)
    expect(dels).toEqual([[`gw:res:${held.id}`]])
    expect(held.amount).toBe(0)
  })

  it('deletes an untracked reservation without touching a counter', async () => {
    const { client, evals, dels } = scriptedRedis([])
    const state = createRedisStateService(client, 'gw')
    const held = reservation({ tracked: false })

    await state.settle(held, 5)

    expect(evals).toHaveLength(0)
    expect(dels).toEqual([[`gw:res:${held.id}`]])
    expect(held.amount).toBe(5)
  })

  it('marshals a dimension and a clamp flag, and records what a short outcome implies', async () => {
    const { client, evals } = scriptedRedis([[1, 5]])
    const state = createRedisStateService(client, 'gw')

    const reserved = await state.reserveMany(
      [{ key: 'tokens', limit: 1_000, amount: 4, clamp: true, dimension: 'tokens', ttlSeconds: 30 }, { key: 'spend' }],
      7,
    )

    // The clamped target carries the '1' the script reads as "grant what is
    // left"; the target without its own TTL gets the default (one hour).
    expect(evals[0]?.args.slice(5)).toEqual([
      1_000, 4, '1', 30_000,
      '', 7, '', 3_600_000,
    ])
    // The script reported one used total. The second target's outcomes are
    // absent, so the reservation records the ask instead of NaN.
    expect(reserved.targets).toEqual([
      { key: 'tokens', amount: 4, dimension: 'tokens' },
      { key: 'spend', amount: 7 },
    ])
    expect(reserved.used).toEqual({ tokens: 5, spend: 0 })
  })

  it('reports a blocking target that carries neither a limit nor its own amount', async () => {
    const { client } = scriptedRedis([[0, 2]])
    const state = createRedisStateService(client)

    await expect(state.reserveMany([{ key: 'spend', limit: 100, amount: 4 }, { key: 'rpm' }], 3))
      .rejects.toMatchObject({
        code: 'budget_exceeded',
        // An unlimited blocking target adds no `limit` field at all.
        details: { scope: 'rpm', used: 0, requested: 3 },
      })
  })

  it('settles a reservation that recorded no targets by deleting its record', async () => {
    const { client, dels, evals } = scriptedRedis([])
    const state = createRedisStateService(client, 'gw')
    const held = reservation({ targets: undefined })

    await state.settle(held, 5)

    expect(evals).toHaveLength(0)
    expect(dels).toEqual([[`gw:res:${held.id}`]])
    expect(held.amount).toBe(5)
  })

  it('releases a reservation by settling it with negative deltas', async () => {
    const { client, evals } = scriptedRedis([[1]])
    const state = createRedisStateService(client, 'gw')
    const held = reservation()

    await state.release(held)

    expect(evals[0]?.args.slice(3)).toEqual([-10, -20])
    expect(held.settled).toBe(true)
    expect(held.amount).toBe(-30)
  })

  it('refuses to settle a tracked reservation when the client cannot EVAL', async () => {
    const state = createRedisStateService(createMemoryRedis())

    await expect(state.settle(reservation({ tracked: true }), 1))
      .rejects.toThrow(/requires a Redis client with EVAL/)
  })

})

describe('the in-memory Redis surface', () => {
  it('expires a key after its SETEX TTL', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      const redis = createMemoryRedis()
      await redis.setex('key', 10, 'value')
      expect(await redis.get('key')).toBe('value')

      vi.setSystemTime(new Date('2026-01-01T00:00:11.000Z'))
      expect(await redis.get('key')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-arms the TTL when SETEX overwrites a live key', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      const redis = createMemoryRedis()
      await redis.setex('key', 10, 'first')

      // Rewriting at +8s must extend the key to +18s, not keep the +10s expiry.
      vi.setSystemTime(new Date('2026-01-01T00:00:08.000Z'))
      await redis.setex('key', 10, 'second')
      vi.setSystemTime(new Date('2026-01-01T00:00:15.000Z'))
      expect(await redis.get('key')).toBe('second')

      vi.setSystemTime(new Date('2026-01-01T00:00:19.000Z'))
      expect(await redis.get('key')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the TTL when a plain SET overwrites the key', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      const redis = createMemoryRedis()
      await redis.setex('key', 10, 'value')
      await redis.set('key', 'kept')

      vi.setSystemTime(new Date('2026-01-01T00:00:11.000Z'))
      expect(await redis.get('key')).toBe('kept')
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts only the keys a delete actually removed', async () => {
    const redis = createMemoryRedis()
    await redis.set('a', '1')
    await redis.set('b', '2')

    await expect(redis.del('a', 'missing', 'b')).resolves.toBe(2)
    await expect(redis.get('a')).resolves.toBeNull()
  })

  it('appends to a list and reports its length', async () => {
    const redis = createMemoryRedis()

    await expect(redis.rpush('list', 'a')).resolves.toBe(1)
    await expect(redis.rpush('list', 'b')).resolves.toBe(2)
    expect(await redis.get('list')).toBe('["a","b"]')
  })
})
