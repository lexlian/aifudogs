// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditCheckpointError,
  CHECKPOINT_VERSION,
  GENESIS_HASH,
  parseCheckpoint,
  publishCheckpoint,
  verifyAgainstCheckpoint,
  verifyCheckpointLog,
} from '@aifudogs/gateway-audit'
import type { AuditCheckpoint } from '@aifudogs/gateway-audit'
import {
  CheckpointKeyring,
  Ed25519Signer,
  Ed25519Verifier,
  generateEd25519KeyPair,
} from '@aifudogs/gateway-audit'
import { START, event, fixedClock } from './helpers.ts'

/**
 * / D58: the checkpoint carries the expected head; truncation is
 * detected against it, and the record's lifecycle fields are part of the
 * signed payload.
 */

function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

const KEYS = generateEd25519KeyPair()
const SIGNER = new Ed25519Signer({ privateKey: KEYS.privateKeyPem, kid: 'audit-test' })
const VERIFIER = new Ed25519Verifier({ publicKey: KEYS.publicKeyPem, kid: 'audit-test' })

function publish(
  chain: AuditChain,
  options: Partial<Parameters<typeof publishCheckpoint>[0]> = {},
): AuditCheckpoint {
  return publishCheckpoint({
    chainId: 'ledger-a',
    ledgerId: 'dp-1',
    head: chain.head()!,
    at: new Date(START),
    ...options,
  })
}

describe('head checkpoints', () => {
  it('publishes the versioned record and its lifecycle fields', () => {
    const chain = chainOf('one', 'two')
    const head = chain.head()
    expect(head).not.toBeNull()

    const checkpoint = publish(chain)

    expect(checkpoint.version).toBe(CHECKPOINT_VERSION)
    expect(checkpoint.chainId).toBe('ledger-a')
    expect(checkpoint.ledgerId).toBe('dp-1')
    expect(checkpoint.genesis).toBe(GENESIS_HASH)
    expect(checkpoint.seq).toBe(2)
    expect(checkpoint.records).toBe(2)
    expect(checkpoint.hash).toBe(head?.hash)
    expect(checkpoint.at).toBe('2026-11-11T00:00:00.000Z')
    expect(checkpoint.prev).toBeUndefined()
    expect(checkpoint.signature).toBeUndefined()
  })

  it('records the previous checkpoint and refuses a non-decreasing one', () => {
    const chain = chainOf('one', 'two', 'three')
    const checkpoint = publish(chain, { prev: { seq: 1, hash: chain.records()[0]!.hash } })
    expect(checkpoint.prev).toEqual({ seq: 1, hash: chain.records()[0]!.hash })

    expect(() => publish(chain, { prev: { seq: 3, hash: chain.records()[2]!.hash } }))
      .toThrow(AuditCheckpointError)
  })

  it('verifies a full chain against its checkpoint', () => {
    const chain = chainOf('one', 'two', 'three')
    const checkpoint = publish(chain)

    const result = verifyAgainstCheckpoint(chain.records(), checkpoint)

    expect(result.valid).toBe(true)
    expect(result.checked).toBe(3)
  })

  it('detects a truncated tail against the checkpoint', () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const checkpoint = publish(chain)

    const result = verifyAgainstCheckpoint(chain.records().slice(0, 3), checkpoint)

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(4)
    expect(result.reason).toBe('tail-truncated')
  })

  it('accepts growth past the checkpoint', () => {
    const chain = chainOf('one', 'two', 'three')
    const checkpoint = publish(chain, {
      head: { seq: 2, hash: chain.records()[1]!.hash },
    })

    expect(verifyAgainstCheckpoint(chain.records(), checkpoint).valid).toBe(true)
  })

  it('signs the canonical checkpoint payload with Ed25519', () => {
    const chain = chainOf('one')
    const checkpoint = publish(chain, { signer: SIGNER })

    expect(checkpoint.alg).toBe('Ed25519')
    expect(checkpoint.kid).toBe('audit-test')
    expect(checkpoint.signature).toBeDefined()
    expect(verifyAgainstCheckpoint(chain.records(), checkpoint, { verifier: VERIFIER }).valid).toBe(true)
  })

  it('detects a tampered signature instead of passing it', () => {
    const chain = chainOf('one')
    const checkpoint = publish(chain, { signer: SIGNER })
    const tampered: AuditCheckpoint = { ...checkpoint, hash: 'f'.repeat(64) }

    const result = verifyAgainstCheckpoint(chain.records(), tampered, { verifier: VERIFIER })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('checkpoint-signature')
    expect(result.brokenAt).toBe(1)
  })

  it('covers prev, genesis, kid and records in the signature', () => {
    const chain = chainOf('one', 'two')
    const checkpoint = publish(chain, {
      signer: SIGNER,
      prev: { seq: 1, hash: chain.records()[0]!.hash },
    })

    const mutations: Array<Partial<AuditCheckpoint>> = [
      { prev: { seq: 0, hash: GENESIS_HASH } },
      { genesis: 'a'.repeat(64) },
      { kid: 'another-key' },
      { records: 1 },
      { ledgerId: 'dp-2' },
    ]
    for (const mutation of mutations) {
      const result = verifyAgainstCheckpoint(chain.records(), { ...checkpoint, ...mutation }, { verifier: VERIFIER })
      expect(result.reason, JSON.stringify(mutation)).toBe('checkpoint-signature')
    }
  })

  it('throws when a signed checkpoint is checked without a verifier (AP8)', () => {
    const chain = chainOf('one')
    const checkpoint = publish(chain, { signer: SIGNER })

    expect(() => verifyAgainstCheckpoint(chain.records(), checkpoint)).toThrow(AuditCheckpointError)
  })

  it('refuses a signed checkpoint with no key identity', () => {
    const chain = chainOf('one')
    const anonymous = { sign: (canonical: string) => `sig:${canonical.length}` }

    expect(() => publish(chain, { signer: anonymous })).toThrow(AuditCheckpointError)
  })

  it('refuses a record count that disagrees with the head', () => {
    const chain = chainOf('one', 'two')

    expect(() => publish(chain, { records: 1 })).toThrow(AuditCheckpointError)
  })
})

