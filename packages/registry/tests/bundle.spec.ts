// SPDX-License-Identifier: Apache-2.0
/**
 * The registry bundle.
 *
 * The producer validates and signs a whole generation; the consumer verifies
 * it and swaps through `ModelRegistry.applyBundle`. The properties that matter
 * are the boundary's: a tampered, expired or older bundle never replaces the
 * serving generation, and one invalid target leaves the previous generation —
 * providers included — observable and intact.
 */

import { generateKeyPairSync, sign as signWith, verify as verifyWith } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildRegistryBundle,
  exportRegistryBundle,
  ModelRegistry,
  REGISTRY_BUNDLE_ALG,
  REGISTRY_BUNDLE_FORMAT,
  RegistryBundleError,
  RegistryBundleInstaller,
  signRegistryBundle,
  verifyRegistryBundle,
} from '@aifudogs/gateway-registry'
import type {
  ModelDescriptor,
  ModelProvider,
  RegistryBundleSigner,
  RegistryBundleSource,
  RegistryBundleVerifier,
  UnsignedRegistryBundle,
} from '@aifudogs/gateway-registry'

const NOW = '2026-11-12T00:00:00.000Z'
const AT = (): Date => new Date('2026-11-12T00:00:01.000Z')

interface KeyMaterial {
  readonly signer: RegistryBundleSigner
  readonly verifier: RegistryBundleVerifier
}

/** An Ed25519 pair, exposed through the two seams the bundle takes. */
function keys(kid = 'registry-test'): KeyMaterial {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    signer: {
      kid,
      sign: (canonical: string) => signWith(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64'),
    },
    verifier: {
      verify: (canonical: string, signature: string, named?: string) => {
        if (named !== undefined && named !== kid) return false
        try {
          return verifyWith(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(signature, 'base64'))
        } catch {
          return false
        }
      },
    },
  }
}

const KEYS = keys()

const PROVIDERS: readonly ModelProvider[] = [
  {
    id: 'omlx',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    credentialRef: 'OMLX_API_KEY',
    region: 'local',
  },
  {
    id: 'openai',
    protocol: 'openai',
    baseUrl: 'https://api.openai.test/v1',
    credentialRef: 'OPENAI_API_KEY',
    region: 'us',
  },
]

const MODELS: readonly ModelDescriptor[] = [
  {
    id: 'mock-chat',
    canonicalId: 'mock/chat',
    capabilities: ['chat', 'tools'],
    tiers: ['balanced'],
    pricing: {
      inputPer1k: 0.00015,
      outputPer1k: 0.0006,
      tiers: [
        { fromInputTokens: 0, inputPer1k: 0.00015, outputPer1k: 0.0006 },
        { fromInputTokens: 32_000, inputPer1k: 0.0003, outputPer1k: 0.0012 },
      ],
    },
    targets: [
      {
        provider: 'omlx',
        model: 'gemma-4-e4b-it-4bit',
        weight: 2,
        region: 'local',
        health: { state: 'healthy', inFlight: 0, observedAt: NOW },
      },
      { provider: 'openai', model: 'gpt-5-mini', weight: 1, region: 'us' },
    ],
  },
  {
    id: 'embed-small',
    canonicalId: 'mock/embed',
    capabilities: ['embedding'],
    tiers: ['utility'],
    targets: [{ provider: 'omlx', model: 'bge-small', weight: 1 }],
  },
]

/** A valid generation from the fixtures. */
function source(generation: number): RegistryBundleSource {
  return { generation, providers: PROVIDERS, models: MODELS }
}

/** A signed envelope built without the producer's validation. */
function unsigned(
  generation: number,
  models: readonly ModelDescriptor[],
  expiresAt?: string,
): UnsignedRegistryBundle {
  return {
    format: REGISTRY_BUNDLE_FORMAT,
    alg: REGISTRY_BUNDLE_ALG,
    generation,
    issuedAt: NOW,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    kid: 'registry-test',
    providers: PROVIDERS,
    models,
    virtualModels: [],
  }
}

