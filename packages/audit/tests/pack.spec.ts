// SPDX-License-Identifier: Apache-2.0
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CheckpointKeyring,
  Ed25519Signer,
  Ed25519Verifier,
  EvidencePackError,
  buildEvidencePack,
  evidencePackSigningPayload,
  generateEd25519KeyPair,
  verifyEvidencePackManifest,
  writeEvidencePack,
} from '@aifudogs/gateway-audit'
import type {
  EvidencePackManifest,
  EvidencePackVerifyReason,
  EvidencePackVerifyResult,
} from '@aifudogs/gateway-audit'

/** The pack is one signed artifact; every edit is a named refusal. */

const ALICE = generateEd25519KeyPair()
const BOB = generateEd25519KeyPair()
const NOW = new Date('2026-11-19T12:00:00.000Z')

function signer(): Ed25519Signer {
  return new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: 'audit-1' })
}

function verifier(): Ed25519Verifier {
  return new Ed25519Verifier({ publicKey: ALICE.publicKeyPem, kid: 'audit-1' })
}

function memberFiles(): Record<string, string> {
  return {
    'records.ndjson': '{"seq":1,"model":"m"}\n{"seq":2,"model":"m"}\n',
    'checkpoints.jsonl': '{"seq":2,"hash":"abc"}\n',
    'witness.jsonl': '{"receipt":"witness-1"}\n',
    'keys.json': '{"kids":["audit-1"]}\n',
  }
}

function samplePack() {
  return buildEvidencePack({
    chainId: 'chain-1',
    ledgerId: 'dp-1',
    files: memberFiles(),
    signer: signer(),
    now: NOW,
  })
}

function refusal(reason: EvidencePackVerifyReason, member?: string): EvidencePackVerifyResult {
  return member === undefined ? { ok: false, reason } : { ok: false, reason, member }
}

