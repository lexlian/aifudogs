// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { MemoryCacheStore, RedisCacheStore } from '@aifudogs/gateway-cache'
import type { CacheEntry, RedisCacheLike } from '@aifudogs/gateway-cache'

/**
 * The L1 store's accounting and the shared store's protocol (D-C5).
 *
 * The main suite proves the LRU and the TTL against the memory store. These
 * cases are about the numbers a console reports and about the Redis protocol,
 * driven through the injected client so no server is needed.
 */

/** A complete entry. */
function entry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    key: 'k',
    namespace: 'acme',
    storedAt: 0,
    expiresAt: 60_000,
    bytes: 1,
    model: 'chat',
    provider: 'mock',
    servedModel: 'chat',
    chunks: [{ type: 'finish', reason: 'stop' }],
    ...overrides,
  }
}

/** The size the store measures: the UTF-8 byte length of the serialized entry. */
function measure(value: CacheEntry): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

describe('the memory store accounting (D-C5)', () => {
  it('replaces an entry without double-counting its bytes', async () => {
    const store = new MemoryCacheStore({ now: () => 0 })
    const first = entry({ bytes: 1 })
    const second = entry({ bytes: 2, chunks: [{ type: 'finish', reason: 'length' }] })
    await store.set(first)
    expect(store.stats()).toMatchObject({ entries: 1, stores: 1, bytes: measure(first) })
    await store.set(second)
    // One key holds one entry: the byte total is the replacement's, not a sum.
    expect(store.stats()).toMatchObject({ entries: 1, stores: 2, bytes: measure(second) })
    expect(store.stats().bytes).not.toBe(measure(first) + measure(second))
  })

  it('falls back to the declared size when an entry cannot be serialized', async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const store = new MemoryCacheStore({ now: () => 0 })
    await store.set(entry({ bytes: 7, chunks: [circular as never] }))
    // A measurement that throws must not corrupt the byte accounting.
    expect(store.stats()).toMatchObject({ entries: 1, bytes: 7 })
  })

  it('evicts the oldest entry past the byte bound, not only the entry bound', async () => {
    const store = new MemoryCacheStore({ maxEntries: 100, maxBytes: 1, now: () => 0 })
    await store.set(entry({ key: 'a' }))
    // The first write is already over the bound, so it is evicted at once.
    expect(store.stats()).toMatchObject({ entries: 0, evictions: 1, bytes: 0 })
    expect(await store.get('a')).toBeUndefined()
  })
})

/** One `SETEX` the store issued, so the wire shape is pinned, not just its effect. */
interface SetexCall {
  readonly key: string
  readonly seconds: number
  readonly value: string
}

/** An in-memory client that speaks the subset the shared store uses. */
class FakeRedis implements RedisCacheLike {
  readonly values = new Map<string, string>()
  readonly sets = new Map<string, Set<string>>()
  readonly ttls = new Map<string, number>()
  /** Every write the store issued, in order. */
  readonly writes: SetexCall[] = []

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null
  }

  async setex(key: string, seconds: number, value: string): Promise<unknown> {
    this.writes.push({ key, seconds, value })
    this.values.set(key, value)
    this.ttls.set(key, seconds)
    return 'OK'
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0
    for (const key of keys) {
      if (this.values.delete(key)) removed++
      if (this.sets.delete(key)) removed++
    }
    return removed
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key) ?? new Set<string>()
    for (const member of members) set.add(member)
    this.sets.set(key, set)
    return members.length
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])]
  }
}

describe('the shared store protocol (D-C5)', () => {
  it('writes an entry with a TTL in whole seconds and reads it back', async () => {
    const client = new FakeRedis()
    const store = new RedisCacheStore(client, { now: () => 1_000 })
    await store.set(entry({ expiresAt: 6_400 }))
    // One SETEX with the computed TTL — not `SET key value { ex }`, which
    // ioredis would send as a literal `[object Object]` argument. The store
    // replaces the declared size with the measured UTF-8 size, as memory does.
    const stored = { ...entry({ expiresAt: 6_400 }), bytes: measure(entry({ expiresAt: 6_400 })) }
    expect(client.writes).toEqual([{
      key: 'aifudogs:cache:entry:k',
      seconds: 6,
      value: JSON.stringify(stored),
    }])
    expect(client.ttls.get('aifudogs:cache:entry:k')).toBe(6)
    expect(await client.smembers('aifudogs:cache:ns:acme')).toEqual(['k'])
    expect(await store.get('k')).toEqual(stored)
    expect(store.stats()).toMatchObject({ hits: 1, stores: 1, misses: 0 })
  })

  it('clamps an already-expired entry to a one-second TTL, never zero', async () => {
    const client = new FakeRedis()
    // SETEX rejects a non-positive expiry, so a write that is late must still
    // land and be reclaimed by Redis, not fail the request path.
    const store = new RedisCacheStore(client, { now: () => 5_000 })
    await store.set(entry({ expiresAt: 4_000 }))
    expect(client.writes.map(call => call.seconds)).toEqual([1])
  })

  it('reports a miss for an absent key', async () => {
    const store = new RedisCacheStore(new FakeRedis(), { now: () => 0 })
    expect(await store.get('missing')).toBeUndefined()
    expect(store.stats().misses).toBe(1)
  })

  it('deletes an expired entry and reports it as a miss, not a hit', async () => {
    const client = new FakeRedis()
    let now = 0
    const store = new RedisCacheStore(client, { now: () => now })
    await store.set(entry({ expiresAt: 1_000 }))
    now = 1_000
    expect(await store.get('k')).toBeUndefined()
    // The stale value is gone from the server, not merely hidden by the clock.
    expect(client.values.has('aifudogs:cache:entry:k')).toBe(false)
    expect(store.stats()).toMatchObject({ hits: 0, misses: 1 })
  })

  it('purges a namespace through its set index and counts entries, not the index', async () => {
    const client = new FakeRedis()
    const store = new RedisCacheStore(client, { now: () => 0 })
    await store.set(entry({ key: 'a', namespace: 'acme' }))
    await store.set(entry({ key: 'b', namespace: 'acme' }))
    await store.set(entry({ key: 'c', namespace: 'globex' }))
    expect(await store.deleteNamespace('acme')).toBe(2)
    expect(store.stats().evictions).toBe(2)
    expect(await store.get('a')).toBeUndefined()
    expect(await store.get('c')).toBeDefined()
    // An empty index is a purge of nothing, not an error.
    expect(await store.deleteNamespace('acme')).toBe(0)
  })
})
