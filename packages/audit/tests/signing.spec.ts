// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  AuditSigningError,
  Ed25519Signer,
  Ed25519Verifier,
  generateEd25519KeyPair,
  publicKeyFingerprint,
} from '@aifudogs/gateway-audit'

/** D58: Ed25519 is dependency-free on `node:crypto`; provenance is checked, not assumed. */

const ALICE = generateEd25519KeyPair()
const BOB = generateEd25519KeyPair()

describe('Ed25519 checkpoint signing (D58)', () => {
  it('signs and verifies a canonical payload with the same key', () => {
    const signer = new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: 'alice' })
    const verifier = new Ed25519Verifier({ publicKey: ALICE.publicKeyPem, kid: 'alice' })
    const payload = '{"a":1,"b":"two"}'

    const signature = signer.sign(payload)

    expect(signer.alg).toBe('Ed25519')
    expect(signer.kid).toBe('alice')
    expect(verifier.verify(payload, signature)).toBe(true)
  })

  it('refuses another key, a tampered payload, and a malformed signature', () => {
    const signer = new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: 'alice' })
    const bob = new Ed25519Verifier({ publicKey: BOB.publicKeyPem, kid: 'bob' })
    const alice = new Ed25519Verifier({ publicKey: ALICE.publicKeyPem, kid: 'alice' })
    const signature = signer.sign('{"a":1}')

    expect(bob.verify('{"a":1}', signature)).toBe(false)
    expect(alice.verify('{"a":2}', signature)).toBe(false)
    expect(alice.verify('{"a":1}', 'not base64')).toBe(false)
    expect(alice.verify('{"a":1}', '')).toBe(false)
  })

  it('refuses a key identity the verifier does not hold', () => {
    const signer = new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: 'alice' })
    const verifier = new Ed25519Verifier({ publicKey: ALICE.publicKeyPem, kid: 'alice' })

    expect(verifier.verify('payload', signer.sign('payload'), 'bob')).toBe(false)
    expect(verifier.verify('payload', signer.sign('payload'), 'alice')).toBe(true)
  })

  it('refuses a non-Ed25519 private key and a missing kid', () => {
    const publicKeyAsPrivate = ALICE.publicKeyPem

    expect(() => new Ed25519Signer({ privateKey: publicKeyAsPrivate, kid: 'x' })).toThrow(AuditSigningError)
    expect(() => new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: '' })).toThrow(AuditSigningError)
    expect(() => new Ed25519Verifier({ publicKey: ALICE.publicKeyPem, kid: '' })).toThrow(AuditSigningError)
  })

  it('produces a stable fingerprint per key', () => {
    const alice = publicKeyFingerprint(ALICE.publicKeyPem)
    const again = new Ed25519Verifier({ publicKey: ALICE.publicKeyPem, kid: 'alice' }).fingerprint

    expect(alice).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(again).toBe(alice)
    expect(publicKeyFingerprint(BOB.publicKeyPem)).not.toBe(alice)
  })
})