describe('the checkpoint anchor log (D58)', () => {
  it('accepts an increasing log whose prevs link', () => {
    const chain = chainOf('one', 'two', 'three')
    const first = publish(chain, { head: { seq: 1, hash: chain.records()[0]!.hash } })
    const second = publish(chain, {
      head: { seq: 2, hash: chain.records()[1]!.hash },
      prev: { seq: 1, hash: first.hash },
    })
    const third = publish(chain, { prev: { seq: 2, hash: second.hash } })

    const result = verifyCheckpointLog([first, second, third])

    expect(result.valid).toBe(true)
    expect(result.checked).toBe(3)
    expect(result.head).toEqual({ seq: 3, hash: chain.head()!.hash })
  })

  it('detects an anchor rollback — an older checkpoint after a newer one', () => {
    const chain = chainOf('one', 'two')
    const newer = publish(chain)
    const older = publish(chain, { head: { seq: 1, hash: chain.records()[0]!.hash } })

    const result = verifyCheckpointLog([newer, older])

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('checkpoint-rollback')
    expect(result.checked).toBe(1)
  })

  it('detects a missing prev link', () => {
    const chain = chainOf('one', 'two')
    const first = publish(chain, { head: { seq: 1, hash: chain.records()[0]!.hash } })
    const second = publish(chain)

    const result = verifyCheckpointLog([first, second])

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('checkpoint-prev')
  })

  it('detects a silent chain reset', () => {
    const chain = chainOf('one', 'two')
    const first = publish(chain, { head: { seq: 1, hash: chain.records()[0]!.hash } })
    const reset = publish(chain, {
      genesis: 'b'.repeat(64),
      prev: { seq: 1, hash: first.hash },
    })

    const result = verifyCheckpointLog([first, reset])

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('checkpoint-genesis')
  })
})

