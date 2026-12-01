// SPDX-License-Identifier: Apache-2.0
/**
 * Virtual models in the signed registry bundle.
 *
 * Virtual models are registry data and must travel **inside** the signature,
 * not beside it: a key names `v_chat`, and a generation that shipped the models
 * without the VMs would leave every referencing key resolving to nothing. The
 * format bump from 2 to 3 is what makes that fail closed — a v2 reader refuses
 * the whole bundle instead of installing half of it (D87).
 *
 * The tests pin four properties: the round trip preserves the VMs; a VM the
 * registry would reject is rejected before signing; one changed byte in a VM
 * entry breaks the signature; and the installer always forwards the bundle's
 * VMs — including an empty list — to `applyBundle`.
 */

import { generateKeyPairSync, sign as signWith, verify as verifyWith } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildRegistryBundle,
  isRegistryBundle,
  ModelRegistry,
  REGISTRY_BUNDLE_FORMAT,
  RegistryBundleError,
  RegistryBundleInstaller,
  registryBundlePayload,
  signRegistryBundle,
  validateRegistryBundleSource,
  verifyRegistryBundle,
} from '@aifudogs/gateway-registry'
import type {
  BundleSwapOptions,
  ModelDescriptor,
  ModelProvider,
  RegistryBundleSigner,
  RegistryBundleSource,
  RegistryBundleVerifier,
  UnsignedRegistryBundle,
  VirtualModel,
} from '@aifudogs/gateway-registry'

const NOW = '2026-11-12T00:00:00.000Z'
const AT = (): Date => new Date('2026-11-12T00:00:01.000Z')

const { privateKey, publicKey } = generateKeyPairSync('ed25519')

const SIGNER: RegistryBundleSigner = {
  kid: 'registry-test',
  sign: canonical => signWith(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64'),
}

const VERIFIER: RegistryBundleVerifier = {
  verify: (canonical, signature, kid) => {
    if (kid !== undefined && kid !== 'registry-test') return false
    try {
      return verifyWith(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(signature, 'base64'))
    } catch {
      return false
    }
  },
}

const PROVIDERS: readonly ModelProvider[] = [
  { id: 'azure-us', protocol: 'openai', region: 'us' },
  { id: 'azure-eu', protocol: 'openai', region: 'eu' },
]

const MODELS: readonly ModelDescriptor[] = [
  {
    id: 'gpt-4o',
    capabilities: ['chat'],
    targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }],
  },
  { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'azure-us' }] },
]

const VIRTUAL_MODELS: readonly VirtualModel[] = [
  {
    id: 'v_chat',
    upstreamRouting: { strategy: 'round_robin' },
    models: [{ model: 'gpt-4o', providers: ['azure-eu', 'azure-us'] }],
  },
]

/** A generation from the fixtures. */
function source(
  generation: number,
  virtualModels: readonly VirtualModel[] | undefined = VIRTUAL_MODELS,
): RegistryBundleSource {
  return {
    generation,
    providers: PROVIDERS,
    models: MODELS,
    ...(virtualModels !== undefined ? { virtualModels } : {}),
  }
}

/** A signed bundle from the fixtures. */
function bundleOf(generation: number, virtualModels: readonly VirtualModel[] | undefined = VIRTUAL_MODELS) {
  return buildRegistryBundle(source(generation, virtualModels), SIGNER, { issuedAt: NOW, kid: 'registry-test' })
}

/** An envelope built without the producer's validation. */
function unsigned(generation: number, virtualModels: readonly VirtualModel[]): UnsignedRegistryBundle {
  return {
    format: REGISTRY_BUNDLE_FORMAT,
    alg: 'Ed25519',
    generation,
    issuedAt: NOW,
    kid: 'registry-test',
    providers: PROVIDERS,
    models: MODELS,
    virtualModels,
  }
}