describe('registry bundle producer', () => {
  it('builds a signed envelope and exports it as JSON', () => {
    const bundle = buildRegistryBundle(source(1), KEYS.signer, { issuedAt: NOW, kid: 'registry-test' })
    expect(bundle.format).toBe(REGISTRY_BUNDLE_FORMAT)
    expect(bundle.alg).toBe(REGISTRY_BUNDLE_ALG)
    expect(bundle.generation).toBe(1)
    expect(bundle.issuedAt).toBe(NOW)
    expect(bundle.kid).toBe('registry-test')
    expect(bundle.signature.length).toBeGreaterThan(0)

    const parsed = JSON.parse(exportRegistryBundle(source(1), KEYS.signer, {
      issuedAt: NOW,
      kid: 'registry-test',
    })) as unknown
    const check = verifyRegistryBundle(parsed, KEYS.verifier, { now: AT })
    expect(check.ok).toBe(true)
  })

  it('is deterministic for one snapshot and one issue instant', () => {
    const options = { issuedAt: NOW, kid: 'registry-test' }
    expect(exportRegistryBundle(source(1), KEYS.signer, options))
      .toBe(exportRegistryBundle(source(1), KEYS.signer, options))
  })

  it('refuses a target that names an unknown provider before signing', () => {
    const models: readonly ModelDescriptor[] = [
      { ...MODELS[0]!, targets: [...MODELS[0]!.targets, { provider: 'ghost' }] },
    ]
    expect(() => buildRegistryBundle({ generation: 1, providers: PROVIDERS, models }, KEYS.signer))
      .toThrow(RegistryBundleError)
    expect(() => buildRegistryBundle({ generation: 1, providers: PROVIDERS, models }, KEYS.signer))
      .toThrow(/unknown provider "ghost"/)
  })

  it('refuses duplicate model ids, duplicate providers, and malformed pricing', () => {
    expect(() => buildRegistryBundle({
      generation: 1,
      providers: PROVIDERS,
      models: [...MODELS, MODELS[0]!],
    }, KEYS.signer)).toThrow(/declared twice/)

    expect(() => buildRegistryBundle({
      generation: 1,
      providers: [...PROVIDERS, PROVIDERS[0]!],
      models: MODELS,
    }, KEYS.signer)).toThrow(/provider "omlx" is declared twice/)

    const unpriced: readonly ModelDescriptor[] = [
      { ...MODELS[0]!, pricing: { inputPer1k: -1, outputPer1k: 0.0006 } },
    ]
    expect(() => buildRegistryBundle({ generation: 1, providers: PROVIDERS, models: unpriced }, KEYS.signer))
      .toThrow(/pricing.inputPer1k/)
  })

  it('refuses an expiry that is not after the issue instant', () => {
    expect(() => buildRegistryBundle(source(1), KEYS.signer, {
      issuedAt: NOW,
      expiresAt: NOW,
    })).toThrow(/expiresAt must be after the issuedAt/)
  })
})