describe('parsing a stored checkpoint (AP8)', () => {
  it('round-trips a signed checkpoint', () => {
    const chain = chainOf('one', 'two')
    const checkpoint = publish(chain, { signer: SIGNER })

    expect(parseCheckpoint(JSON.parse(JSON.stringify(checkpoint)))).toEqual(checkpoint)
  })

  it('rejects the malformed shapes verification depends on', () => {
    const chain = chainOf('one', 'two')
    const good = publish(chain, { signer: SIGNER })
    const cases: Array<[string, unknown]> = [
      ['a non-object', 42],
      ['a wrong version', { ...good, version: 2 }],
      ['a record count that disagrees', { ...good, records: 1 }],
      ['a bad hash', { ...good, hash: 'nope' }],
      ['a signature with no kid', { ...good, kid: undefined }],
      ['a kid with no signature', { ...good, signature: undefined }],
      ['a prev that is not below the head', { ...good, prev: { seq: 2, hash: good.hash } }],
      ['a missing ledgerId', { ...good, ledgerId: '' }],
    ]
    for (const [label, value] of cases) {
      expect(() => parseCheckpoint(value), label).toThrow(AuditCheckpointError)
    }
  })

  it('accepts an unsigned local checkpoint', () => {
    const chain = chainOf('one')
    const checkpoint = publish(chain)
    expect(parseCheckpoint(checkpoint)).toEqual(checkpoint)
  })
})

describe('the trusted-key keyring (D58)', () => {
  it('selects the key the checkpoint names', () => {
    const keyring = new CheckpointKeyring({ keys: [{ kid: 'audit-test', publicKey: KEYS.publicKeyPem }] })
    const chain = chainOf('one')
    const checkpoint = publish(chain, { signer: SIGNER })

    expect(keyring.kids).toEqual(['audit-test'])
    expect(keyring.verifierFor('audit-test')).toBeDefined()
    expect(keyring.verifierFor('unknown')).toBeUndefined()
    expect(verifyAgainstCheckpoint(chain.records(), checkpoint, { verifier: keyring }).valid).toBe(true)
  })

  it('refuses an unknown kid rather than trusting it', () => {
    const other = generateEd25519KeyPair()
    const otherSigner = new Ed25519Signer({ privateKey: other.privateKeyPem, kid: 'rogue' })
    const keyring = new CheckpointKeyring({ keys: [{ kid: 'audit-test', publicKey: KEYS.publicKeyPem }] })
    const chain = chainOf('one')
    const checkpoint = publish(chain, { signer: otherSigner })

    const result = verifyAgainstCheckpoint(chain.records(), checkpoint, { verifier: keyring })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('checkpoint-signature')
  })

  it('rejects a key that is not pinned out of band', () => {
    const pinned = new CheckpointKeyring({
      keys: [{ kid: 'audit-test', publicKey: KEYS.publicKeyPem }],
      pinnedFingerprints: [new Ed25519Verifier({ publicKey: KEYS.publicKeyPem, kid: 'audit-test' }).fingerprint],
    })
    expect(pinned.kids).toEqual(['audit-test'])

    expect(() => new CheckpointKeyring({
      keys: [{ kid: 'audit-test', publicKey: KEYS.publicKeyPem }],
      pinnedFingerprints: ['sha256:0000'],
    })).toThrow()
  })

  it('rejects duplicate key identities', () => {
    expect(() => new CheckpointKeyring({
      keys: [
        { kid: 'audit-test', publicKey: KEYS.publicKeyPem },
        { kid: 'audit-test', publicKey: generateEd25519KeyPair().publicKeyPem },
      ],
    })).toThrow()
  })
})
