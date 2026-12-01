// SPDX-License-Identifier: Apache-2.0
/**
 * One cap/TTL contract, two stores.
 *
 * The two cache stores must agree on what a cap means. A conformance probe
 * drives both with the same injected clock and the same caps and asserts the
 * same survivor key set and the same entries/bytes/evictions. This suite fails
 * on the as-built Redis store, which ignores both caps and reports zeros.
 */

import { describe, expect, it } from 'vitest'
import { MemoryCacheStore, RedisCacheStore } from '@aifudogs/gateway-cache'
import type { CacheEntry, RedisCacheLike } from '@aifudogs/gateway-cache'

/** A complete entry; the store measures the UTF-8 JSON, not the bytes field. */
function entry(key: string, namespace = 'acme', expiresAt = 60_000): CacheEntry {
  return {
    key,
    namespace,
    storedAt: 0,
    expiresAt,
    bytes: 1,
    model: 'chat',
    provider: 'mock',
    servedModel: 'chat',
    chunks: [{ type: 'finish', reason: 'stop' }],
  }
}

/** The size both stores measure. */
function measured(value: CacheEntry): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** An in-memory client speaking the subset the shared store uses. */
class FakeRedis implements RedisCacheLike {
  readonly values = new Map<string, string>()
  readonly sets = new Map<string, Set<string>>()

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null
  }

  async setex(key: string, _seconds: number, value: string): Promise<unknown> {
    this.values.set(key, value)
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

/** Which of `keys` the store still holds, probed through its public API. */
async function survivors(store: { get(key: string): Promise<CacheEntry | undefined> }, keys: readonly string[]): Promise<string[]> {
  const held: string[] = []
  for (const key of keys) {
    if (await store.get(key) !== undefined) held.push(key)
  }
  return held
}

describe('CacheStore cap conformance', () => {
  const keys = ['k0', 'k1', 'k2', 'k3', 'k4']

  it('enforces the same entry cap and the same LRU survivors on both stores', async () => {
    const options = { maxEntries: 3, maxBytes: 64 * 1_024 * 1_024, now: () => 0 }
    const memory = new MemoryCacheStore(options)
    const client = new FakeRedis()
    const redis = new RedisCacheStore(client, options)

    for (const key of keys) {
      await memory.set(entry(key))
      await redis.set(entry(key))
    }

    expect(redis.stats()).toMatchObject({
      entries: memory.stats().entries,
      bytes: memory.stats().bytes,
      evictions: memory.stats().evictions,
    })
    expect(redis.stats()).toMatchObject({ entries: 3, evictions: 2 })
    expect(await survivors(memory, keys)).toEqual(await survivors(redis, keys))
    // A read moves an entry to the young end on BOTH stores, so the next
    // insertion evicts the same victim in each.
    for (const store of [memory, redis]) await store.get('k2')
    for (const store of [memory, redis]) await store.set(entry('k5'))
    expect(await survivors(memory, [...keys, 'k5'])).toEqual(await survivors(redis, [...keys, 'k5']))
  })

  it('enforces the same byte cap on both stores', async () => {
    const cap = measured(entry('k0')) * 2
    const options = { maxEntries: 100, maxBytes: cap, now: () => 0 }
    const memory = new MemoryCacheStore(options)
    const client = new FakeRedis()
    const redis = new RedisCacheStore(client, options)

    for (const key of keys) {
      await memory.set(entry(key))
      await redis.set(entry(key))
    }

    expect(redis.stats()).toMatchObject({
      entries: memory.stats().entries,
      bytes: memory.stats().bytes,
      evictions: memory.stats().evictions,
    })
    expect(await survivors(memory, keys)).toEqual(await survivors(redis, keys))
  })

  it('reports real entries and bytes, equal to the injected client contents', async () => {
    const client = new FakeRedis()
    const redis = new RedisCacheStore(client, { now: () => 0 })
    await redis.set(entry('a'))
    await redis.set(entry('b'))

    const stats = redis.stats()
    expect(stats.entries).toBe(2)
    expect(stats.entries).toBe(client.values.size)
    expect(stats.bytes).toBe(measured(entry('a')) + measured(entry('b')))
    expect(stats.bytes).toBeGreaterThan(0)
  })

  it('prunes the namespace index when an entry expires', async () => {
    let now = 0
    const client = new FakeRedis()
    const redis = new RedisCacheStore(client, { now: () => now })
    await redis.set(entry('a', 'acme', 1_000))
    expect(await client.smembers('aifudogs:cache:ns:acme')).toEqual(['a'])

    now = 1_000
    expect(await redis.get('a')).toBeUndefined()
    expect(await client.smembers('aifudogs:cache:ns:acme')).toEqual([])
    expect(redis.stats()).toMatchObject({ entries: 0, bytes: 0 })
  })
})
