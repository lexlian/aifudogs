// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  Argon2idHasher,
  VirtualKeyStore,
  constantTimeEqualHex,
} from '@aifudogs/gateway-identity'

/**
 * The key store's lifecycle edges: a digest comparison that must fail closed
 * on a malformed or empty pair, rotation of a key that does not exist or is
 * revoked, the immediate cutover of a zero-length overlap, and a store
 * rebuilt from a persisted document.
 */

const hasher = new Argon2idHasher({ memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 })

/** A deterministic clock. */
function clock(start = '2026-11-10T00:00:00.000Z') {
  let now = new Date(start).getTime()
  return {
    now: () => new Date(now),
    advance(ms: number): void {
      now += ms
    },
  }
}

describe('the constant-time digest comparison', () => {
  it('reports equal digests as equal and refuses a length mismatch', () => {
    expect(constantTimeEqualHex('aabbcc', 'aabbcc')).toBe(true)
    expect(constantTimeEqualHex('aabbcc', 'aabb')).toBe(false)
    expect(constantTimeEqualHex('aabbcc', 'ddeeff')).toBe(false)
  })

  it('refuses an empty pair rather than comparing nothing', () => {
    expect(constantTimeEqualHex('', '')).toBe(false)
  })
})

describe('rotating a key', () => {
  it('refuses a key the store does not hold', async () => {
    const store = new VirtualKeyStore({ hasher })
    await expect(store.rotate('missing')).rejects.toThrow(/does not exist/)
  })

  it('refuses to rotate a revoked key', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    store.revoke(issued.record.id)
    await expect(store.rotate(issued.record.id)).rejects.toThrow(/is revoked/)
  })

  it('cuts the previous secret over immediately when no overlap is asked for', async () => {
    const time = clock()
    const store = new VirtualKeyStore({ hasher, now: time.now })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    const rotated = await store.rotate(issued.record.id)
    expect(await store.verify(issued.plaintext)).toBeUndefined()
    expect(await store.verify(rotated.plaintext)).toBeDefined()
  })

  it('keeps the first predecessor expiry when the key is rotated again', async () => {
    const time = clock()
    const store = new VirtualKeyStore({ hasher, now: time.now })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    const first = await store.rotate(issued.record.id, { overlapMs: 60_000 })
    const firstExpiry = first.record.secrets[0]?.expiresAt
    expect(firstExpiry).toBe('2026-11-10T00:01:00.000Z')

    time.advance(1_000)
    const second = await store.rotate(issued.record.id)
    // The already-expiring predecessor keeps its own window; only the secret
    // without an expiry gets the new one.
    expect(second.record.secrets[0]?.expiresAt).toBe(firstExpiry)
    expect(second.record.secrets[1]?.expiresAt).toBe('2026-11-10T00:00:01.000Z')
  })
})

describe('revoking a key', () => {
  it('refuses a key the store does not hold', () => {
    const store = new VirtualKeyStore({ hasher })
    expect(() => store.revoke('missing')).toThrow(/does not exist/)
  })
})

describe('rebuilding a store from a document', () => {
  it('starts empty for a document that is not an object', () => {
    expect(VirtualKeyStore.fromJSON(null).records).toEqual([])
    expect(VirtualKeyStore.fromJSON('keys').records).toEqual([])
  })

  it('starts empty for a document with no keys array', () => {
    expect(VirtualKeyStore.fromJSON({}).records).toEqual([])
    expect(VirtualKeyStore.fromJSON({ keys: 'not-a-list' }).records).toEqual([])
  })

  it('loads the records and keeps the injected hasher', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    const restored = VirtualKeyStore.fromJSON(store.toJSON(), { hasher })
    expect(restored.records.map(record => record.id)).toEqual([issued.record.id])
    // The hasher is the injected one, so the restored store still verifies.
    expect(await restored.verify(issued.plaintext)).toMatchObject({ keyId: issued.record.id })
  })
})

describe('the verified-key cache', () => {
  /** A hasher that counts derivations, so the test asserts cost, not timing. */
  function counting(): { derive: () => number; hasher: { salt(): string; derive(secret: string, salt: string): Promise<string> } } {
    let derivations = 0
    return {
      derive: () => derivations,
      hasher: {
        salt: () => hasher.salt(),
        async derive(secret: string, salt: string): Promise<string> {
          derivations += 1
          return hasher.derive(secret, salt)
        },
      },
    }
  }

  it('is off by default: every verification derives', async () => {
    const counter = counting()
    const store = new VirtualKeyStore({ hasher: counter.hasher })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    const before = counter.derive()
    expect(await store.verify(issued.plaintext)).toBeDefined()
    expect(await store.verify(issued.plaintext)).toBeDefined()
    expect(counter.derive() - before).toBe(2)
  })

  it('turns a repeated verification into one HMAC', async () => {
    const counter = counting()
    const store = new VirtualKeyStore({ hasher: counter.hasher, cache: {} })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    const before = counter.derive()
    expect(await store.verify(issued.plaintext)).toBeDefined()
    expect(await store.verify(issued.plaintext)).toBeDefined()
    expect(counter.derive() - before).toBe(1)
  })

  it('does not resurrect a rotated, revoked or expired entry', async () => {
    const counter = counting()
    const time = clock()
    const store = new VirtualKeyStore({ hasher: counter.hasher, now: time.now, cache: { ttlMs: 1_000 } })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    expect(await store.verify(issued.plaintext)).toBeDefined()

    const rotated = await store.rotate(issued.record.id, { overlapMs: 60_000 })
    expect(await store.verify(issued.plaintext)).toBeDefined()
    expect(await store.verify(rotated.plaintext)).toBeDefined()

    store.revoke(issued.record.id)
    expect(await store.verify(rotated.plaintext)).toBeUndefined()

    const fresh = new VirtualKeyStore({ hasher: counter.hasher, now: time.now, cache: { ttlMs: 1_000 } })
    const other = await fresh.issue({ name: 'ci', orgId: 'acme' })
    expect(await fresh.verify(other.plaintext)).toBeDefined()
    time.advance(1_001)
    const before = counter.derive()
    expect(await fresh.verify(other.plaintext)).toBeDefined()
    expect(counter.derive()).toBe(before + 1)
  })
})