describe('the registry bundle format', () => {
  it('is format 3', () => {
    expect(REGISTRY_BUNDLE_FORMAT).toBe(3)
  })

  it('always carries a virtualModels list, empty when the source omits one', () => {
    const bundle = buildRegistryBundle(
      { generation: 1, providers: PROVIDERS, models: MODELS },
      SIGNER,
      { issuedAt: NOW },
    )
    expect(bundle.virtualModels).toEqual([])
    expect(registryBundlePayload(bundle)).toContain('"virtualModels":[]')
    expect(registryBundlePayload(bundle)).not.toContain('"groups"')
  })

  it('reads a `groups:` source alias and writes `virtualModels` only', () => {
    const bundle = buildRegistryBundle(
      { generation: 1, providers: PROVIDERS, models: MODELS, groups: VIRTUAL_MODELS },
      SIGNER,
      { issuedAt: NOW },
    )
    expect(bundle.virtualModels).toEqual(VIRTUAL_MODELS)
    expect('groups' in bundle).toBe(false)
  })

  it.each([1, 2])('refuses a format-%s bundle whole', (format) => {
    const legacy = { ...bundleOf(1), format }

    expect(isRegistryBundle(legacy)).toBe(false)
    expect(verifyRegistryBundle(legacy, VERIFIER, { now: AT })).toMatchObject({
      ok: false,
      code: 'malformed',
    })
  })

  it('is refused by the format-2 reader it replaces', () => {
    // The v2 reader's rule, pinned: it accepted only `format === 2` and read a
    // `groups` field. The code it replaces is gone, so the contract is asserted
    // directly instead of pretending the old module still exists.
    const readsFormat2 = (candidate: unknown): boolean =>
      typeof candidate === 'object'
      && candidate !== null
      && (candidate as { format?: unknown }).format === 2

    expect(readsFormat2(bundleOf(1))).toBe(false)
  })

  it('refuses a format-3 envelope with no virtualModels list as malformed', () => {
    const { virtualModels: _virtualModels, ...without } = bundleOf(1)

    expect(isRegistryBundle(without)).toBe(false)
    expect(verifyRegistryBundle(without, VERIFIER, { now: AT })).toMatchObject({
      ok: false,
      code: 'malformed',
    })
  })

  it('does not accept a v2 `groups` field as a substitute for virtualModels', () => {
    const { virtualModels: _virtualModels, ...rest } = bundleOf(1)
    const legacyField = { ...rest, groups: VIRTUAL_MODELS }

    expect(isRegistryBundle(legacyField)).toBe(false)
    expect(verifyRegistryBundle(legacyField, VERIFIER, { now: AT })).toMatchObject({
      ok: false,
      code: 'malformed',
    })
  })
})

describe('virtual models in the producer', () => {
  it('signs the virtual models with the rest of the generation', () => {
    const bundle = bundleOf(1)

    expect(bundle.virtualModels).toEqual(VIRTUAL_MODELS)
    expect(registryBundlePayload(bundle)).toContain('"v_chat"')
    expect(registryBundlePayload(bundle)).toContain('"round_robin"')
    expect(verifyRegistryBundle(bundle, VERIFIER, { now: AT })).toMatchObject({ ok: true })
  })

  it('refuses a VM that names an unknown model, naming the VM and the reason', () => {
    const virtualModels: readonly VirtualModel[] = [{ id: 'v_ghost', models: [{ model: 'ghost-model' }] }]

    expect(() => bundleOf(1, virtualModels)).toThrow(RegistryBundleError)
    expect(() => bundleOf(1, virtualModels))
      .toThrow(/virtual model "v_ghost".*unknown model "ghost-model"/)
    expect(validateRegistryBundleSource(source(1, virtualModels))).toContain('v_ghost')
  })

  it('refuses a VM entry that names a provider its model does not target', () => {
    const virtualModels: readonly VirtualModel[] = [
      { id: 'v_chat', models: [{ model: 'embed', providers: ['azure-eu'] }] },
    ]

    expect(() => bundleOf(1, virtualModels))
      .toThrow(/virtual model "v_chat".*provider "azure-eu", which is not a target/)
  })

  it('refuses a VM whose id is outside the first-segment grammar', () => {
    const virtualModels: readonly VirtualModel[] = [{ id: 'V Chat', models: [{ model: 'gpt-4o' }] }]

    expect(() => bundleOf(1, virtualModels)).toThrow(/virtual model "V Chat".*lower-case, slash-free segment/)
  })

  it('refuses a duplicate VM id and a VM with no entries', () => {
    expect(() => bundleOf(1, [
      { id: 'v_chat', models: [{ model: 'gpt-4o' }] },
      { id: 'v_chat', models: [{ model: 'embed' }] },
    ])).toThrow(/virtual model "v_chat".*duplicate virtual-model id/)

    expect(() => bundleOf(1, [{ id: 'v_chat', models: [] }]))
      .toThrow(/virtual model "v_chat".*at least one model entry/)
  })

  it('refuses a VM whose maxAttempts is outside 1..10', () => {
    const virtualModels: readonly VirtualModel[] = [{ id: 'v_chat', models: [{ model: 'gpt-4o' }], maxAttempts: 11 }]

    expect(() => bundleOf(1, virtualModels)).toThrow(/virtual model "v_chat".*maxAttempts/)
  })

  it('refuses a VM with an unknown upstream-routing strategy', () => {
    const virtualModels: readonly VirtualModel[] = [{
      id: 'v_chat',
      models: [{ model: 'gpt-4o' }],
      upstreamRouting: { strategy: 'cost' as 'round_robin' },
    }]

    expect(() => bundleOf(1, virtualModels)).toThrow(/virtual model "v_chat".*strategy "cost"/)
  })
})

