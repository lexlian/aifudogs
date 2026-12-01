// SPDX-License-Identifier: Apache-2.0
/**
 * The shared L1 store against a real Redis (D-C5).
 *
 * The unit suite proves the store's behaviour against the memory LRU; this
 * proves the Redis implementation, where the namespace purge is a set index
 * rather than a map walk. It skips without `REDIS_URL`, like the other
 * Redis-backed suites in this repository.
 */

import { describe, expect, it } from 'vitest'
import { RedisCacheStore } from '../src/store.ts'
import type { CacheEntry } from '../src/store.ts'

const redisUrl = process.env.REDIS_URL

/** A complete entry; the store only reads `key`, `namespace` and `expiresAt`. */
function entry(key: string, namespace: string): CacheEntry {
  return {
    key,
    namespace,
    storedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    bytes: 1,
    model: 'chat',
    provider: 'mock',
    servedModel: 'chat',
    chunks: [{ type: 'finish', reason: 'stop' }],
  }
}

describe('the Redis L1 store', () => {
  it.skipIf(redisUrl === undefined)('purges one namespace and leaves the others', async () => {
    const { Redis } = await import('ioredis')
    const client = new Redis(redisUrl!)
    // A unique namespace pair so a shared Redis is never disturbed.
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    const acme = `aifudogs_test_acme_${suffix}`
    const globex = `aifudogs_test_globex_${suffix}`
    try {
      const store = new RedisCacheStore(client as never)
      await store.set(entry('a', acme))
      await store.set(entry('b', acme))
      await store.set(entry('c', globex))

      expect(await store.get('a')).toBeDefined()
      // A hit is recorded, so the purge and a miss are distinguishable.
      expect(store.stats().hits).toBe(1)

      const removed = await store.deleteNamespace(acme)
      expect(removed).toBe(2)
      expect(await store.get('a')).toBeUndefined()
      expect(await store.get('c')).toBeDefined()

      // A second purge finds an empty index and reports zero.
      expect(await store.deleteNamespace(acme)).toBe(0)

      // Clean up the survivor so the shared server keeps no test keys.
      await store.deleteNamespace(globex)
    } finally {
      await client.quit()
    }
  }, 20_000)
})
