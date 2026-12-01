// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { unzipSync, strFromU8 } from 'fflate'
import {
  Ed25519Signer,
  Ed25519Verifier,
  buildEvidencePack,
  generateEd25519KeyPair,
  verifyEvidencePackManifest,
} from '@aifudogs/gateway-audit'
import { packToZip } from '../src/audit-export-web.ts'

/** A round-trip: the ZIP the browser downloads verifies with the CLI verifier. */
describe('the console evidence-pack export', () => {
  it('zips a signed pack that the standalone verifier accepts', () => {
    const { privateKeyPem, publicKeyPem } = generateEd25519KeyPair()
    const signer = new Ed25519Signer({ privateKey: privateKeyPem, kid: 'audit-test' })
    const verifier = new Ed25519Verifier({ publicKey: publicKeyPem, kid: 'audit-test' })
    const pack = buildEvidencePack({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      files: { 'records.ndjson': '{"seq":1}\n', 'keys.json': '{}\n' },
      signer,
      now: new Date('2026-11-21T00:00:00.000Z'),
    })
    const files = unzipSync(packToZip(pack))
    const extracted = Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, strFromU8(bytes)]))
    const manifest = JSON.parse(extracted['manifest.json']!) as typeof pack.manifest
    const { 'manifest.json': _manifest, ...members } = extracted
    expect(verifyEvidencePackManifest(manifest, members, verifier)).toEqual({ ok: true })
    expect(extracted['records.ndjson']).toBe('{"seq":1}\n')
  })
})
