// SPDX-License-Identifier: Apache-2.0
/**
 * The unsigned registry document (six-key config design §3, R15/R17).
 *
 * The registry signing key is retired: a persisted generation is authoring
 * data and the gateway config bundle envelope is the only distributed
 * signature. What replaces the inner signature is a content digest, checked at
 * startup — a torn or tampered row is refused rather than silently becoming
 * the bundle's `modelRegistry` section. A row written before the change is
 * verified once (when a pin still exists) and re-stored unsigned.
 */
import { generateKeyPairSync, sign as signWith, verify as verifyWith } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildRegistryBundle,
  buildRegistryDocument,
  checkRegistryDocument,
  ModelRegistry,
  RegistryBundleError,
  RegistryBundleInstaller,
  REGISTRY_BUNDLE_FORMAT,
  registryDocumentDigest,
} from '@aifudogs/gateway-registry'
import type {
  ModelDescriptor,
  ModelProvider,
  RegistryBundleDocument,
  RegistryBundleSource,
  RegistryBundleVerifier,
} from '@aifudogs/gateway-registry'

const NOW = '2026-11-24T00:00:00.000Z'

const PROVIDERS: readonly ModelProvider[] = [
  { id: 'omlx', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', credentialRef: 'OMLX_API_KEY' },
]

const MODELS: readonly ModelDescriptor[] = [
  {
    id: 'mock-chat',
    canonicalId: 'mock/chat',
    capabilities: ['chat'],
    targets: [{ provider: 'omlx', model: 'mock-chat' }],
  },
]

function source(generation = 1): RegistryBundleSource {
  return { generation, providers: PROVIDERS, models: MODELS }
}

/** An Ed25519 verifier for a legacy signed row. */
function verifierFor(): {
  readonly signer: { sign(canonical: string): string; readonly kid?: string }
  readonly verifier: RegistryBundleVerifier
} {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    signer: {
      kid: 'registry-test',
      sign: canonical => signWith(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64'),
    },
    verifier: {
      verify: (canonical, signature, kid) => (kid === undefined || kid === 'registry-test')
        && verifyWith(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(signature, 'base64')),
    },
  }
}

describe('buildRegistryDocument()', () => {
  it('builds a format-3 document with no inner signature and a content digest', () => {
    const document = buildRegistryDocument(source(), { issuedAt: NOW })
    expect(document.format).toBe(REGISTRY_BUNDLE_FORMAT)
    expect(document.generation).toBe(1)
    expect(document.signature).toBe('')
    expect(document.contentDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(document.contentDigest).toBe(registryDocumentDigest(document))
    expect(document.providers).toEqual(PROVIDERS)
    expect(document.models).toEqual(MODELS)
  })

  it('is deterministic for one snapshot and one issue instant', () => {
    const first = buildRegistryDocument(source(), { issuedAt: NOW })
    const again = buildRegistryDocument(source(), { issuedAt: NOW })
    expect(again.contentDigest).toBe(first.contentDigest)
  })

  it('moves the digest when any covered field moves', () => {
    const first = buildRegistryDocument(source(), { issuedAt: NOW })
    const moved = buildRegistryDocument({
      ...source(2),
      virtualModels: [{ id: 'v_chat', models: [{ model: 'mock-chat' }] }],
    }, { issuedAt: NOW })
    expect(moved.contentDigest).not.toBe(first.contentDigest)
  })

  it('refuses an invalid generation before it becomes a document', () => {
    expect(() => buildRegistryDocument({
      generation: 1,
      providers: PROVIDERS,
      models: [{ ...MODELS[0]!, targets: [{ provider: 'ghost' }] }],
    })).toThrow(RegistryBundleError)
    expect(() => buildRegistryDocument({ generation: 1, providers: PROVIDERS, models: [] }))
      .toThrow(/at least one model/)
  })
})

describe('checkRegistryDocument()', () => {
  it('accepts a document it built and reports no migration', () => {
    const document = buildRegistryDocument(source(4), { issuedAt: NOW })
    const checked = checkRegistryDocument(document, { expectedGeneration: 4 })
    expect(checked.ok).toBe(true)
    expect(checked.migrated).toBe(false)
    expect(checked.document?.contentDigest).toBe(document.contentDigest)
  })

  it('refuses a document whose digest no longer matches', () => {
    const document = buildRegistryDocument(source(4), { issuedAt: NOW })
    const tampered = {
      ...document,
      models: [{ ...MODELS[0]!, latencyMs: 7 }],
    }
    expect(checkRegistryDocument(tampered)).toMatchObject({
      ok: false,
      code: 'tampered',
      migrated: false,
    })
    expect(checkRegistryDocument(tampered).reason).toMatch(/content digest/)
  })

  it('refuses a payload generation that disagrees with its row', () => {
    const document = buildRegistryDocument(source(3), { issuedAt: NOW })
    expect(checkRegistryDocument(document, { expectedGeneration: 4 })).toMatchObject({
      ok: false,
      code: 'tampered',
    })
  })

  it('refuses a value that is not a registry document', () => {
    expect(checkRegistryDocument({ hello: 'world' })).toMatchObject({
      ok: false,
      code: 'malformed',
      migrated: false,
    })
    expect(checkRegistryDocument('not a document').ok).toBe(false)
    // A malformed digest is a shape failure, never silently re-digested.
    const document = buildRegistryDocument(source(1), { issuedAt: NOW })
    expect(checkRegistryDocument({ ...document, contentDigest: 7 })).toMatchObject({
      ok: false,
      code: 'malformed',
    })
  })

  it('verifies a legacy signed row once and returns it unsigned with a digest', () => {
    const { signer, verifier } = verifierFor()
    const legacy = buildRegistryBundle(source(5), signer, { issuedAt: NOW, kid: 'registry-test' })
    const checked = checkRegistryDocument(legacy, { expectedGeneration: 5, verifier })
    expect(checked.ok).toBe(true)
    expect(checked.migrated).toBe(true)
    expect(checked.document?.signature).toBe('')
    expect(checked.document?.contentDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(checked.document?.generation).toBe(5)
  })

  it('refuses a legacy row whose signature does not verify under the supplied pin', () => {
    const { signer } = verifierFor()
    const { verifier } = verifierFor()
    const legacy = buildRegistryBundle(source(5), signer, { issuedAt: NOW, kid: 'registry-test' })
    expect(checkRegistryDocument(legacy, { verifier })).toMatchObject({
      ok: false,
      code: 'tampered',
      migrated: false,
    })
  })

  it('migrates a legacy row on shape when no pin exists any more', () => {
    const { signer } = verifierFor()
    const legacy = buildRegistryBundle(source(6), signer, { issuedAt: NOW, kid: 'registry-test' })
    const checked = checkRegistryDocument(legacy)
    expect(checked.ok).toBe(true)
    expect(checked.migrated).toBe(true)
    expect(checked.document?.signature).toBe('')
  })

  it('reads an already-migrated document idempotently', () => {
    const document: RegistryBundleDocument = buildRegistryDocument(source(2), { issuedAt: NOW })
    const first = checkRegistryDocument(document)
    expect(first.document).toEqual(document)
    expect(checkRegistryDocument(first.document).migrated).toBe(false)
  })

  it('installs the checked document through the pre-verified path', () => {
    const { verifier } = verifierFor()
    const document = checkRegistryDocument(buildRegistryDocument(source(7), { issuedAt: NOW })).document!
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier })
    expect(installer.installVerified(document)).toMatchObject({ applied: true, generation: 7 })
    expect(registry.all.map(model => model.id)).toEqual(['mock-chat'])
  })
})