describe('signed portable evidence pack', () => {
  it('builds a manifest that verifies offline with the matching verifier', () => {
    const pack = samplePack()

    expect(pack.manifest.version).toBe(1)
    expect(pack.manifest.alg).toBe('Ed25519')
    expect(pack.manifest.kid).toBe('audit-1')
    expect(pack.manifest.chainId).toBe('chain-1')
    expect(pack.manifest.ledgerId).toBe('dp-1')
    expect(pack.manifest.createdAt).toBe(NOW.toISOString())
    expect(pack.manifest.members.map((member) => member.path)).toEqual([
      'checkpoints.jsonl',
      'keys.json',
      'records.ndjson',
      'witness.jsonl',
    ])
    expect(pack.manifest.members.some((member) => member.path === 'manifest.json')).toBe(false)
    expect(Object.hasOwn(pack.files, 'manifest.json')).toBe(false)
    expect(verifyEvidencePackManifest(pack.manifest, pack.files, verifier())).toEqual({ ok: true })
  })

  it('signs exactly the sorted path:sha256 lines, reproducible with node:crypto alone', () => {
    const files = memberFiles()
    const pack = buildEvidencePack({ chainId: 'c', ledgerId: 'l', files, signer: signer(), now: NOW })

    // Reconstruct the payload independently — no canonicalJson, no gateway helper.
    const expected = ['checkpoints.jsonl', 'keys.json', 'records.ndjson', 'witness.jsonl']
      .map((path) => `${path}:${createHash('sha256').update(files[path]!, 'utf8').digest('hex')}\n`)
      .join('')
    expect(evidencePackSigningPayload(pack.manifest.members)).toBe(expected)

    // The published signature is over precisely those bytes.
    expect(
      cryptoVerify(
        null,
        Buffer.from(expected, 'utf8'),
        createPublicKey(ALICE.publicKeyPem),
        Buffer.from(pack.manifest.signature, 'base64'),
      ),
    ).toBe(true)
  })

  it('counts UTF-8 bytes, not JS string lengths, and covers optional members', () => {
    const files = { ...memberFiles(), 'control-map.json': '{"clause":"héllo"}\n' }
    const pack = buildEvidencePack({ chainId: 'c', ledgerId: 'l', files, signer: signer() })
    const control = pack.manifest.members.find((member) => member.path === 'control-map.json')!

    expect(control.bytes).toBe(Buffer.byteLength(files['control-map.json']!, 'utf8'))
    expect(control.bytes).toBeGreaterThan(files['control-map.json']!.length)
    expect(verifyEvidencePackManifest(pack.manifest, pack.files, verifier())).toEqual({ ok: true })
  })

  it('detects a single-byte edit to a member by hash', () => {
    const pack = samplePack()
    const files = { ...pack.files }
    files['records.ndjson'] = files['records.ndjson']!.replace('"seq":1', '"seq":9')

    expect(Buffer.byteLength(files['records.ndjson']!, 'utf8')).toBe(
      pack.manifest.members.find((member) => member.path === 'records.ndjson')!.bytes,
    )
    expect(verifyEvidencePackManifest(pack.manifest, files, verifier())).toEqual(
      refusal('MEMBER_HASH_MISMATCH', 'records.ndjson'),
    )
  })

  it('detects a removed member', () => {
    const pack = samplePack()
    const files = { ...pack.files }
    delete files['keys.json']

    expect(verifyEvidencePackManifest(pack.manifest, files, verifier())).toEqual(
      refusal('MEMBER_MISSING', 'keys.json'),
    )
  })

  it('detects an added member', () => {
    const pack = samplePack()
    const files = { ...pack.files, 'surprise.json': '{}' }

    expect(verifyEvidencePackManifest(pack.manifest, files, verifier())).toEqual(
      refusal('MEMBER_ADDED', 'surprise.json'),
    )
  })

  it('detects a changed member path in the manifest (it is signed)', () => {
    const pack = samplePack()
    const manifest = {
      ...pack.manifest,
      members: pack.manifest.members.map((member) =>
        member.path === 'records.ndjson' ? { ...member, path: 'renamed.ndjson' } : member,
      ),
    }

    expect(verifyEvidencePackManifest(manifest, pack.files, verifier())).toEqual(refusal('BAD_SIGNATURE'))
  })

  it('detects a renamed file on disk as an added or missing member', () => {
    const pack = samplePack()
    const files = { ...pack.files }
    files['renamed.ndjson'] = files['records.ndjson']!
    delete files['records.ndjson']

    const result = verifyEvidencePackManifest(pack.manifest, files, verifier())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(['MEMBER_ADDED', 'MEMBER_MISSING']).toContain(result.reason)
  })

  it('detects a tampered manifest signature', () => {
    const pack = samplePack()
    const signature = pack.manifest.signature
    const manifest = { ...pack.manifest, signature: `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}` }

    expect(verifyEvidencePackManifest(manifest, pack.files, verifier())).toEqual(refusal('BAD_SIGNATURE'))
  })

  it('refuses an unsigned manifest', () => {
    const pack = samplePack()
    const { signature: _unused, ...rest } = pack.manifest

    expect(verifyEvidencePackManifest(rest as EvidencePackManifest, pack.files, verifier())).toEqual(
      refusal('UNSIGNED_MANIFEST'),
    )
  })

  it('refuses a missing verifier and an unknown kid', () => {
    const pack = samplePack()
    const keyring = new CheckpointKeyring({ keys: [{ kid: 'bob', publicKey: BOB.publicKeyPem }] })

    expect(verifyEvidencePackManifest(pack.manifest, pack.files, undefined)).toEqual(refusal('MISSING_VERIFIER'))
    expect(verifyEvidencePackManifest(pack.manifest, pack.files, keyring)).toEqual(refusal('UNKNOWN_KID'))
  })

  it('refuses a verifier with the right kid but the wrong key', () => {
    const pack = samplePack()
    const wrong = new Ed25519Verifier({ publicKey: BOB.publicKeyPem, kid: 'audit-1' })

    expect(verifyEvidencePackManifest(pack.manifest, pack.files, wrong)).toEqual(refusal('BAD_SIGNATURE'))
  })

  it('refuses a signer without a kid, a non-Ed25519 signer, and a colliding member', () => {
    const files = memberFiles()

    expect(() =>
      buildEvidencePack({
        chainId: 'c',
        ledgerId: 'l',
        files,
        signer: { sign: () => 'x' },
      }),
    ).toThrow(EvidencePackError)
    expect(() =>
      buildEvidencePack({
        chainId: 'c',
        ledgerId: 'l',
        files,
        signer: { kid: 'audit-1', alg: 'RSA' as 'Ed25519', sign: () => 'x' },
      }),
    ).toThrow(EvidencePackError)
    expect(() =>
      buildEvidencePack({
        chainId: 'c',
        ledgerId: 'l',
        files: { ...files, 'manifest.json': '{}' },
        signer: signer(),
      }),
    ).toThrow(EvidencePackError)
  })

  it('writes a pack to disk that verifies back from the written files', async () => {
    const pack = samplePack()
    const dir = await mkdtemp(join(tmpdir(), 'afd-evidence-pack-'))
    try {
      await writeEvidencePack(dir, pack)
      const names = await readdir(dir)
      expect(names.sort()).toEqual([
        'checkpoints.jsonl',
        'keys.json',
        'manifest.json',
        'records.ndjson',
        'witness.jsonl',
      ])

      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as EvidencePackManifest
      const files: Record<string, string> = {}
      for (const name of names.filter((name) => name !== 'manifest.json')) {
        files[name] = await readFile(join(dir, name), 'utf8')
      }
      expect(verifyEvidencePackManifest(manifest, files, verifier())).toEqual({ ok: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
