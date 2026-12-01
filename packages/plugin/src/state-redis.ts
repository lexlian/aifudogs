// SPDX-License-Identifier: Apache-2.0
/**
 * The Redis-backed state service.
 *
 * The in-memory implementation is the development store and the single-binary
 * tier's default; a cluster swaps in this implementation behind the same
 * interface. The Redis client is injected — the interface owns the behaviour,
 * and a real Redis (or a stub that speaks the same surface) can drive it.
 *
 * **Atomic reservations.** A budget limit cannot be enforced with a
 * read-then-write: two concurrent requests both read headroom and both
 * reserve. When a limit is supplied, the reservation runs as one `EVAL`
 * script, so Redis applies the check and the increment atomically. The
 * in-memory Redis-like stub deliberately has no `EVAL`; the contract suite
 * skips the limited path for it, and the real-Redis suite proves the
 * concurrency property.
 */

import { randomUUID } from 'node:crypto'
import { GatewayError } from '@aifudogs/gateway-core'
import type {
  BudgetReservation,
  BudgetTarget,
  ReservationTarget,
  ReserveManyOptions,
  ReserveOptions,
  StateService,
} from './state.ts'

/**
 * The Redis surface the state service needs.
 *
 * The write with a TTL is `SETEX`, never `SET` with an options object: the
 * object form is node-redis v4 only, and the product injects **ioredis**
 * (`cli/src/serve.ts`). ioredis takes its third argument as a literal
 * command argument, so `set(key, value, { ex })` reaches the wire as
 * `SET key value [object Object]` and every write fails with a syntax error.
 * `SETEX` is the form both clients implement.
 */
