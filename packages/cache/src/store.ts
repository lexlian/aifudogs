// SPDX-License-Identifier: Apache-2.0
/**
 * The L1 response-cache store (D-C5).
 *
 * The seam exists so the single binary and a multi-instance deployment share
 * one contract: an in-process LRU is the default, Redis is the shared tier, and
 * neither one is allowed to make a request wait. Every method is fail-open at
 * the call site — a store outage is a miss, never a 5xx.
 *
 * An entry holds the **canonical** `StreamChunk[]`, not rendered bytes, so one
 * entry answers a streamed and a non-streamed request. That is what keeps the
 * two response renderers from needing two caches.
 *
 * The cap, TTL and size rules below are shared by both implementations: one
 * editable place decides what "bounded" means, so a store swap cannot silently
 * drop a cap or invent an accounting number.
 */

import type { StreamChunk, TokenUsage } from '@aifudogs/gateway-core'

/** One stored response. */
export interface CacheEntry {
  /** The key that produced it (also the storage key). */
  readonly key: string
  /** The tenant namespace, so a purge needs no key index. */
  readonly namespace: string
  /** When it was stored, epoch milliseconds. */
  readonly storedAt: number
  /** When it expires, epoch milliseconds. */
  readonly expiresAt: number
  /** Approximate size in bytes, for the LRU's byte cap. */
  readonly bytes: number
  /** The model the caller asked for. */
  readonly model: string
  /** The provider that served it. */
  readonly provider: string
  /** The model that actually served it. */
  readonly servedModel: string
  /** The deployment target, when the registry named one. */
  readonly targetId?: string
  /** The canonical response. */
  readonly chunks: readonly StreamChunk[]
  /** The provider's usage block at store time. */
  readonly usage?: TokenUsage
}

/** Counters a console can read without inventing numbers. */
export interface CacheStats {
  readonly hits: number
  readonly misses: number
  readonly stores: number
  readonly evictions: number
  readonly entries: number
  readonly bytes: number
}

/** The store contract. */
export interface CacheStore {
  /** Read an entry; an expired entry is a miss. */
  get(key: string): Promise<CacheEntry | undefined>
  /** Write an entry, replacing any entry under the key. */
  set(entry: CacheEntry): Promise<void>
  /** Remove every entry under a tenant namespace. */
  deleteNamespace(namespace: string): Promise<number>
  /** The current counters. */
  stats(): CacheStats
}

/** The resolved caps both stores are built with. */
export interface CacheCapLimits {
  /** The entry bound; the least recently used entry is evicted past it. */
  readonly maxEntries: number
  /** The byte bound across all entries. */
  readonly maxBytes: number
}

/** A default cap, used when the deployment does not set one. */
export const DEFAULT_CACHE_MAX_ENTRIES = 1_000
export const DEFAULT_CACHE_MAX_BYTES = 64 * 1_024 * 1_024

/** Resolve the raw cap options once, with one floor rule for both stores. */
export function resolveCaps(options: { readonly maxEntries?: number; readonly maxBytes?: number }): CacheCapLimits {
  return {
    maxEntries: Math.max(1, options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES),
    maxBytes: Math.max(1, options.maxBytes ?? DEFAULT_CACHE_MAX_BYTES),
  }
}

/** The options a memory store takes. */
export interface MemoryCacheStoreOptions {
  /** The entry bound; the least recently used entry is evicted past it. */
  readonly maxEntries?: number
  /** The byte bound across all entries. */
  readonly maxBytes?: number
  /** The clock, injectable for tests. */
  readonly now?: () => number
}

/**
 * Serialize an entry's approximate size — the one measure both stores use.
 * A circular payload cannot serialize; the declared size is the fallback.
 */
export function sizeOf(entry: CacheEntry): number {
  try {
    return Buffer.byteLength(JSON.stringify(entry), 'utf8')
  } catch {
    return entry.bytes
  }
}

/** The one expiry truth: exact milliseconds, shared by both stores. */
export function isExpired(entry: Pick<CacheEntry, 'expiresAt'>, now: number): boolean {
  return entry.expiresAt <= now
}

/**
 * The Redis `SETEX` lifetime, derived from the same `expiresAt` truth the
 * memory store compares in exact milliseconds. We round **up** to whole
 * seconds so a still-live entry never expires a fraction early, and clamp to
 * at least one second because `SETEX` rejects a non-positive expiry.
 */
export function ttlSeconds(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / 1_000))
}

/** What enforcing the caps did to an insertion-ordered LRU index. */
export interface CapResult {
  /** The byte total after eviction. */
  readonly bytes: number
  /** The victims, oldest first; a backing store must delete these too. */
  readonly evicted: readonly CacheEntry[]
}

