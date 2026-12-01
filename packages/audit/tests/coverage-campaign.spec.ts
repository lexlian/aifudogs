// SPDX-License-Identifier: Apache-2.0
/**
 * Coverage campaign 2026-11-19.
 *
 * Behavioural validation tests for the highest-risk uncovered branches: wire
 * shape guards, checkpoint/anchor refusals, control-map validation, redaction
 * policy validation and publisher option guards. Every case asserts a named
 * refusal — these are not assertion-free coverage calls.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditCheckpointError,
  AuditPublisher,
  AuditRecordError,
  AuditRedactionError,
  CheckpointKeyring,
  ControlMapError,
  Ed25519Signer,
  Ed25519Verifier,
  FileHighWaterMark,
  compileControlMap,
  keyringFromVerifyKeys,
  loadTrustedAnchor,
  generateEd25519KeyPair,
  parseCheckpoint,
  parseRecord,
  parseSignedControlMap,
  publishCheckpoint,
  redactText,
  redactionPolicyHash,
  trustedHeadFromCheckpoint,
  verifyChain,
  verifyControlMap,
} from '@aifudogs/gateway-audit'
import type {
  AuditCheckpoint,
  AuditRecord,
  ChainHead,
  ControlMapDocument,
  ControlMapVerifier,
  SignedControlMap,
} from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

function oneRecord(): AuditRecord {
  const chain = new AuditChain({ clock: fixedClock() })
  chain.append(event())
  return chain.records()[0]!
}

const BASE_RECORD = oneRecord()

function checkpoint(overrides: Partial<AuditCheckpoint> = {}): AuditCheckpoint {
  return {
    version: 1,
    chainId: 'chain-1',
    ledgerId: 'ledger-1',
    genesis: '0'.repeat(64),
    seq: 1,
    hash: HASH_A,
    at: '2026-11-19T00:00:00.000Z',
    records: 1,
    ...overrides,
  }
}

function document(): ControlMapDocument {
  return {
    version: 'rules-v1',
    rules: [{ rule: 'pii.email', clause: 'GDPR-17', verdict: 'VALID' }],
  }
}

describe('audit wire-shape guards', () => {
  const cases: readonly [string, unknown, string][] = [
    ['not an object', null, 'must be an object'],
    ['an array', [], 'must be an object'],
    ['zero seq', { seq: 0 }, 'positive integer'],
    ['fractional seq', { seq: 1.5 }, 'positive integer'],
    ['string seq', { seq: '1' }, 'positive integer'],
    ['bad timestamp', { seq: 1, at: 'not-a-date' }, 'ISO-8601'],
    ['bad mode', { seq: 1, at: '2026-11-19T00:00:00Z', mode: 'loud' }, 'must be metadata_only'],
    ['bad prev hash', { ...BASE_RECORD, prevHash: 'zz' }, 'prevHash'],
    ['bad hash', { ...BASE_RECORD, hash: 'xyz' }, '`hash`'],
    ['event not an object', { ...BASE_RECORD, event: null }, '`event`'],
  ]

  // Assert the error class plus a short, stable phrase — never the whole
  // message, whose field names and wording are free to change.
  it.each(cases)('parseRecord refuses %s', (_name, value, phrase) => {
    expect(() => parseRecord(value)).toThrow(AuditRecordError)
    expect(() => parseRecord(value)).toThrow(phrase)
  })

  it('refuses malformed optional event fields', () => {
    const base = oneRecord()
    const withBadTarget = { ...base, event: { ...base.event, target: 42 } }
    const withBadOutcome = { ...base, event: { ...base.event, outcome: 'maybe' } }
    const withBadMetadata = { ...base, event: { ...base.event, metadata: [] } }
    const withoutType = { ...base, event: { ...base.event, type: undefined } }

    expect(() => parseRecord(withBadTarget)).toThrow(AuditRecordError)
    expect(() => parseRecord(withBadTarget)).toThrow('event.target')
    expect(() => parseRecord(withBadOutcome)).toThrow(AuditRecordError)
    expect(() => parseRecord(withBadOutcome)).toThrow('event.outcome')
    expect(() => parseRecord(withBadMetadata)).toThrow(AuditRecordError)
    expect(() => parseRecord(withBadMetadata)).toThrow('event.metadata')
    expect(() => parseRecord(withoutType)).toThrow(AuditRecordError)
    expect(() => parseRecord(withoutType)).toThrow('event.type')
  })
})

describe('ChainWalk.step linkage refusals', () => {
  it('reports a broken predecessor link as previous-hash', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    chain.append(event({ requestId: 'req-1' }))
    chain.append(event({ requestId: 'req-2' }))
    const records = chain.records().map((record, index) =>
      index === 1 ? { ...record, prevHash: HASH_B } : record)
    expect(verifyChain(records)).toMatchObject({ valid: false, reason: 'previous-hash', brokenAt: 2 })
  })
})

describe('ChainWalk.finish expected-head refusals', () => {
  it('refuses an expected head older than the trusted prefix', () => {
    const result = verifyChain([], {
      start: { seq: 3, hash: HASH_A },
      expectedHead: { seq: 2, hash: HASH_A },
    })
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-rollback', brokenAt: 3 })
  })

  it('refuses a different hash at the trusted prefix sequence', () => {
    const result = verifyChain([], {
      start: { seq: 2, hash: HASH_A },
      expectedHead: { seq: 2, hash: HASH_B },
    })
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-mismatch', brokenAt: 2 })
  })

  it('refuses an expected zero head that is not genesis', () => {
    const result = verifyChain([], { expectedHead: { seq: 0, hash: HASH_B } })
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-mismatch', brokenAt: 1 })
  })
})

describe('stored checkpoint validation', () => {
  const cases: readonly [string, unknown, string][] = [
    ['not an object', null, 'must be an object'],
    ['wrong version', checkpoint({ version: 99 as 1 }), 'version 1'],
    ['empty chain id', checkpoint({ chainId: '' }), 'chainId'],
    ['bad genesis', checkpoint({ genesis: 'xyz' }), 'genesis'],
    ['zero seq', checkpoint({ seq: 0, records: 0 }), 'seq'],
    ['bad hash', checkpoint({ hash: 'xyz' }), '64 lowercase hex'],
    ['bad timestamp', checkpoint({ at: 'not-a-date' }), 'ISO-8601'],
    ['records mismatch', checkpoint({ records: 2 }), 'must equal'],
    ['empty signature', checkpoint({ signature: '' }), 'signature'],
    ['signed without alg', checkpoint({ signature: 'c2ln' }), 'must name its'],
    ['unsigned with kid', checkpoint({ kid: 'audit-1' }), 'must not carry'],
    ['prev not an object', checkpoint({ prev: 1 as unknown as ChainHead }), 'prev'],
    ['prev not lower', checkpoint({ prev: { seq: 1, hash: HASH_A } }), 'prev.seq'],
  ]

  it.each(cases)('parseCheckpoint refuses %s', (_name, value, phrase) => {
    expect(() => parseCheckpoint(value)).toThrow(AuditCheckpointError)
    expect(() => parseCheckpoint(value)).toThrow(phrase)
  })
})

describe('trusted head refusals', () => {
  const keys = generateEd25519KeyPair()
  const signer = new Ed25519Signer({ privateKey: keys.privateKeyPem, kid: 'audit-1' })
  const verifier: Ed25519Verifier = new Ed25519Verifier({ publicKey: keys.publicKeyPem, kid: 'audit-1' })

  it('refuses a missing anchor, an unsigned one and a signed one without a verifier', () => {
    expect(trustedHeadFromCheckpoint(undefined, { chainId: 'chain-1', ledgerId: 'ledger-1' }))
      .toMatchObject({ trusted: false, reason: 'no-anchor' })
    expect(trustedHeadFromCheckpoint(checkpoint(), { chainId: 'chain-1', ledgerId: 'ledger-1', verifier }))
      .toMatchObject({ trusted: false, reason: 'unsigned' })

    const signed = publishCheckpoint({
      chainId: 'chain-1', ledgerId: 'ledger-1', head: { seq: 1, hash: HASH_A },
      at: new Date('2026-11-19T00:00:00Z'), signer,
    })
    expect(trustedHeadFromCheckpoint(signed, { chainId: 'chain-1', ledgerId: 'ledger-1' }))
      .toMatchObject({ trusted: false, reason: 'no-verifier' })
    expect(trustedHeadFromCheckpoint(signed, { chainId: 'chain-1', ledgerId: 'ledger-1', verifier }))
      .toMatchObject({ trusted: true, start: { seq: 1, hash: HASH_A } })
  })

  it('refuses an anchor with an unknown kid or a foreign identity', () => {
    const signed = publishCheckpoint({
      chainId: 'chain-1', ledgerId: 'ledger-1', head: { seq: 1, hash: HASH_A },
      at: new Date('2026-11-19T00:00:00Z'), signer,
    })
    const otherKeyring = new CheckpointKeyring({ keys: [{ kid: 'other', publicKey: keys.publicKeyPem }] })
    expect(trustedHeadFromCheckpoint(signed, { chainId: 'chain-1', ledgerId: 'ledger-1', verifier: otherKeyring }))
      .toMatchObject({ trusted: false, reason: 'unknown-key' })
    expect(trustedHeadFromCheckpoint(signed, { chainId: 'other-chain', ledgerId: 'ledger-1', verifier }))
      .toMatchObject({ trusted: false, reason: 'identity' })
    expect(trustedHeadFromCheckpoint(signed, { chainId: 'chain-1', ledgerId: 'other-ledger', verifier }))
      .toMatchObject({ trusted: false, reason: 'identity' })
    expect(trustedHeadFromCheckpoint(signed, { chainId: 'chain-1', ledgerId: 'ledger-1', genesis: HASH_B, verifier }))
      .toMatchObject({ trusted: false, reason: 'identity' })
  })
})

describe('startup trusted-anchor refusals', () => {
  const highWaterMark = { read: async () => undefined, observe: async () => 'advanced' as const }

  it('refuses a store whose latest anchor disagrees with the verified log', async () => {
    const result = await loadTrustedAnchor({
      store: { read: async () => [], latest: async () => checkpoint(), append: async () => {} },
      highWaterMark,
      chainId: 'chain-1',
      ledgerId: 'ledger-1',
    })
    expect(result).toMatchObject({ reason: 'store-inconsistent', start: undefined, checkpoint: undefined })
  })

  it('refuses an anchor log whose linkage is broken', async () => {
    const head = checkpoint({ seq: 2, hash: HASH_B, records: 2, prev: { seq: 1, hash: HASH_A } })
    const previous = checkpoint({ seq: 1, hash: HASH_A })
    const result = await loadTrustedAnchor({
      store: { read: async () => [head, previous], latest: async () => head, append: async () => {} },
      highWaterMark,
      chainId: 'chain-1',
      ledgerId: 'ledger-1',
    })
    expect(result).toMatchObject({ reason: 'anchor-log', start: undefined, checkpoint: undefined })
  })
})

describe('checkpoint publication and keyring guards', () => {
  it('publishCheckpoint refuses a malformed head, genesis and previous head', () => {
    const base = { chainId: 'chain-1', ledgerId: 'ledger-1', at: new Date('2026-11-19T00:00:00Z') }
    expect(() => publishCheckpoint({ ...base, head: { seq: 0, hash: HASH_A } }))
      .toThrow(AuditCheckpointError)
    expect(() => publishCheckpoint({ ...base, head: { seq: 1, hash: 'zz' } }))
      .toThrow(AuditCheckpointError)
    expect(() => publishCheckpoint({ ...base, head: { seq: 1, hash: 'zz' } }))
      .toThrow('head.hash')
    expect(() => publishCheckpoint({ ...base, head: { seq: 1, hash: HASH_A }, genesis: 'xyz' }))
      .toThrow(AuditCheckpointError)
    expect(() => publishCheckpoint({ ...base, head: { seq: 1, hash: HASH_A }, genesis: 'xyz' }))
      .toThrow('genesis')
    expect(() => publishCheckpoint({ ...base, head: { seq: 1, hash: HASH_A }, prev: { seq: 0, hash: HASH_A } }))
      .toThrow(AuditCheckpointError)
    expect(() => publishCheckpoint({ ...base, head: { seq: 1, hash: HASH_A }, prev: { seq: 0, hash: HASH_A } }))
      .toThrow('prev.seq')
  })

  it('trustedHeadFromCheckpoint refuses a signed checkpoint without a kid', () => {
    const signed = checkpoint({ signature: 'c2ln', alg: 'Ed25519' })
    expect(trustedHeadFromCheckpoint(signed, {
      chainId: 'chain-1', ledgerId: 'ledger-1', verifier: { verify: () => true },
    })).toMatchObject({ trusted: false, reason: 'unknown-key' })
  })

  it('keyringFromVerifyKeys refuses an empty map, empty kid and empty key', () => {
    expect(keyringFromVerifyKeys(undefined)).toBeUndefined()
    expect(keyringFromVerifyKeys({})).toBeUndefined()
    expect(() => keyringFromVerifyKeys({ '': generateEd25519KeyPair().publicKeyPem })).toThrow('non-empty kid')
    expect(() => keyringFromVerifyKeys({ 'audit-1': '' })).toThrow('SPKI PEM public key')
  })
})

describe('control-map document and envelope validation', () => {
  const badDocuments: readonly [string, unknown, string][] = [
    ['not an object', null, 'must be an object'],
    ['empty version', { ...document(), version: '  ' }, 'version'],
    ['no rules', { version: 'v1' }, 'rules array'],
    ['rule not an object', { version: 'v1', rules: [null] }, 'rules[0]'],
    ['empty rule id', { version: 'v1', rules: [{ rule: '', clause: 'C', verdict: 'VALID' }] }, 'rule'],
    ['NUL in rule id', { version: 'v1', rules: [{ rule: 'a\u0000b', clause: 'C', verdict: 'VALID' }] }, 'NUL'],
    ['empty clause', { version: 'v1', rules: [{ rule: 'r', clause: '', verdict: 'VALID' }] }, 'clause'],
    ['bad verdict', { version: 'v1', rules: [{ rule: 'r', clause: 'C', verdict: 'MAYBE' }] }, 'verdict'],
    ['empty dataClass', { version: 'v1', rules: [{ rule: 'r', clause: 'C', verdict: 'VALID', dataClass: '' }] }, 'dataClass'],
    ['empty reason', { version: 'v1', rules: [{ rule: 'r', clause: 'C', verdict: 'VALID', reason: '' }] }, 'reason'],
    ['requires not object', { version: 'v1', rules: [{ rule: 'r', clause: 'C', verdict: 'VALID', requires: 1 }] }, 'requires'],
    ['empty requirement', { version: 'v1', rules: [{ rule: 'r', clause: 'C', verdict: 'VALID', requires: { modelClass: '' } }] }, 'requires.modelClass'],
  ]

  // ControlMapError exposes a stable machine-readable `code`; assert the
  // class plus a short field phrase rather than the exact wording.
  it.each(badDocuments)('compileControlMap refuses %s', (_name, value, phrase) => {
    expect(() => compileControlMap(value as ControlMapDocument)).toThrow(ControlMapError)
    expect(() => compileControlMap(value as ControlMapDocument)).toThrow(expect.objectContaining({ code: 'bad-document' }))
    expect(() => compileControlMap(value as ControlMapDocument)).toThrow(phrase)
  })

  it('parseSignedControlMap refuses a malformed envelope and verifyControlMap reports it', () => {
    const badEnvelopes: readonly [string, unknown, string, string?][] = [
      ['not an object', null, 'must be an object'],
      ['no document', { signature: { alg: 'Ed25519', kid: 'k', signature: 'c2ln' } }, 'must be an object'],
      ['no signature', { document: document() }, 'signature', 'unsigned'],
      ['wrong algorithm', { document: document(), signature: { alg: 'RSA', kid: 'k', signature: 'c2ln' } }, 'algorithm', 'unsigned'],
      ['empty kid', { document: document(), signature: { alg: 'Ed25519', kid: '', signature: 'c2ln' } }, 'kid', 'unsigned'],
      ['empty signature', { document: document(), signature: { alg: 'Ed25519', kid: 'k', signature: '' } }, 'empty', 'unsigned'],
    ]
    for (const [name, value, phrase, code = 'bad-document'] of badEnvelopes) {
      expect(() => parseSignedControlMap(value), name).toThrow(ControlMapError)
      expect(() => parseSignedControlMap(value), name).toThrow(expect.objectContaining({ code }))
      expect(() => parseSignedControlMap(value), name).toThrow(phrase)
    }
    const refusing: ControlMapVerifier = { kids: ['k'], verify: () => false }
    expect(verifyControlMap({ document: document(), signature: { alg: 'Ed25519', kid: 'k', signature: 'c2ln' } } as SignedControlMap, refusing))
      .toMatchObject({ valid: false, reason: 'bad-signature' })
  })
})

describe('redaction policy validation', () => {
  const badPolicies: readonly [string, unknown, string][] = [
    ['not an object', null, 'must be an object'],
    ['no version', { rules: [] }, 'version'],
    ['no rules', { version: 'v1' }, 'rules array'],
    ['rule not an object', { version: 'v1', rules: [null] }, 'must be an object'],
    ['no name', { version: 'v1', rules: [{ kind: 'regex', pattern: 'x', replacement: '[X]' }] }, 'name'],
    ['no pattern', { version: 'v1', rules: [{ name: 'r', kind: 'regex', replacement: '[X]' }] }, 'pattern'],
    ['bad flags', { version: 'v1', rules: [{ name: 'r', kind: 'regex', pattern: 'x', flags: 1, replacement: '[X]' }] }, 'flags'],
    ['empty replacement', { version: 'v1', rules: [{ name: 'r', kind: 'regex', pattern: 'x', replacement: '' }] }, 'replacement'],
    ['dollar replacement', { version: 'v1', rules: [{ name: 'r', kind: 'regex', pattern: 'x', replacement: '$1' }] }, 'never be echoed'],
    ['invalid pattern', { version: 'v1', rules: [{ name: 'r', kind: 'regex', pattern: '[', replacement: '[X]' }] }, 'invalid pattern'],
    ['unknown detector', { version: 'v1', rules: [{ name: 'r', kind: 'detector', detector: 'passport' }] }, 'detector'],
    ['bad detector replacement', { version: 'v1', rules: [{ name: 'r', kind: 'detector', detector: 'email', replacement: '$&' }] }, 'never be echoed'],
    ['unknown kind', { version: 'v1', rules: [{ name: 'r', kind: 'other' }] }, 'kind'],
  ]

  it.each(badPolicies)('redactText refuses %s', (_name, policy, phrase) => {
    expect(() => redactText('text', policy as never)).toThrow(AuditRedactionError)
    expect(() => redactText('text', policy as never)).toThrow(phrase)
  })

  it('redactionPolicyHash refuses a malformed policy before hashing', () => {
    expect(() => redactionPolicyHash({ version: 'v1', rules: undefined } as never))
      .toThrow('rules array')
  })
})

describe('publisher option guards', () => {
  const chain = new AuditChain({ clock: fixedClock() })
  const base = { chain, store: { append: async () => {}, read: async () => [], latest: async () => undefined }, chainId: 'chain-1', ledgerId: 'ledger-1' }

  it('refuses invalid constructor options', () => {
    expect(() => new AuditPublisher({ ...base, chainId: '' })).toThrow('needs a chainId')
    expect(() => new AuditPublisher({ ...base, ledgerId: '' })).toThrow('needs a ledgerId')
    expect(() => new AuditPublisher({ ...base, policy: { everyRecords: -1 } })).toThrow('non-negative integer')
    expect(() => new AuditPublisher({ ...base, policy: { everyRecords: 1.5 } })).toThrow('non-negative integer')
    expect(() => new AuditPublisher({ ...base, policy: { intervalSec: -1 } })).toThrow('non-negative number')
    expect(() => new AuditPublisher({ ...base, policy: { intervalSec: Number.NaN } })).toThrow('non-negative number')
  })

  it('refuses a resumed anchor from another chain, ledger or genesis', () => {
    const anchor = checkpoint()
    expect(() => new AuditPublisher({ ...base, published: { ...anchor, chainId: 'other' } })).toThrow('belong to this chain and ledger')
    expect(() => new AuditPublisher({ ...base, published: { ...anchor, ledgerId: 'other' } })).toThrow('belong to this chain and ledger')
    expect(() => new AuditPublisher({ ...base, published: { ...anchor, genesis: HASH_B } })).toThrow('this chain genesis')
  })

  it('reports zero unanchored records on an empty chain', async () => {
    const publisher = new AuditPublisher(base)
    expect(publisher.unanchored).toBe(0)
    expect(publisher.latest).toBeUndefined()
    expect(publisher.lastUndurableHead).toBeUndefined()
  })
})

describe('high-water mark state guards', () => {
  it('refuses a non-object and a malformed persisted head', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afd-hwm-'))
    directories.push(dir)
    const path = join(dir, 'hwm.json')

    await writeFile(path, JSON.stringify({ 'chain-1': 42 }))
    await expect(new FileHighWaterMark(path).read('chain-1')).rejects.toThrow('is not a head')

    await writeFile(path, JSON.stringify({ 'chain-1': { seq: 'one', hash: HASH_A } }))
    await expect(new FileHighWaterMark(path).read('chain-1')).rejects.toThrow('is malformed')

    await writeFile(path, JSON.stringify({ 'chain-1': { seq: 1, hash: 'zz' } }))
    await expect(new FileHighWaterMark(path).read('chain-1')).rejects.toThrow('is malformed')
  })
})