describe('registry bundle consumer', () => {
  it('round-trips build → export → verify → apply, preserving providers and targets', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    const parsed = JSON.parse(exportRegistryBundle(source(1), KEYS.signer, {
      issuedAt: NOW,
      kid: 'registry-test',
    })) as unknown

    const result = installer.install(parsed)

    expect(result).toMatchObject({ applied: true, generation: 1 })
    expect(installer.installedGeneration).toBe(1)
    expect(registry.generation).toBe('gen-1')
    expect(registry.allProviders).toEqual(PROVIDERS)
    expect(registry.all).toEqual(MODELS)
    expect(registry.get('mock-chat')?.targets).toEqual(MODELS[0]?.targets)
    expect(installer.lastRejection).toBeUndefined()
  })

  it('leaves the previous generation intact when one target is invalid, and records why', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    installer.install(signRegistryBundle(unsigned(1, MODELS), KEYS.signer))

    const invalidModels: readonly ModelDescriptor[] = [
      { ...MODELS[0]!, targets: [...MODELS[0]!.targets, { provider: 'ghost' }] },
      MODELS[1]!,
    ]
    // The producer refuses this generation before signing…
    expect(() => buildRegistryBundle({ generation: 2, providers: PROVIDERS, models: invalidModels }, KEYS.signer))
      .toThrow(/unknown provider "ghost"/)

    // …and a signed bundle that escaped a buggy producer still fails at the boundary.
    const result = installer.install(signRegistryBundle(unsigned(2, invalidModels), KEYS.signer))

    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('invalid')
    expect(result.rejection?.reason).toContain('ghost')
    expect(installer.installedGeneration).toBe(1)
    expect(registry.generation).toBe('gen-1')
    expect(registry.all).toEqual(MODELS)
    expect(installer.lastRejectionReason).toContain('ghost')
    expect(installer.status()).toMatchObject({
      installedGeneration: 1,
      registryGeneration: 'gen-1',
      providers: 2,
      models: 2,
      lastRejection: { code: 'invalid' },
    })
  })

  it('re-validates pricing even when the signature is valid', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    const badPricing: readonly ModelDescriptor[] = [
      { ...MODELS[0]!, pricing: { inputPer1k: 0.00015, outputPer1k: -1 } },
    ]

    const result = installer.install(signRegistryBundle(unsigned(1, badPricing), KEYS.signer))

    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('invalid')
    expect(result.rejection?.reason).toContain('pricing.outputPer1k')
    expect(registry.all).toEqual([])
    expect(registry.generation).toBe('gen-0')
  })

  it('refuses a tampered payload at the boundary', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    installer.install(signRegistryBundle(unsigned(1, MODELS), KEYS.signer))

    const tampered = JSON.parse(JSON.stringify(signRegistryBundle(unsigned(2, MODELS), KEYS.signer))) as {
      models: { id: string; latencyMs?: number }[]
    }
    const first = tampered.models.find(model => model.id === 'mock-chat')
    if (first === undefined) throw new Error('fixture model missing')
    first.latencyMs = 7

    expect(verifyRegistryBundle(tampered, KEYS.verifier, { now: AT })).toMatchObject({
      ok: false,
      code: 'tampered',
    })
    const result = installer.install(tampered)
    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('tampered')
    expect(registry.generation).toBe('gen-1')
    expect(registry.get('mock-chat')?.latencyMs).toBeUndefined()
    expect(installer.lastRejectionReason).toContain('does not verify')
  })

  it('refuses a bundle signed by a key it does not trust', () => {
    // Same `kid`, different key: the refusal must be cryptographic, not a
    // name mismatch.
    const rogue = keys('registry-test')
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    const signedByRogue = buildRegistryBundle(source(1), rogue.signer, {
      issuedAt: NOW,
      kid: 'registry-test',
    })

    const result = installer.install(signedByRogue)

    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('tampered')
    expect(registry.generation).toBe('gen-0')
  })

  it('refuses a downgrade and keeps the newer generation serving', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    installer.install(signRegistryBundle(unsigned(3, MODELS), KEYS.signer))

    const result = installer.install(signRegistryBundle(unsigned(2, MODELS), KEYS.signer))

    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('downgrade')
    expect(result.rejection?.reason).toContain('older than the installed 3')
    expect(installer.installedGeneration).toBe(3)
    expect(registry.generation).toBe('gen-3')
  })

  it('treats the installed generation as an idempotent no-op, not a rejection', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    installer.install(signRegistryBundle(unsigned(1, MODELS), KEYS.signer))

    const again = installer.install(signRegistryBundle(unsigned(1, MODELS), KEYS.signer))

    expect(again.applied).toBe(false)
    expect(again.rejection).toBeUndefined()
    expect(again.reason).toContain('already installed')
    expect(installer.lastRejection).toBeUndefined()
  })

  it('refuses an expired bundle even when the signature holds', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    const expired = buildRegistryBundle(source(1), KEYS.signer, {
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-02T00:00:00.000Z',
      kid: 'registry-test',
    })

    expect(verifyRegistryBundle(expired, KEYS.verifier, { now: AT })).toMatchObject({
      ok: false,
      code: 'expired',
    })
    const result = installer.install(expired)
    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('expired')
    expect(result.rejection?.reason).toContain('2026-01-02')
    expect(registry.generation).toBe('gen-0')
    expect(installer.status().lastRejection?.code).toBe('expired')
  })

  it('refuses a malformed envelope', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })

    expect(installer.install({ hello: 'world' })).toMatchObject({
      applied: false,
      rejection: { code: 'malformed' },
    })
    expect(installer.install('not a bundle')).toMatchObject({
      applied: false,
      rejection: { code: 'malformed' },
    })
  })

  it('clears the recorded rejection after a valid generation commits', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: KEYS.verifier, now: AT })
    installer.install(signRegistryBundle(unsigned(1, MODELS), KEYS.signer))
    installer.install(signRegistryBundle(unsigned(1, MODELS), KEYS.signer))
    expect(installer.install({}).rejection?.code).toBe('malformed')
    expect(installer.lastRejection?.code).toBe('malformed')

    const result = installer.install(signRegistryBundle(unsigned(2, MODELS), KEYS.signer))

    expect(result).toMatchObject({ applied: true, generation: 2 })
    expect(installer.lastRejection).toBeUndefined()
    expect(registry.generation).toBe('gen-2')
  })
})