/**
 * Evict least-recently-used entries until an ordered index is within both
 * bounds. `order` is a `Map` whose insertion order is oldest → youngest. One
 * rule, one home: both stores call this and act on the same victims.
 */
export function enforceCaps(
  order: Map<string, CacheEntry>,
  bytes: number,
  caps: CacheCapLimits,
): CapResult {
  const evicted: CacheEntry[] = []
  while (order.size > caps.maxEntries || bytes > caps.maxBytes) {
    const oldest = order.keys().next()
    if (oldest.done === true) break
    const victim = order.get(oldest.value)
    order.delete(oldest.value)
    if (victim !== undefined) {
      bytes -= victim.bytes
      evicted.push(victim)
    }
  }
  return { bytes, evicted }
}

/** Move a key to the young end of an LRU index; returns the entry. */
export function touchLru(order: Map<string, CacheEntry>, key: string): CacheEntry | undefined {
  const entry = order.get(key)
  if (entry === undefined) return undefined
  order.delete(key)
  order.set(key, entry)
  return entry
}

/**
 * The in-process LRU.
 *
 * A `Map` keeps insertion order, so a read deletes and re-inserts to move the
 * entry to the young end and the oldest key is the first one. The clock is
 * injectable because a TTL test that sleeps is a slow test.
 */
export class MemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly caps: CacheCapLimits
  private readonly clock: () => number
  private hits = 0
  private misses = 0
  private stores = 0
  private evictions = 0
  private bytes = 0

  constructor(options: MemoryCacheStoreOptions = {}) {
    this.caps = resolveCaps(options)
    this.clock = options.now ?? Date.now
  }

  get(key: string): Promise<CacheEntry | undefined> {
    const entry = this.entries.get(key)
    if (entry === undefined) {
      this.misses++
      return Promise.resolve(undefined)
    }
    if (isExpired(entry, this.clock())) {
      this.entries.delete(key)
      this.bytes -= entry.bytes
      this.evictions++
      this.misses++
      return Promise.resolve(undefined)
    }
    touchLru(this.entries, key)
    this.hits++
    return Promise.resolve(entry)
  }

  set(entry: CacheEntry): Promise<void> {
    const measured = sizeOf(entry)
    const stored: CacheEntry = { ...entry, bytes: measured }
    const previous = this.entries.get(entry.key)
    if (previous !== undefined) {
      this.entries.delete(entry.key)
      this.bytes -= previous.bytes
    }
    this.entries.set(entry.key, stored)
    this.bytes += measured
    this.stores++
    const result = enforceCaps(this.entries, this.bytes, this.caps)
    this.bytes = result.bytes
    this.evictions += result.evicted.length
    return Promise.resolve()
  }

  deleteNamespace(namespace: string): Promise<number> {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.namespace !== namespace) continue
      this.entries.delete(key)
      this.bytes -= entry.bytes
      removed++
    }
    // A purge is a removal on both stores, so it moves `evictions` identically.
    this.evictions += removed
    return Promise.resolve(removed)
  }

  stats(): CacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      stores: this.stores,
      evictions: this.evictions,
      entries: this.entries.size,
      bytes: this.bytes,
    }
  }
}

/**
 * The Redis surface the shared store needs, injected like every other client.
 *
 * The write with a TTL is `SETEX`, never `SET` with an options object: the
 * object form is node-redis v4 only, and the product injects **ioredis**
 * (`cli/src/serve.ts`). ioredis reads a third `SET` argument as a literal
 * command argument, so `set(key, value, { ex })` reaches the wire as
 * `SET key value [object Object]` and every write fails with a syntax error.
 */
export interface RedisCacheLike {
  /** Read a string value, or `null` when absent. */
  get(key: string): Promise<string | null>
  /** Write a string value that expires after `seconds`. */
  setex(key: string, seconds: number, value: string): Promise<unknown>
  /** Remove keys; resolves to how many were removed. */
  del(...keys: string[]): Promise<number>
  /** Add members to a set. */
  sadd(key: string, ...members: string[]): Promise<number>
  /** Read a set's members. */
  smembers(key: string): Promise<string[]>
}

/** The key prefix the shared store owns. */
const ENTRY_PREFIX = 'aifudogs:cache:entry:'
const NAMESPACE_PREFIX = 'aifudogs:cache:ns:'

/** The options the shared store takes. */
export interface RedisCacheStoreOptions {
  /** The entry bound; the least recently used entry is evicted past it. */
  readonly maxEntries?: number
  /** The byte bound across all entries. */
  readonly maxBytes?: number
  /** The clock, injectable for tests. */
  readonly now?: () => number
}