export interface RedisLike {
  /** Increment a counter; resolves to the new value. */
  incr(key: string): Promise<number>
  /** Read a string value, or `null` when the key is absent. */
  get(key: string): Promise<string | null>
  /** Write a string value. */
  set(key: string, value: string): Promise<unknown>
  /** Write a string value that expires after `seconds`. */
  setex(key: string, seconds: number, value: string): Promise<unknown>
  /** Remove keys; resolves to how many were removed. */
  del(...keys: string[]): Promise<number>
  /** Append to a list; resolves to the list's new length. */
  rpush(key: string, value: string): Promise<number>
  /**
   * Run a Lua script. Required for atomic limited reservations.
   * @param script - the script source.
   * @param numKeys - how many leading arguments are keys.
   * @param args - keys followed by script arguments.
   */
  eval?(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>
}

/** A reservation's record, as stored under its key. */
interface ReservationRecord {
  scope: string
  amount: number
}

/**
 * Check every target, then increment and register, atomically.
 *
 * A refusal returns the blocking index and its used total without touching a
 * counter, so a request blocked on one ancestor consumes nothing anywhere.
 *
 * A clamped target that does not fit the headroom left is granted the headroom
 * rather than refusing the whole request. The decision is part of
 * the same script because it reads the counter the increments charge: a
 * read-then-reserve would let two requests both spend the same headroom.
 *
 * ARGV: reservation TTL (ms), reservation record, then a quad per target:
 * limit (empty for unlimited), amount, clamp (`1` or empty), counter TTL (ms).
 * Per-target amounts and TTLs let one plan carry spend micros, RPM requests and
 * TPM tokens (D-BILL-7).
 *
 * The outcome is `{0, blocking index, used}` on a refusal, and
 * `{1, new used total per target..., granted amount per target...}` on success.
 */
const RESERVE_MANY_LUA = `
local reservationTtl = ARGV[1]
local record = ARGV[2]
local n = #KEYS - 1
local granted = {}
for i = 1, n do
  local base = 3 + (i - 1) * 4
  local limit = ARGV[base]
  local amount = tonumber(ARGV[base + 1])
  local clamp = ARGV[base + 2]
  local used = tonumber(redis.call('GET', KEYS[i + 1]) or '0')
  granted[i] = amount
  if limit ~= '' then
    local ceiling = tonumber(limit)
    if used + amount > ceiling then
      local headroom = ceiling - used
      if clamp == '1' and headroom > 0 then
        granted[i] = headroom
      else
        return {0, i, used}
      end
    end
  end
end
local values = {}
for i = 1, n do
  local base = 3 + (i - 1) * 4
  local ttl = ARGV[base + 3]
  local nextUsed = redis.call('INCRBY', KEYS[i + 1], granted[i])
  redis.call('PEXPIRE', KEYS[i + 1], ttl)
  values[i] = nextUsed
end
redis.call('SET', KEYS[1], record, 'PX', reservationTtl)
local out = {1}
for i = 1, n do out[#out + 1] = values[i] end
for i = 1, n do out[#out + 1] = granted[i] end
return out
`

/**
 * Release a reservation and adjust each counter by its own delta.
 *
 * ARGV[i] is the delta for KEYS[i + 1]. The counters are independent: spend
 * settles to the actual cost, TPM to the actual token count, RPM stays at the
 * admitted request (D-BILL-7).
 */
const SETTLE_MANY_LUA = `
redis.call('DEL', KEYS[1])
for i = 2, #KEYS do
  local delta = tonumber(ARGV[i - 1] or '0')
  if delta ~= 0 then
    redis.call('INCRBY', KEYS[i], delta)
  end
end
return 1
`

/**
 * Build a Redis-backed state service.
 *
 * Keys are namespaced under `aifudogs:<prefix>:...` so several gateways can
 * share one Redis instance without colliding.
 * @param client - the Redis surface.
 * @param prefix - the key namespace; defaults to `aifudogs`.
 * @returns the state service.
 */
export function createRedisStateService(client: RedisLike, prefix = 'aifudogs'): StateService {
  const counterKey = (counter: string) => `${prefix}:counter:${counter}`
  const reservationKey = (id: string) => `${prefix}:res:${id}`
  const usedKey = (scope: string) => `${prefix}:used:${scope}`

  const service: StateService = {
    async increment(counter: string, by = 1): Promise<void> {
      for (let index = 0; index < by; index++) {
        await client.incr(counterKey(counter))
      }
    },
    async get(counter: string): Promise<number> {
      const value = await client.get(counterKey(counter))
      return value === null ? 0 : Number(value)
    },
    async used(key: string): Promise<number> {
      const value = await client.get(usedKey(key))
      return value === null ? 0 : Number(value)
    },
    async reserve(scope: string, amount: number, options: ReserveOptions = {}): Promise<BudgetReservation> {
      // A reservation with no limit needs no atomic check; the existing record
      // path keeps a plain Redis surface (and the in-memory stub) usable.
      if (options.limit === undefined) {
        const reservation: BudgetReservation = {
          id: `res_${randomUUID()}`,
          scope,
          amount,
          settled: false,
          targets: [{ key: scope, amount }],
        }
        await client.setex(
          reservationKey(reservation.id),
          options.ttlSeconds ?? 3_600,
          JSON.stringify({ scope, amount }),
        )
        return reservation
      }
      return service.reserveMany([{ key: scope, limit: options.limit, amount }], amount, {
        ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
      })
    },
    async reserveMany(
      targets: readonly BudgetTarget[],
      amount: number,
      options: ReserveManyOptions = {},
    ): Promise<BudgetReservation> {
      const reservation: BudgetReservation = {
        id: `res_${randomUUID()}`,
        scope: targets[0]?.key ?? '',
        scopes: targets.map(target => target.key),
        targets: targets.map(target => ({
          key: target.key,
          amount: target.amount ?? amount,
          ...(target.dimension !== undefined ? { dimension: target.dimension } : {}),
        })),
        amount,
        settled: false,
      }
      if (targets.length === 0) return reservation
      if (client.eval === undefined) {
        throw new Error('an atomic budget reservation requires a Redis client with EVAL')
      }
      const record: ReservationRecord = { scope: reservation.scope, amount }
      const defaultTtlSeconds = options.ttlSeconds ?? 3_600
      const reservationTtlSeconds = Math.max(
        defaultTtlSeconds,
        ...targets.map(target => target.ttlSeconds ?? defaultTtlSeconds),
      )
      const args: Array<string | number> = [
        reservationTtlSeconds * 1_000,
        JSON.stringify(record),
      ]
      for (const target of targets) {
        args.push(
          target.limit ?? '',
          target.amount ?? amount,
          target.clamp === true ? '1' : '',
          (target.ttlSeconds ?? defaultTtlSeconds) * 1_000,
        )
      }
      const outcome = await client.eval(
        RESERVE_MANY_LUA,
        1 + targets.length,
        reservationKey(reservation.id),
        ...targets.map(target => usedKey(target.key)),
        ...args,
      ) as [number, ...number[]]
      const [allowed] = outcome
      if (allowed !== 1) {
        const index = Number(outcome[1] ?? 0)
        const used = Number(outcome[2] ?? 0)
        const target = targets[index - 1] ?? targets[0]!
        throw new GatewayError('budget_exceeded', `the budget scope "${target.key}" has insufficient headroom`, {
          scope: target.key,
          ...(target.limit !== undefined ? { limit: target.limit } : {}),
          used,
          requested: target.amount ?? amount,
        })
      }
      const used: Record<string, number> = {}
      // A clamped counter may have been granted less than it asked for, and the
      // reservation must record what it holds: settlement adjusts the counter
      // from this amount.
      const held: ReservationTarget[] = targets.map((target, index) => ({
        key: target.key,
        amount: Number(outcome[targets.length + index + 1] ?? (target.amount ?? amount)),
        ...(target.dimension !== undefined ? { dimension: target.dimension } : {}),
      }))
      targets.forEach((target, index) => {
        used[target.key] = Number(outcome[index + 1] ?? 0)
      })
      return { ...reservation, targets: held, tracked: true, used }
    },
    async settle(reservation: BudgetReservation, actual: number): Promise<void> {
      const deltas: Record<string, number> = {}
      for (const target of reservation.targets ?? []) deltas[target.key] = actual - target.amount
      await service.settleByKey(reservation, deltas)
      reservation.amount = actual
    },
    async settleByKey(reservation: BudgetReservation, deltas: Readonly<Record<string, number>>): Promise<void> {
      reservation.settled = true
      if (reservation.tracked === true) {
        if (client.eval === undefined) {
          throw new Error('settling a tracked reservation requires a Redis client with EVAL')
        }
        const keys = Object.keys(deltas)
        if (keys.length > 0) {
          await client.eval(
            SETTLE_MANY_LUA,
            keys.length + 1,
            reservationKey(reservation.id),
            ...keys.map(usedKey),
            ...keys.map(key => deltas[key] ?? 0),
          )
        } else {
          await client.del(reservationKey(reservation.id))
        }
      } else {
        await client.del(reservationKey(reservation.id))
      }
      reservation.amount = Object.values(deltas).reduce((total, delta) => total + delta, 0)
    },
    async release(reservation: BudgetReservation): Promise<void> {
      const deltas: Record<string, number> = {}
      for (const target of reservation.targets ?? []) deltas[target.key] = -target.amount
      await service.settleByKey(reservation, deltas)
    },
  }
  return service
}

/** An in-memory Redis-like surface, for tests and for single-process runs. */
export function createMemoryRedis(): RedisLike {
  const store = new Map<string, string>()
  const expiry = new Map<string, number>()
  const live = (key: string): boolean => {
    const at = expiry.get(key)
    if (at === undefined) return true
    if (Date.now() < at) return true
    store.delete(key)
    expiry.delete(key)
    return false
  }
  return {
    async incr(key: string): Promise<number> {
      const next = Number(store.get(key) ?? 0) + 1
      store.set(key, String(next))
      return next
    },
    async get(key: string): Promise<string | null> {
      if (!live(key)) return null
      return store.get(key) ?? null
    },
    async set(key: string, value: string): Promise<unknown> {
      store.set(key, value)
      // A plain `SET` drops any TTL, exactly like Redis.
      expiry.delete(key)
      return 'OK'
    },
    async setex(key: string, seconds: number, value: string): Promise<unknown> {
      store.set(key, value)
      expiry.set(key, Date.now() + seconds * 1_000)
      return 'OK'
    },
    async del(...keys: string[]): Promise<number> {
      let removed = 0
      for (const key of keys) {
        if (store.delete(key)) removed++
        expiry.delete(key)
      }
      return removed
    },
    async rpush(key: string, value: string): Promise<number> {
      const list = JSON.parse(store.get(key) ?? '[]') as string[]
      list.push(value)
      store.set(key, JSON.stringify(list))
      return list.length
    },
  }
}
