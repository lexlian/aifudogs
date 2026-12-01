// SPDX-License-Identifier: Apache-2.0
/**
 * The registry bundle's validation surface.
 *
 * `bundle.spec.ts` proves the round trip and the four consumer refusals. This
 * file pins the producer's per-field checks — every one of them rejects the
 * whole generation — the envelope shape the consumer accepts, and the promise
 * that a failed swap is recorded rather than thrown.
 */

import { describe, expect, it } from 'vitest'
import {
  buildRegistryBundle,
  ModelRegistry,
  RegistryBundleInstaller,
  registryBundlePayload,
  validateRegistryBundleSource,
  verifyRegistryBundle,
} from '@aifudogs/gateway-registry'
import type {
  ModelDescriptor,
  ModelProvider,
  RegistryBundleSigner,
  RegistryBundleSource,
  RegistryBundleVerifier,
} from '@aifudogs/gateway-registry'

const NOW = '2026-11-12T00:00:00.000Z'

const PROVIDER: ModelProvider = { id: 'local', protocol: 'openai' }

const MODEL: ModelDescriptor = {
  id: 'chat',
  capabilities: ['chat'],
  targets: [{ provider: 'local', model: 'upstream' }],
}

const SIGNER: RegistryBundleSigner = { kid: 'test-key', sign: () => 'signature' }

const VERIFIER: RegistryBundleVerifier = { verify: () => true }

/** A generation from the fixtures, with the models under test. */
function source(models: readonly ModelDescriptor[], providers: readonly ModelProvider[] = [PROVIDER]): RegistryBundleSource {
  return { generation: 1, providers, models }
}