/**
 * The shared store.
 *
 * The namespace index is a Redis set, because a purge must not require a scan
 * over the whole keyspace: `KEYS` blocks a server and `SCAN` is a paging
 * protocol this store does not need. An insertion-ordered in-process index
 * holds the same caps as the memory store, so an entry the store writes is
 * also the entry it can bound and count — no cap is silently delegated to a
 * Redis `maxmemory-policy` the gateway does not control.
 */
export class RedisCacheStore implements CacheStore {
  private readonly client: RedisCacheLike
  private readonly clock: () => number
  private readonly caps: CacheCapLimits
  /** Insertion order is LRU; the values are the entries this store wrote. */
  private readonly entries = new Map<string, CacheEntry>()
  private hits = 0
  private misses = 0
  private stores = 0
  private evictions = 0
  private bytes = 0

  constructor(client: RedisCacheLike, options: RedisCacheStoreOptions = {}) {
    this.client = client
    this.clock = options.now ?? Date.now
    this.caps = resolveCaps(options)
  }

  async get(key: string): Promise<CacheEntry | undefined> {
    const raw = await this.client.get(`${ENTRY_PREFIX}${key}`)
    if (raw === null) {
      // Reconcile a key evicted elsewhere without letting it consume a cap.
      this.forget(key)
      this.misses++
      return undefined
    }
    const entry = JSON.parse(raw) as CacheEntry
    if (isExpired(entry, this.clock())) {
      await this.client.del(`${ENTRY_PREFIX}${key}`)
      await this.unindex(entry.namespace, key)
      this.forget(key)
      this.evictions++
      this.misses++
      return undefined
    }
    // A read moves the entry to the young end on the shared store too.
    if (this.entries.has(key)) touchLru(this.entries, key)
    else {
      const measured = sizeOf(entry)
      this.entries.set(key, { ...entry, bytes: measured })
      this.bytes += measured
      const result = enforceCaps(this.entries, this.bytes, this.caps)
      this.bytes = result.bytes
      await this.dropVictims(result.evicted)
    }
    this.hits++
    return entry
  }

  async set(entry: CacheEntry): Promise<void> {
    const measured = sizeOf(entry)
    const stored: CacheEntry = { ...entry, bytes: measured }
    const ttl = ttlSeconds(stored.expiresAt, this.clock())
    await this.client.setex(`${ENTRY_PREFIX}${entry.key}`, ttl, JSON.stringify(stored))
    await this.client.sadd(`${NAMESPACE_PREFIX}${entry.namespace}`, entry.key)

    const previous = this.entries.get(entry.key)
    if (previous !== undefined) {
      this.entries.delete(entry.key)
      this.bytes -= previous.bytes
    }
    this.entries.set(entry.key, stored)
    this.bytes += measured
    this.stores++
    const result = enforceCaps(this.entries, this.bytes, this.caps)
    this.bytes = result.bytes
    await this.dropVictims(result.evicted)
  }

  async deleteNamespace(namespace: string): Promise<number> {
    const indexKey = `${NAMESPACE_PREFIX}${namespace}`
    const keys = await this.client.smembers(indexKey)
    if (keys.length === 0) return 0
    const removed = await this.client.del(...keys.map(key => `${ENTRY_PREFIX}${key}`), indexKey)
    for (const key of keys) this.forget(key)
    // `removed` counts the index key too; entries and evictions both exclude it.
    const entriesRemoved = Math.max(0, removed - 1)
    this.evictions += entriesRemoved
    return entriesRemoved
  }

  stats(): CacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      stores: this.stores,
      evictions: this.evictions,
      entries: this.entries.size,
      bytes: this.bytes,
    }
  }

  /** Delete cap victims from Redis and their namespace sets. */
  private async dropVictims(victims: readonly CacheEntry[]): Promise<void> {
    for (const victim of victims) {
      await this.client.del(`${ENTRY_PREFIX}${victim.key}`)
      await this.unindex(victim.namespace, victim.key)
      this.evictions++
    }
  }

  /** Remove an entry from the local LRU index and its byte total. */
  private forget(key: string): void {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    this.entries.delete(key)
    this.bytes -= entry.bytes
  }

  /**
   * Prune one key from its namespace set on expiry or eviction. The injected
   * client has no `SREM`, so rebuild the small index set with the commands it
   * already exposes; a stale member would make a later purge delete a key
   * another namespace no longer owns.
   */
  private async unindex(namespace: string, key: string): Promise<void> {
    const indexKey = `${NAMESPACE_PREFIX}${namespace}`
    const members = await this.client.smembers(indexKey)
    if (members.length === 0) return
    const remaining = members.filter(member => member !== key)
    if (remaining.length === members.length) return
    await this.client.del(indexKey)
    if (remaining.length > 0) await this.client.sadd(indexKey, ...remaining)
  }
}
