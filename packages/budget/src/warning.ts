// SPDX-License-Identifier: Apache-2.0
/**
 * Warning suppression across instances (D28).
 *
 * The `X-Gateway-Budget-Warning` header is emitted **once per
 * `(target, window)`**. An in-process set is enough for one instance, but a
 * fleet would repeat the header once per node unless the mark is shared. This
 * is the small seam that makes the suppression shared: `SET NX` in Redis, or
 * the same interface over another store.
 *
 * The suppression key already contains the window start, so an old key can
 * never suppress a new window. A TTL is still supplied so the key set does not
 * grow without bound.
 */

/** A store that can mark a key once. */
export interface BudgetOnceStore {
  /**
   * Mark a key.
   * @param key - the key.
   * @param ttlSeconds - how long the mark should live.
   * @returns `true` the first time, `false` afterwards.
   */
  mark(key: string, ttlSeconds: number): Promise<boolean>
}

/**
 * The Redis `SET` surface the adapter needs.
 *
 * The arguments are the **positional** ioredis form `SET key value EX ttl NX`.
 * The node-redis v4 object form `set(key, value, { nx, ex })` reaches ioredis as
 * `SET key value [object Object]` and fails every write with a syntax error —
 * the same defect the state and cache seams already fixed with SETEX. NX is
 * load-bearing here: without it every `mark()` reports a fresh first write and
 * the warning header is emitted by every instance on every request.
 */
export interface RedisSetNxLike {
  set(key: string, value: string, ex: 'EX', ttlSeconds: number, nx: 'NX'): Promise<unknown>
}

/** An in-process store, for a single instance and for tests. */
export class MemoryOnceStore implements BudgetOnceStore {
  private readonly marks = new Map<string, number>()
  private readonly clock: () => number

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock
  }

  async mark(key: string, ttlSeconds: number): Promise<boolean> {
    const now = this.clock()
    const expiresAt = this.marks.get(key)
    if (expiresAt !== undefined && expiresAt > now) return false
    this.marks.set(key, now + ttlSeconds * 1000)
    return true
  }
}

/**
 * A Redis-backed store using `SET key 1 EX ttl NX` (ioredis positional form).
 * @param client - the Redis surface.
 * @param prefix - the key namespace; defaults to `aifudogs`.
 * @returns the store.
 */
export function createRedisOnceStore(client: RedisSetNxLike, prefix = 'aifudogs'): BudgetOnceStore {
  return {
    async mark(key: string, ttlSeconds: number): Promise<boolean> {
      const result = await client.set(`${prefix}:budget:warned:${key}`, '1', 'EX', ttlSeconds, 'NX')
      // ioredis answers 'OK' or null; other clients answer 1/0 or a boolean.
      return result === 'OK' || result === 1 || result === true
    },
  }
}

/** The longest window TTL, used so a mark outlives the window it describes. */
export const WARNING_MARK_TTL_SECONDS = 32 * 24 * 60 * 60

/**
 * Build the `warnGate` the budget plugin takes.
 * @param store - the mark store.
 * @returns the gate.
 */
export function onceWarningGate(
  store: BudgetOnceStore,
): (key: string) => Promise<boolean> {
  return key => store.mark(key, WARNING_MARK_TTL_SECONDS)
}