describe('registry bundle descriptor validation', () => {
  const rows: ReadonlyArray<readonly [string, ModelDescriptor, RegExp]> = [
    [
      'an unknown price source',
      { ...MODEL, priceSource: 'free' as never },
      /unknown priceSource "free"/,
    ],
    [
      'a registry price source with no pricing block',
      { ...MODEL, priceSource: 'registry' },
      /selects the registry price source but has no pricing block/,
    ],
    [
      'a catalog price source carrying a shadow pricing block',
      { ...MODEL, priceSource: 'catalog', pricing: { inputPer1k: 0, outputPer1k: 0 } },
      /must not carry a shadow pricing block/,
    ],
    [
      'an invalid optional price field',
      { ...MODEL, pricing: { inputPer1k: 0, outputPer1k: 0, cacheReadPer1k: -1 } },
      /invalid "pricing\.cacheReadPer1k"/,
    ],
    [
      'an unknown pricing currency',
      { ...MODEL, pricing: { currency: 'EUR' } },
      /invalid "pricing\.currency"/,
    ],
    [
      'an unknown billing currency',
      { ...MODEL, pricing: { inputPer1k: 0, outputPer1k: 0, billingCurrency: 'EUR' } },
      /invalid "pricing\.billingCurrency"/,
    ],
    [
      'a pricing block with neither rates nor a currency',
      { ...MODEL, pricing: {} },
      /currency-only pricing block/,
    ],
    [
      'an invalid pricing tier rate',
      {
        ...MODEL,
        pricing: {
          inputPer1k: 0,
          outputPer1k: 0,
          tiers: [{ fromInputTokens: 0, inputPer1k: 0, outputPer1k: -1 }],
        },
      },
      /invalid pricing\.tiers\[0\] rate/,
    ],
    [
      'an invalid optional pricing tier field',
      {
        ...MODEL,
        pricing: {
          inputPer1k: 0,
          outputPer1k: 0,
          tiers: [{ fromInputTokens: 0, inputPer1k: 0, outputPer1k: 0, cacheWrite12hPer1k: -1 }],
        },
      },
      /invalid pricing\.tiers\[0\]\.cacheWrite12hPer1k/,
    ],
    ['an empty id', { ...MODEL, id: '' }, /a model needs a non-empty "id"/],
    ['an empty canonicalId', { ...MODEL, canonicalId: '' }, /has an empty "canonicalId"/],
    ['no capability', { ...MODEL, capabilities: [] }, /needs at least one capability/],
    [
      'an unknown capability',
      { ...MODEL, capabilities: ['telepathy' as never] },
      /declares the unknown capability "telepathy"/,
    ],
    ['no target', { ...MODEL, targets: [] }, /needs at least one target/],
    [
      'a cache minimum that is not a non-negative integer',
      { ...MODEL, cache: { minPrefixTokens: -1 } },
      /invalid "cache\.minPrefixTokens"/,
    ],
    [
      'a cache increment of zero',
      { ...MODEL, cache: { increment: 0 } },
      /invalid "cache\.increment"/,
    ],
    [
      'an unknown cache style',
      { ...MODEL, cache: { style: 'telepathy' as never } },
      /unknown "cache\.style" "telepathy"/,
    ],
    [
      'an unknown cache field',
      { ...MODEL, cache: { minPrefixToken: 256 } as never },
      /unknown cache field "minPrefixToken"/,
    ],
    [
      'a target with an empty provider',
      { ...MODEL, targets: [{ provider: '', model: 'upstream' }] },
      /needs targets\[0\]\.provider/,
    ],
    [
      'a negative target weight',
      { ...MODEL, targets: [{ provider: 'local', model: 'upstream', weight: -1 }] },
      /invalid targets\[0\]\.weight/,
    ],
    [
      'an unknown health state',
      {
        ...MODEL,
        targets: [{
          provider: 'local',
          model: 'upstream',
          health: { state: 'melting' as never, inFlight: 0, observedAt: NOW },
        }],
      },
      /unknown health state "melting"/,
    ],
    ['a negative latency', { ...MODEL, latencyMs: -1 }, /invalid "latencyMs"/],
    ['a non-string note', { ...MODEL, notes: 42 as never }, /an invalid "notes"/],
    ['an empty note', { ...MODEL, notes: '   ' }, /an empty "notes"/],
    ['a note over 240 characters', { ...MODEL, notes: 'x'.repeat(241) }, /"notes" longer than 240 characters/],
  ]

  it.each(rows)('refuses a model with %s before signing', (_name, model, pattern) => {
    expect(() => buildRegistryBundle(source([model]), SIGNER)).toThrow(pattern)
  })

  it('signs a currency-only pricing block without inventing a rate', () => {
    const bundle = buildRegistryBundle(source([{
      ...MODEL,
      pricing: { currency: 'CNY', billingCurrency: 'USD' },
    }]), SIGNER, { issuedAt: NOW })
    expect(bundle.models[0]?.pricing).toEqual({ currency: 'CNY', billingCurrency: 'USD' })
    expect(bundle.models[0]?.pricing?.inputPer1k).toBeUndefined()
    expect(verifyRegistryBundle(bundle, VERIFIER).ok).toBe(true)
  })

  it('carries an optional note inside the signed bundle and round-trips it', () => {
    const notes = 'Local runtime: wake the model before a traffic spike.'
    const bundle = buildRegistryBundle(source([{ ...MODEL, notes }]), SIGNER, { issuedAt: NOW })

    expect(bundle.models[0]?.notes).toBe(notes)
    // The note is covered by the signature, not appended after signing.
    expect(registryBundlePayload(bundle)).toContain(notes)
    expect(verifyRegistryBundle(bundle, VERIFIER).ok).toBe(true)
    expect(bundle.models[0]?.notes).toBe(notes)
  })
})

describe('registry bundle source validation', () => {
  const rows: ReadonlyArray<readonly [string, RegistryBundleSource, RegExp]> = [
    [
      'a negative generation',
      { ...source([MODEL]), generation: -1 },
      /non-negative integer "generation"/,
    ],
    [
      'no providers list',
      { ...source([MODEL]), providers: undefined as never },
      /needs a "providers" list/,
    ],
    [
      'no models list',
      { ...source([MODEL]), models: undefined as never },
      /needs a "models" list/,
    ],
    [
      'a provider with no id',
      source([MODEL], [{ id: '', protocol: 'openai' }]),
      /a provider needs a non-empty "id"/,
    ],
    [
      'a provider with an unknown protocol',
      source([MODEL], [{ id: 'local', protocol: 'grpc' as never }]),
      /unknown protocol "grpc"/,
    ],
    ['no model at all', source([]), /needs at least one model/],
  ]

  it.each(rows)('refuses %s', (_name, candidate, pattern) => {
    expect(() => buildRegistryBundle(candidate, SIGNER)).toThrow(pattern)
  })

  it('runs the caller-supplied validator last', () => {
    expect(validateRegistryBundleSource(source([MODEL]), () => 'the tenant policy forbids it'))
      .toBe('the tenant policy forbids it')
  })
})