describe('virtual models in the consumer', () => {
  it('round-trips build → verify → install, preserving the virtual models', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: VERIFIER, now: AT })

    const result = installer.install(bundleOf(1))

    expect(result).toMatchObject({ applied: true, generation: 1 })
    expect(registry.virtualModels).toEqual(VIRTUAL_MODELS)
    expect(registry.virtualModel('v_chat')).toEqual(VIRTUAL_MODELS[0])
  })

  it('forwards the bundle virtual models to applyBundle', () => {
    const captured: Array<readonly VirtualModel[] | undefined> = []
    const registry = {
      applyBundle(_models: readonly ModelDescriptor[], options: BundleSwapOptions = {}) {
        captured.push(options.virtualModels)
        return { generation: 'gen-1', models: [], virtualModels: [], groups: [] }
      },
    } as unknown as ModelRegistry
    const installer = new RegistryBundleInstaller({ registry, verifier: VERIFIER, now: AT })

    expect(installer.install(bundleOf(1)).applied).toBe(true)
    expect(captured).toEqual([VIRTUAL_MODELS])
  })

  it('clears the previous generation\'s virtual models when the next bundle carries none', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: VERIFIER, now: AT })

    installer.install(signRegistryBundle(unsigned(1, VIRTUAL_MODELS), SIGNER))
    expect(registry.virtualModel('v_chat')).toBeDefined()

    installer.install(signRegistryBundle(unsigned(2, []), SIGNER))
    expect(registry.virtualModels).toEqual([])
    expect(registry.virtualModel('v_chat')).toBeUndefined()
  })

  it('refuses a tampered virtual-model entry at the boundary and keeps the serving generation', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: VERIFIER, now: AT })
    installer.install(signRegistryBundle(unsigned(1, VIRTUAL_MODELS), SIGNER))

    const tampered = JSON.parse(JSON.stringify(signRegistryBundle(unsigned(2, VIRTUAL_MODELS), SIGNER))) as {
      virtualModels: { models: { providers?: string[] }[] }[]
    }
    const entry = tampered.virtualModels[0]?.models[0]
    if (entry === undefined) throw new Error('fixture virtual model missing')
    // One byte in the provider order would silently change which upstream a VM
    // request reaches first; the signature must refuse it.
    entry.providers = ['azure-us', 'azure-eu']

    expect(verifyRegistryBundle(tampered, VERIFIER, { now: AT })).toMatchObject({
      ok: false,
      code: 'tampered',
    })
    const result = installer.install(tampered)

    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('tampered')
    expect(registry.generation).toBe('gen-1')
    expect(registry.virtualModels).toEqual(VIRTUAL_MODELS)
  })

  it('refuses a signed but invalid virtual model as an invalid generation', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({ registry, verifier: VERIFIER, now: AT })
    const invalid: readonly VirtualModel[] = [{ id: 'v_chat', models: [{ model: 'ghost-model' }] }]

    const result = installer.install(signRegistryBundle(unsigned(1, invalid), SIGNER))

    expect(result.applied).toBe(false)
    expect(result.rejection?.code).toBe('invalid')
    expect(result.rejection?.reason).toContain('v_chat')
    expect(result.rejection?.reason).toContain('ghost-model')
    expect(registry.generation).toBe('gen-0')
    expect(registry.virtualModels).toEqual([])
  })
})
