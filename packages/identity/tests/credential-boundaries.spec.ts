// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  Argon2idHasher,
  VirtualKeyStore,
  extractCredential,
  parseKey,
} from '@aifudogs/gateway-identity'

/**
 * Credential extraction and key lifecycle boundaries.
 *
 * The happy path is covered beside the identity service's own tests; these are
 * the edges an attacker or a broken client actually sends: an empty scheme, a
 * non-Bearer scheme, both headers at once, a duplicate header, a key presented
 * under the wrong environment, and a predecessor secret on both sides of its
 * overlap expiry.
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

describe('credential extraction at the edges', () => {
  it('accepts the scheme case-insensitively and tolerates whitespace', () => {
    expect(extractCredential({ authorization: 'bearer jwt' })).toEqual({ family: 'oidc', token: 'jwt' })
    expect(extractCredential({ authorization: 'Bearer    jwt' })).toEqual({ family: 'oidc', token: 'jwt' })
    expect(extractCredential({ authorization: 'BEARER jwt' })).toEqual({ family: 'oidc', token: 'jwt' })
  })

  it('refuses an empty scheme instead of inventing a credential', () => {
    expect(extractCredential({ authorization: 'Bearer' })).toBeUndefined()
    expect(extractCredential({ authorization: 'Bearer ' })).toBeUndefined()
    expect(extractCredential({ authorization: '' })).toBeUndefined()
    expect(extractCredential({ 'x-api-key': '' })).toBeUndefined()
  })

  it('does not treat a non-Bearer scheme as anonymous, but does not mint a key either', () => {
    // `Basic …` reaches the OIDC verifier as an opaque token: it fails there,
    // which is a 401 — never a family the gateway invented.
    expect(extractCredential({ authorization: 'Basic dXNlcjpwYXNz' }))
      .toEqual({ family: 'oidc', token: 'Basic dXNlcjpwYXNz' })
  })

  it('prefers x-api-key, and ignores one that is not a virtual key', () => {
    expect(extractCredential({
      'x-api-key': 'sk-gw-live-abc.def',
      authorization: 'Bearer jwt',
    })).toEqual({ family: 'virtual_key', presented: 'sk-gw-live-abc.def' })

    // A malformed x-api-key does not shadow a usable Authorization header.
    expect(extractCredential({
      'x-api-key': 'not-a-key',
      authorization: 'Bearer jwt',
    })).toEqual({ family: 'oidc', token: 'jwt' })
  })

  it('uses the first value of a repeated header', () => {
    expect(extractCredential({ authorization: ['Bearer first', 'Bearer second'] }))
      .toEqual({ family: 'oidc', token: 'first' })
    expect(extractCredential({ 'x-api-key': ['sk-gw-live-a.b', 'sk-gw-live-c.d'] }))
      .toEqual({ family: 'virtual_key', presented: 'sk-gw-live-a.b' })
  })

  it('ignores a declared family without a token', () => {
    expect(extractCredential({ 'x-aifudogs-credential-family': 'service_account' })).toBeUndefined()
  })

  it('accepts only the service-account declaration; anything else is OIDC', () => {
    expect(extractCredential({
      authorization: 'Bearer jwt',
      'x-aifudogs-credential-family': 'service_account',
    })).toEqual({ family: 'service_account', token: 'jwt' })
    expect(extractCredential({
      authorization: 'Bearer jwt',
      'x-aifudogs-credential-family': 'virtual_key',
    })).toEqual({ family: 'oidc', token: 'jwt' })
  })
})

describe('the key a client presents', () => {
  it('refuses a plaintext that does not parse', async () => {
    const store = new VirtualKeyStore({ hasher })
    expect(parseKey('sk-gw-live')).toBeUndefined()
    expect(parseKey('sk-gw-live-id')).toBeUndefined()
    expect(parseKey('not-a-key')).toBeUndefined()
    expect(await store.verify('sk-gw-live-missing.secret')).toBeUndefined()
  })

  it('refuses a key presented under the wrong environment segment', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'live', orgId: 'acme', environment: 'live' })
    expect(await store.verify(issued.plaintext)).toBeDefined()
    // Same id and secret, but claiming the test environment: the record and the
    // presented segment must agree.
    expect(await store.verify(issued.plaintext.replace('sk-gw-live-', 'sk-gw-test-'))).toBeUndefined()
  })

  it('cuts the predecessor over at its expiry instant, and keeps it one millisecond before', async () => {
    const time = clock()
    const store = new VirtualKeyStore({ hasher, now: time.now })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    const rotated = await store.rotate(issued.record.id, { overlapMs: 60_000 })

    time.advance(59_999)
    expect(await store.verify(issued.plaintext)).toBeDefined()
    expect(await store.verify(rotated.plaintext)).toBeDefined()

    time.advance(1)
    expect(await store.verify(issued.plaintext)).toBeUndefined()
    expect(await store.verify(rotated.plaintext)).toBeDefined()
  })

  it('refuses a revoked key even while a predecessor window is open', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    await store.rotate(issued.record.id, { overlapMs: 60_000 })
    store.revoke(issued.record.id)
    expect(await store.verify(issued.plaintext)).toBeUndefined()
  })
})