describe('registry bundle envelope checks', () => {
  it('refuses an unparseable issuedAt and expiresAt', () => {
    expect(() => buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: 'yesterday' }))
      .toThrow(/the issuedAt "yesterday" is not an instant/)
    expect(() => buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW, expiresAt: 'tomorrow' }))
      .toThrow(/the expiresAt "tomorrow" is not an instant/)
  })

  it('refuses an empty key identity', () => {
    expect(() => buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW, kid: '' }))
      .toThrow(/non-empty "kid"/)
  })

  it('takes the key identity from the signer, then the default', () => {
    const fromSigner = buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW })
    const fromDefault = buildRegistryBundle(source([MODEL]), { sign: () => 'signature' }, { issuedAt: NOW })

    expect(fromSigner.kid).toBe('test-key')
    expect(fromDefault.kid).toBe('registry')
  })

  it('treats a verifier that throws as a failed signature', () => {
    const bundle = buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW })
    const check = verifyRegistryBundle(bundle, {
      verify: () => {
        throw new Error('the signature is not base64')
      },
    })

    expect(check).toMatchObject({ ok: false, code: 'tampered' })
  })

  it('evaluates expiry against the system clock when no clock is injected', () => {
    const future = buildRegistryBundle(source([MODEL]), SIGNER, {
      issuedAt: NOW,
      expiresAt: '2999-01-01T00:00:00.000Z',
    })
    const past = buildRegistryBundle(source([MODEL]), SIGNER, {
      issuedAt: '1999-01-01T00:00:00.000Z',
      expiresAt: '2000-01-01T00:00:00.000Z',
    })

    expect(verifyRegistryBundle(future, VERIFIER)).toMatchObject({ ok: true })
    expect(verifyRegistryBundle(past, VERIFIER)).toMatchObject({ ok: false, code: 'expired' })
  })

  it.each([
    ['an unreadable format', { format: 1 }],
    ['a different algorithm', { alg: 'RSA' }],
    ['a fractional generation', { generation: 1.5 }],
    ['a negative generation', { generation: -1 }],
    ['an unparseable issuedAt', { issuedAt: 'soon' }],
    ['an unparseable expiresAt', { expiresAt: 'later' }],
    ['an empty kid', { kid: '' }],
    ['a non-array providers list', { providers: 'none' }],
    ['a non-array models list', { models: 'none' }],
    ['an empty signature', { signature: '' }],
  ] as const)('refuses %s as malformed', (_name, override) => {
    const envelope = buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW })

    expect(verifyRegistryBundle({ ...envelope, ...override }, VERIFIER))
      .toMatchObject({ ok: false, code: 'malformed' })
  })
})

describe('registry bundle install failures', () => {
  /** A registry whose swap always fails, for the installer's never-throws rule. */
  function brokenRegistry(error: unknown): ModelRegistry {
    return {
      generation: 'gen-0',
      all: [],
      allProviders: [],
      applyBundle() {
        throw error
      },
    } as unknown as ModelRegistry
  }

  it('applies the installer validator after the built-in descriptor checks', () => {
    const registry = new ModelRegistry()
    const installer = new RegistryBundleInstaller({
      registry,
      verifier: VERIFIER,
      validate: model => model.id === 'chat' ? 'the tenant policy forbids it' : undefined,
    })

    const result = installer.install(buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW }))

    expect(result).toMatchObject({ applied: false, rejection: { code: 'invalid' } })
    expect(result.rejection?.reason).toContain('the tenant policy forbids it')
    expect(registry.all).toEqual([])
  })

  it('reports a committed generation to the install callback', () => {
    const registry = new ModelRegistry()
    const statuses: number[] = []
    const installer = new RegistryBundleInstaller({
      registry,
      verifier: VERIFIER,
      onInstall: status => statuses.push(status.installedGeneration ?? -1),
    })

    const result = installer.install(buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW }))

    expect(result).toMatchObject({ applied: true, generation: 1 })
    expect(statuses).toEqual([1])
  })

  it('records a swap failure as an invalid refusal with the error message', () => {
    const installer = new RegistryBundleInstaller({
      registry: brokenRegistry(new Error('catalog offline')),
      verifier: VERIFIER,
    })
    const result = installer.install(buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW }))

    expect(result).toMatchObject({ applied: false, rejection: { code: 'invalid' } })
    expect(result.rejection?.reason).toBe('catalog offline')
  })

  it('stringifies a swap failure that is not an Error', () => {
    const installer = new RegistryBundleInstaller({
      registry: brokenRegistry('catalog offline'),
      verifier: VERIFIER,
    })
    const result = installer.install(buildRegistryBundle(source([MODEL]), SIGNER, { issuedAt: NOW }))

    expect(result.rejection?.reason).toBe('catalog offline')
  })
})
