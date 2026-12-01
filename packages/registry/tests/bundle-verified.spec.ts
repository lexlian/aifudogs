// SPDX-License-Identifier: Apache-2.0
/**
 * §10.6 pre-verified registry installs.
 *
 * The gateway config bundle authenticates its `modelRegistry` section as a
 * whole, so `installVerified()` takes the inner document without its Ed25519
 * signature. This suite pins what it still enforces: document shape, a newer
 * generation, descriptor validation and `ModelRegistry.applyBundle`'s
 * all-or-nothing swap. The ordinary `install()` path is left untouched.
 */
import { generateKeyPairSync, sign as signWith, verify as verifyWith } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import {
  buildRegistryBundle,
  isRegistryBundleDocument,
  registryDocumentDigest,
  RegistryBundleInstaller,
} from '../src/bundle.ts'
import type {
  ModelDescriptor,
  ModelProvider,
  RegistryBundleDocument,
  RegistryBundleSigner,
  RegistryBundleVerifier,
} from '../src/bundle.ts'

const PROVIDERS: readonly ModelProvider[] = [
  {
    id: 'omlx',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    credentialRef: 'OMLX_API_KEY',
    region: 'local',
  },
]

function model(id: string): ModelDescriptor {
  return {
    id,
    canonicalId: `test/${id}`,
    capabilities: ['chat'],
    tiers: ['balanced'],
    pricing: { inputPer1k: 0.00015, outputPer1k: 0.0006 },
    targets: [{ provider: 'omlx', model: id }],
  }
}

/** A document with the inner signature stripped, as the control plane emits. */
function document(generation: number, models: readonly ModelDescriptor[] = [model('mock-chat')]): RegistryBundleDocument {
  return {
    format: 3,
    alg: 'Ed25519',
    generation,
    issuedAt: '2026-11-23T00:00:00.000Z',
    kid: 'registry-test',
    providers: [...PROVIDERS],
    models: [...models],
    virtualModels: [],
  }
}

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const signer: RegistryBundleSigner = {
    kid: 'registry-test',
    sign: canonical => signWith(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64'),
  }
  const verifier: RegistryBundleVerifier = {
    verify: (canonical, signature, kid) =>
      (kid === undefined || kid === 'registry-test')
      && verifyWith(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(signature, 'base64')),
  }
  return { signer, verifier }
}

describe('RegistryBundleInstaller.installVerified()', () => {
  it('accepts a signature-less document and applies it all-or-nothing', () => {
    const registry = new ModelRegistry()
    const { verifier } = keys()
    const installed: number[] = []
    const installer = new RegistryBundleInstaller({
      registry,
      verifier,
      onInstall: status => installed.push(status.installedGeneration ?? -1),
    })

    const outcome = installer.installVerified(document(4))

    expect(outcome).toEqual({ applied: true, generation: 4 })
    expect(installer.installedGeneration).toBe(4)
    expect(registry.all.map(entry => entry.id)).toEqual(['mock-chat'])
    expect(registry.allProviders.map(entry => entry.id)).toEqual(['omlx'])
    expect(installed).toEqual([4])
    expect(installer.status().lastRejection).toBeUndefined()
  })

  it('does not need the inner Ed25519 signature at all', () => {
    const { verifier } = keys()
    const installer = new RegistryBundleInstaller({ registry: new ModelRegistry(), verifier })
    const doc = document(1)
    expect(isRegistryBundleDocument(doc)).toBe(true)
    expect('signature' in doc).toBe(false)
    expect(installer.installVerified(doc).applied).toBe(true)
  })

  it('still validates the document and keeps the previous generation on a bad descriptor', () => {
    const { verifier } = keys()
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier })
    expect(installer.installVerified(document(3)).applied).toBe(true)

    const bad = document(9, [{ ...model('bad'), capabilities: [] }])
    const outcome = installer.installVerified(bad)

    expect(outcome.applied).toBe(false)
    expect(outcome.rejection?.code).toBe('invalid')
    expect(outcome.rejection?.reason).toMatch(/capability|at least one/)
    expect(installer.installedGeneration).toBe(3)
    expect(registry.all.map(entry => entry.id)).toEqual(['mock-chat'])
  })

  it('refuses a section whose content digest does not match its document', () => {
    const { verifier } = keys()
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier })
    const doc = document(6)
    const digested = { ...doc, contentDigest: registryDocumentDigest(doc) }
    expect(installer.installVerified(digested).applied).toBe(true)

    const tampered = { ...digested, generation: 7, models: [model('other')] }
    const preflight = installer.preflightVerified(tampered)
    expect(preflight.rejection?.code).toBe('tampered')
    expect(preflight.rejection?.reason).toMatch(/content digest/)
    expect(installer.installedGeneration).toBe(6)
    expect(registry.all.map(entry => entry.id)).toEqual(['mock-chat'])
    expect(installer.installVerified(tampered).rejection?.code).toBe('tampered')
  })

  it('refuses a malformed document and a stale or equal generation', () => {
    const { verifier } = keys()
    const installer = new RegistryBundleInstaller({ registry: new ModelRegistry(), verifier })

    expect(installer.installVerified({ generation: 1 }).rejection?.code).toBe('malformed')
    expect(installer.installVerified(document(5)).applied).toBe(true)
    expect(installer.installVerified(document(5)).reason).toMatch(/already installed/)
    const stale = installer.installVerified(document(4))
    expect(stale.applied).toBe(false)
    expect(stale.rejection?.code).toBe('downgrade')
    expect(installer.installedGeneration).toBe(5)
  })

  it('does not change the ordinary verified install path', () => {
    const { signer, verifier } = keys()
    const installer = new RegistryBundleInstaller({ registry: new ModelRegistry(), verifier })
    const signed = buildRegistryBundle(
      { generation: 2, providers: PROVIDERS, models: [model('mock-chat')] },
      signer,
      { issuedAt: '2026-11-23T00:00:00.000Z' },
    )
    expect(installer.install(signed)).toMatchObject({ applied: true, generation: 2 })
    // A tampered signed bundle is still refused by install().
    expect(installer.install({ ...signed, signature: 'nope' }).rejection?.code).toBe('tampered')
  })
})
