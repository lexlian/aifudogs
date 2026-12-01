// SPDX-License-Identifier: Apache-2.0
/**
 * The registry file's refusals, the draft generator's refusals, and the control
 * plane's registry and admin wiring.
 *
 * The properties are the ones an operator depends on when the three surfaces
 * meet: a malformed `registry.yaml` names the exact field it rejected instead
 * of half-loading, the draft generator never guesses a capability, and a
 * persisted registry row is checked (generation + content digest) before it is
 * trusted again — with no registry key anywhere.
 *
 * Every listener is started on port 0, and the only fixed value is the admin
 * token the test configures.
 */

import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Ed25519Signer } from '@aifudogs/gateway-audit'
import { SqliteAdminAudit, SqliteDatabase, SqliteSessionStore } from '@aifudogs/gateway-control'
import type { FederatedClaims } from '@aifudogs/gateway-identity'
import { initI18n } from '@aifudogs/gateway-i18n'
import { DEFAULT_ROLES } from '@aifudogs/gateway-policy'
import { buildRegistryBundle, buildRegistryDocument, registryDocumentDigest } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, RegistryBundleDocument } from '@aifudogs/gateway-registry'
import { StartupError } from '../src/diagnostics.ts'
import type { CliConfig } from '../src/config.ts'
import { DEFAULT_REGISTRY_PATH, loadRegistry, validateRegistryModel } from '../src/registry-config.ts'
import { buildDraft, parseCatalogue, parseDiscovered } from '../src/commands/registry-generate.ts'
import { runControlServe, startControlPlane } from '../src/control.ts'
import type { RunningControlPlane } from '../src/control.ts'

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

beforeEach(() => {
  // A generated token and a per-process secret are the defaults under test;
  // an inherited environment would silently change them.
  vi.stubEnv('AIFUDOGS_CONTROL_ADMIN_KEY', undefined)
  vi.stubEnv('AIFUDOGS_SCIM_TOKEN', undefined)
  vi.stubEnv('AIFUDOGS_CONSOLE_DIR', undefined)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-control-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** Capture the startup error a synchronous call raised. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

/** Await a run that must fail, and return the diagnostic. */
async function startupFailure(run: Promise<unknown>): Promise<StartupError> {
  try {
    await run
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

/** Write a registry document and return its path. */
async function writeRegistry(directory: string, lines: readonly string[]): Promise<string> {
  const path = join(directory, DEFAULT_REGISTRY_PATH)
  await writeFile(path, `${lines.join('\n')}\n`)
  return path
}

const PROVIDERS_HEADER = [
  'providers:',
  '  - id: p',
  '    protocol: openai',
]

/** A model that passes the descriptor checks, so a test can vary one field. */
function descriptor(overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id: 'm',
    capabilities: ['chat'],
    targets: [{ provider: 'p', weight: 1 }],
    ...overrides,
  }
}

describe('the registry descriptor validator', () => {
  it('names the field that makes a descriptor unusable', () => {
    expect(validateRegistryModel(descriptor())).toBeUndefined()
    expect(validateRegistryModel(descriptor({
      canonicalId: '',
    }))).toMatch(/empty "canonicalId"/)
    expect(validateRegistryModel(descriptor({
      targets: [{ provider: 'p', health: { state: 'broken' as 'healthy' } }],
    }))).toMatch(/unknown health state "broken"/)
    expect(validateRegistryModel(descriptor({ latencyMs: -1 }))).toMatch(/invalid "latencyMs"/)
  })

  it('refuses a price source that contradicts the pricing block', () => {
    expect(validateRegistryModel(descriptor({
      priceSource: 'guess' as 'auto',
    }))).toMatch(/unknown priceSource "guess"/)

    // `registry` without a price is unpriced-by-accident.
    expect(validateRegistryModel(descriptor({
      priceSource: 'registry',
    }))).toMatch(/no pricing block/)

    // `catalog` with a price is two sources of truth for one number.
    expect(validateRegistryModel(descriptor({
      priceSource: 'catalog',
      pricing: { inputPer1k: 0.1, outputPer1k: 0.2 },
    }))).toMatch(/shadow pricing block/)

    expect(validateRegistryModel(descriptor({
      priceSource: 'auto',
      pricing: { inputPer1k: 0.1, outputPer1k: 0.2 },
    }))).toBeUndefined()

    // A currency-only block declares no price, so neither price source rule
    // applies to it beyond the usual "no shadow block under catalog" check.
    expect(validateRegistryModel(descriptor({
      pricing: { currency: 'CNY', billingCurrency: 'USD' },
    }))).toBeUndefined()
    expect(validateRegistryModel(descriptor({
      priceSource: 'registry',
      pricing: { currency: 'CNY' },
    }))).toBeUndefined()
    expect(validateRegistryModel(descriptor({
      pricing: { currency: 'EUR' },
    }))).toMatch(/pricing\.currency/)
  })

  it('refuses a negative optional rate and a negative tier rate', () => {
    expect(validateRegistryModel(descriptor({
      pricing: { inputPer1k: 0.1, outputPer1k: 0.2, cacheReadPer1k: -1 },
    }))).toMatch(/pricing\.cacheReadPer1k/)
    expect(validateRegistryModel(descriptor({
      pricing: {
        inputPer1k: 0.1,
        outputPer1k: 0.2,
        tiers: [{ fromInputTokens: 1000, inputPer1k: 0.1, outputPer1k: -0.2 }],
      },
    }))).toMatch(/pricing\.tiers\[0\] rate/)
  })
})

describe('the registry file parser', () => {
  it('refuses a provider entry that is not a mapping, has no id, or has an unknown field', async () => {
    const directory = await workspace()

    let path = await writeRegistry(directory, [
      'providers:',
      '  - just-a-string',
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ])
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0] is string')

    path = await writeRegistry(directory, [
      'providers:',
      '  - protocol: openai',
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ])
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0] has no id')

    path = await writeRegistry(directory, [
      'providers:',
      '  - id: p',
      '    baseURL: http://127.0.0.1:8000/v1',
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ])
    const unknown = startupError(() => loadRegistry(path))
    expect(unknown.diagnostic.cause).toMatch(/unknown descriptor field/)
    expect(unknown.diagnostic.received).toBe('providers[0].baseURL')
  })

  it('refuses a provider endpoint, credential, region or headers of the wrong type', async () => {
    const directory = await workspace()
    const document = (provider: readonly string[]): string[] => [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      ...provider,
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ]

    let path = await writeRegistry(directory, document(['    baseUrl: ""']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].baseUrl')

    path = await writeRegistry(directory, document(['    credentialRef: 5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].credentialRef')

    path = await writeRegistry(directory, document(['    region: 5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].region')

    path = await writeRegistry(directory, document(['    headers:', '      x-tenant: 5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].headers')
  })

  it('refuses a malformed probe block field by field', async () => {
    const directory = await workspace()
    const document = (probe: readonly string[]): string[] => [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      ...probe,
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ]

    let path = await writeRegistry(directory, document(['    probe: enabled']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].probe')

    path = await writeRegistry(directory, document(['    probe:', '      timeout: 5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].probe.timeout')

    path = await writeRegistry(directory, document(['    probe:', '      enabled: 1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].probe.enabled')

    path = await writeRegistry(directory, document(['    probe:', '      required: 1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].probe.required')

    path = await writeRegistry(directory, document(['    probe:', '      healthPath: ""']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].probe.healthPath')

    path = await writeRegistry(directory, document(['    probe:', '      timeoutMs: 1.5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('providers[0].probe.timeoutMs')
  })

  it('refuses a malformed health block field by field', async () => {
    const directory = await workspace()
    const document = (health: readonly string[]): string[] => [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      '    targets:',
      '      - provider: p',
      ...health,
    ]

    let path = await writeRegistry(directory, document(['        health: healthy']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].health')

    path = await writeRegistry(directory, document(['        health:', '          state: healthy', '          since: now']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].health.since')

    path = await writeRegistry(directory, document(['        health:', '          state: fine']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].health.state')

    path = await writeRegistry(directory, document(['        health:', '          state: healthy', '          inFlight: -1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].health.inFlight')

    path = await writeRegistry(directory, document(['        health:', '          state: healthy', '          observedAt: 5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].health.observedAt')
  })

  it('refuses a malformed target entry', async () => {
    const directory = await workspace()
    const document = (target: readonly string[]): string[] => [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      '    targets:',
      ...target,
    ]

    let path = await writeRegistry(directory, document(['      - p']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0] is string')

    path = await writeRegistry(directory, document(['      - provider: p', '        baseUrl: http://x']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].baseUrl')

    path = await writeRegistry(directory, document(['      - provider: p', '        model: ""']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].model')

    path = await writeRegistry(directory, document(['      - provider: p', '        weight: -1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets[0].weight')
  })

  it('refuses a malformed pricing tier', async () => {
    const directory = await workspace()
    const document = (tier: readonly string[]): string[] => [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      '    pricing:',
      '      inputPer1k: 0.1',
      '      outputPer1k: 0.2',
      '      tiers:',
      ...tier,
      '    targets: [{ provider: p }]',
    ]

    let path = await writeRegistry(directory, document(['        - 1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.tiers[0]')

    path = await writeRegistry(directory, document(['        - fromInputTokens: 1', '          inputPer1k: 0.1', '          outputPer1k: 0.2', '          foo: 1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.tiers[0].foo')

    path = await writeRegistry(directory, document(['        - fromInputTokens: 1', '          inputPer1k: 0.1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.tiers[0].outputPer1k')

    path = await writeRegistry(directory, document(['        - fromInputTokens: 1', '          inputPer1k: 0.1', '          outputPer1k: 0.2', '          cacheReadPer1k: -1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.tiers[0].cacheReadPer1k')
  })

  it('refuses a malformed pricing block', async () => {
    const directory = await workspace()
    const document = (pricing: readonly string[]): string[] => [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      '    pricing:',
      ...pricing,
      '    targets: [{ provider: p }]',
    ]

    let path = await writeRegistry(directory, document(['      5']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing')

    path = await writeRegistry(directory, document(['      inputPer1k: 0.1', '      outputPer1k: 0.2', '      cacheWrite12hPer1k: -1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.cacheWrite12hPer1k')

    // An empty tier list is a rate table that never applies.
    path = await writeRegistry(directory, document(['      inputPer1k: 0.1', '      outputPer1k: 0.2', '      tiers: []']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.tiers')
  })

  it('accepts a currency-only pricing block and keeps the model unpriced', async () => {
    const directory = await workspace()
    const path = await writeRegistry(directory, [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      '    pricing:',
      '      currency: CNY',
      '      billingCurrency: USD',
      '    targets: [{ provider: p }]',
    ])
    const loaded = loadRegistry(path)
    expect(loaded.models[0]?.pricing).toEqual({ currency: 'CNY', billingCurrency: 'USD' })
    expect(validateRegistryModel(loaded.models[0]!)).toBeUndefined()
    // No rate means no price: not a zero rate, and not a free model.
    expect(loaded.models[0]?.pricing?.inputPer1k).toBeUndefined()
    expect(loaded.models[0]?.pricing?.outputPer1k).toBeUndefined()
  })

  it('refuses an unknown pricing currency, naming the field', async () => {
    const directory = await workspace()
    const document = (currencyField: string): string[] => [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      '    pricing:',
      '      inputPer1k: 0.1',
      '      outputPer1k: 0.2',
      `      ${currencyField}: EUR`,
      '    targets: [{ provider: p }]',
    ]

    let path = await writeRegistry(directory, document('currency'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.currency')

    path = await writeRegistry(directory, document('billingCurrency'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.billingCurrency')
  })

  it('refuses a malformed descriptor field by field', async () => {
    const directory = await workspace()
    const document = (model: readonly string[]): string[] => [
      ...PROVIDERS_HEADER,
      'models:',
      '  - id: x',
      ...model,
      '    targets: [{ provider: p }]',
    ]

    let path = await writeRegistry(directory, [...PROVIDERS_HEADER, 'models:', '  - just-a-string'])
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0] is string')

    path = await writeRegistry(directory, document(['    foo: 1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].foo')

    path = await writeRegistry(directory, document(['    canonicalId: ""']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].canonicalId')

    path = await writeRegistry(directory, document(['    capabilities: chat']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].capabilities')

    path = await writeRegistry(directory, document(['    capabilities: [chat, 5]']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].capabilities')

    path = await writeRegistry(directory, document(['    tiers: balanced']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].tiers')

    path = await writeRegistry(directory, document(['    tenants: acme']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].tenants')

    path = await writeRegistry(directory, document(['    latencyMs: -1']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].latencyMs')

    path = await writeRegistry(directory, document(['    cache:']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].cache')

    path = await writeRegistry(directory, document(['    cache:', '      minPrefixToken: 256']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].cache.minPrefixToken')

    path = await writeRegistry(directory, document(['    cache:', '      increment: 0']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].cache.increment')

    path = await writeRegistry(directory, document(['    cache:', '      style: telepathy']))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].cache.style')

    path = await writeRegistry(directory, [...PROVIDERS_HEADER, 'models:', '  - id: x', '    targets: []'])
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].targets')
  })

  it('refuses a document that is empty, not a mapping, or names no model list', async () => {
    const directory = await workspace()

    let path = await writeRegistry(directory, [''])
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('an empty document')

    path = await writeRegistry(directory, ['- a', '- b'])
    expect(startupError(() => loadRegistry(path)).diagnostic.expected).toBe('a YAML mapping')

    path = await writeRegistry(directory, [
      'providers: p',
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ])
    expect(startupError(() => loadRegistry(path)).diagnostic.expected).toBe('a "providers" list')
  })

  it('refuses the same provider id twice', async () => {
    const directory = await workspace()
    const path = await writeRegistry(directory, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    targets: [{ provider: p }]',
    ])
    const error = startupError(() => loadRegistry(path))
    expect(error.diagnostic.expected).toBe('one provider per id')
    expect(error.diagnostic.received).toBe('providers.p')
  })

  it('keeps every optional field the file states, and defaults the ones it omits', async () => {
    const directory = await workspace()
    const path = await writeRegistry(directory, [
      'version: 1',
      'providers:',
      '  - id: p',
      '    baseUrl: http://127.0.0.1:8000/v1',
      '    credentialRef: P_KEY',
      '    region: eu',
      '    headers:',
      '      x-tenant: acme',
      '    probe:',
      '      enabled: true',
      'models:',
      '  - id: full',
      '    canonicalId: lab/full',
      '    capabilities: [chat]',
      '    tenants: [acme]',
      '    tiers: [balanced]',
      '    priceSource: auto',
      '    pricing:',
      '      inputPer1k: 0.1',
      '      outputPer1k: 0.2',
      '      cacheReadPer1k: 0.01',
      '      cacheWritePer1k: 0.02',
      '      cacheWrite5mPer1k: 0.03',
      '      cacheWrite30mPer1k: 0.04',
      '      cacheWrite1hPer1k: 0.05',
      '      cacheWrite12hPer1k: 0.06',
      '      reasoningPer1k: 0.07',
      '      tiers:',
      '        - fromInputTokens: 1000',
      '          inputPer1k: 0.1',
      '          outputPer1k: 0.2',
      '          cacheReadPer1k: 0.01',
      '          cacheWritePer1k: 0.02',
      '          cacheWrite5mPer1k: 0.03',
      '          cacheWrite30mPer1k: 0.04',
      '          cacheWrite1hPer1k: 0.05',
      '          cacheWrite12hPer1k: 0.06',
      '          reasoningPer1k: 0.07',
      '    availableFrom: 2026-01-01T00:00:00Z',
      '    availableUntil: 2027-01-01T00:00:00Z',
      '    latencyMs: 50',
      '    targets:',
      '      - provider: p',
      '        model: upstream',
      '        snapshot: snap-1',
      '        region: eu',
      '        weight: 2',
      '        health:',
      '          state: degraded',
      '          inFlight: 3',
      '          observedAt: 2026-01-01T00:00:00Z',
    ])

    const loaded = loadRegistry(path)
    expect(loaded.providers).toEqual([{
      id: 'p',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      credentialRef: 'P_KEY',
      region: 'eu',
      headers: { 'x-tenant': 'acme' },
      probe: { enabled: true },
    }])
    expect(loaded.models[0]).toMatchObject({
      id: 'full',
      canonicalId: 'lab/full',
      tenants: ['acme'],
      priceSource: 'auto',
      availableFrom: '2026-01-01T00:00:00Z',
      availableUntil: '2027-01-01T00:00:00Z',
      latencyMs: 50,
      pricing: {
        inputPer1k: 0.1,
        outputPer1k: 0.2,
        cacheReadPer1k: 0.01,
        cacheWritePer1k: 0.02,
        cacheWrite5mPer1k: 0.03,
        cacheWrite30mPer1k: 0.04,
        cacheWrite1hPer1k: 0.05,
        cacheWrite12hPer1k: 0.06,
        reasoningPer1k: 0.07,
        tiers: [{
          fromInputTokens: 1000,
          inputPer1k: 0.1,
          outputPer1k: 0.2,
          cacheReadPer1k: 0.01,
          cacheWritePer1k: 0.02,
          cacheWrite5mPer1k: 0.03,
          cacheWrite30mPer1k: 0.04,
          cacheWrite1hPer1k: 0.05,
          cacheWrite12hPer1k: 0.06,
          reasoningPer1k: 0.07,
        }],
      },
      targets: [{
        provider: 'p',
        model: 'upstream',
        snapshot: 'snap-1',
        region: 'eu',
        weight: 2,
        health: { state: 'degraded', inFlight: 3, observedAt: '2026-01-01T00:00:00Z' },
      }],
    })
    expect(validateRegistryModel(loaded.models[0]!)).toBeUndefined()
  })
})

describe('the registry draft generator', () => {
  it('refuses a discovered list that is not JSON, or that names no models', () => {
    const invalid = startupError(() => parseDiscovered('[1,', 'models.json'))
    expect(invalid.diagnostic.cause).toMatch(/not valid JSON/)

    const empty = startupError(() => parseDiscovered('{"provider":"p"}', 'models.json'))
    expect(empty.diagnostic.cause).toMatch(/names no models/)
  })

  it('reads ids from a JSON array and keeps only the well-formed ones', () => {
    expect(parseDiscovered('["a", {"id":"b"}, {"id":""}, 7, {"id":9}]', 'x')).toEqual({ ids: ['a', 'b'] })
    expect(parseDiscovered('{"data":[{"id":"a"}],"provider":"p"}', 'x')).toEqual({ ids: ['a'], provider: 'p' })
    // A non-string provider is not a provider name.
    expect(parseDiscovered('{"models":["a"],"provider":5}', 'x')).toEqual({ ids: ['a'] })
  })

  it('refuses a catalogue that is neither shape, or whose entry has no id', () => {
    expect(startupError(() => parseCatalogue([], 'catalogue.json')).diagnostic.cause)
      .toMatch(/not a mapping/)
    expect(startupError(() => parseCatalogue({ models: [1] }, 'catalogue.json')).diagnostic.cause)
      .toMatch(/is not a mapping/)
    expect(startupError(() => parseCatalogue({ models: [{}] }, 'catalogue.json')).diagnostic.cause)
      .toMatch(/names no id/)
    expect(startupError(() => parseCatalogue({ foo: 1 }, 'catalogue.json')).diagnostic.cause)
      .toMatch(/neither a "models" array nor a models\.dev api\.json/)
  })

  it('validates an explicit capability list instead of passing it through', () => {
    expect(startupError(() => parseCatalogue({
      models: [{ id: 'a', capabilities: 'chat' }],
    }, 'catalogue.json')).diagnostic.cause).toMatch(/malformed capability list/)
    expect(startupError(() => parseCatalogue({
      models: [{ id: 'a', capabilities: ['chat', 'telepathy'] }],
    }, 'catalogue.json')).diagnostic.cause).toMatch(/names an unknown capability/)
  })

  it('reads the canonical catalogue shape, including the withheld reason', () => {
    const entries = parseCatalogue({
      models: [
        { ids: ['a', 5] },
        { id: 'solo' },
        { id: 'empty', capabilities: [] },
        { id: 'dupe', capabilities: ['chat', 'chat', 'tools'] },
        {
          id: 'rich',
          provider: 'p',
          canonicalId: 'lab/rich',
          contextWindow: 8192,
          modalities: { input: ['text', 5], output: ['text'] },
        },
        { id: 'limited', limit: { context: 4096 } },
        { id: 'quiet', modalities: { input: [], output: [] } },
      ],
    }, 'catalogue.json')

    expect(entries[0]).toMatchObject({ ids: ['a'], capabilityAbsent: 'the catalogue entry declares no capabilities' })
    expect(entries[1]).toMatchObject({ ids: ['solo'] })
    expect(entries[2]).toMatchObject({ capabilityAbsent: 'the catalogue entry declares an empty capability list' })
    expect(entries[3]?.capabilities).toEqual(['chat', 'tools'])
    expect(entries[4]).toMatchObject({
      provider: 'p',
      canonicalId: 'lab/rich',
      contextWindow: 8192,
      modalities: { input: ['text'], output: ['text'] },
    })
    expect(entries[5]?.contextWindow).toBe(4096)
    expect(entries[6]?.modalities).toBeUndefined()
  })

  it('derives capabilities from a models.dev entry, and skips what it cannot read', () => {
    const entries = parseCatalogue({
      omlx: {
        models: {
          embed: { type: 'embedding' },
          chatty: {
            tool_call: true,
            reasoning: true,
            modalities: { input: ['image'] },
            canonical_model_id: 'lab/chatty',
            limit: { context: 4096 },
          },
          base: { base_model: 'lab/base' },
          junk: 'not-a-model',
        },
      },
      ignored: 5,
    }, 'catalogue.json')

    expect(entries.map(entry => entry.ids[0])).toEqual(['embed', 'chatty', 'base'])
    expect(entries[0]).toMatchObject({ provider: 'omlx', capabilities: ['embedding'] })
    expect(entries[1]).toMatchObject({
      canonicalId: 'lab/chatty',
      capabilities: ['chat', 'tools', 'reasoning', 'vision'],
      contextWindow: 4096,
      modalities: { input: ['image'], output: [] },
    })
    expect(entries[2]).toMatchObject({ canonicalId: 'lab/base', capabilities: ['chat'] })
  })

  it('states why each model was withheld, and never guesses one', () => {
    const draft = buildDraft({
      provider: 'omlx',
      ids: ['silent', 'explicit-empty', 'mystery'],
      catalogue: [{ ids: ['silent'], capabilityAbsent: 'the catalogue is silent' }],
      capabilitiesByModel: { 'explicit-empty': [] },
      canonicalByModel: {},
    })

    expect(draft.models).toEqual([])
    expect(draft.withheld).toEqual([
      { id: 'silent', reason: 'the catalogue is silent (catalogue: silent)' },
      { id: 'explicit-empty', reason: '--capability explicit-empty= named no capability' },
      {
        id: 'mystery',
        reason: 'no catalogue entry matches "mystery" and no --capabilities flag was given (the --capability flags name other ids)',
      },
    ])
    expect(draft.yaml).toContain('[] # nothing could be emitted')
    expect(draft.yaml).toContain('# withheld: --capability explicit-empty= named no capability')

    // A draft where every model resolves carries no withheld section at all.
    const resolved = buildDraft({
      provider: 'omlx',
      ids: ['known'],
      catalogue: [],
      capabilitiesByModel: {},
      defaultCapabilities: ['chat'],
      canonicalByModel: {},
    })
    expect(resolved.yaml).not.toContain('# withheld:')
  })

  it('renders a grouped draft, an ungrouped header, and a quoted multi-line id', () => {
    const draft = buildDraft({
      provider: 'omlx',
      ids: ['a', 'b', 'c'],
      catalogue: [{ ids: ['a'], canonicalId: 'lab/x', capabilities: ['chat'], contextWindow: 128 }],
      capabilitiesByModel: { b: ['chat'], c: ['chat'] },
      canonicalByModel: { c: 'lab/x' },
    })

    expect(draft.models.map(model => model.id)).toEqual(['a', 'c', 'b'])
    expect(draft.yaml).toContain('# ── lab/x ──')
    expect(draft.yaml.split('# ── no canonicalId — declare one (D71) ──')).toHaveLength(2)
    expect(draft.yaml).toContain('# context window: 128 tokens (from the catalogue)')
    expect(draft.yaml).toContain('# providers[0].baseUrl is not declared yet')
    expect(draft.yaml).not.toMatch(/^ {4}baseUrl:/m)

    const quoted = buildDraft({
      provider: 'omlx',
      ids: ['line\nbreak'],
      catalogue: [],
      capabilitiesByModel: { 'line\nbreak': ['chat'] },
      canonicalByModel: {},
    })
    // The gateway id is slugged into the address grammar; the vendor id is
    // still quoted and kept verbatim on the target, where the provider reads it.
    expect(quoted.yaml).toContain('  - id: line-break')
    expect(quoted.yaml).toContain('        model: "line\\nbreak"')
    // The quoted id still loads: the draft is always a registry document.
    expect(quoted.models.map(model => model.id)).toEqual(['line-break'])
    expect(quoted.mapping).toEqual([{ from: 'line\nbreak', to: 'line-break' }])
  })
})

const ADMIN_TOKEN = 'registry-control-admin-token'

/**
 * A deployment config for a loopback control plane on an ephemeral port.
 *
 * `port: 0` is load-bearing: a developer's own `aifudogs admin` holds
 * `127.0.0.1:9080`, and a fixture that keeps the default port fails with
 * `EADDRINUSE` on code that is otherwise green.
 */
function planeConfig(directory: string, overrides: Record<string, unknown> = {}): CliConfig {
  return {
    host: '127.0.0.1',
    dataDir: directory,
    controlPlane: {
      host: '127.0.0.1',
      port: 0,
      database: join(directory, 'control.sqlite'),
      adminToken: ADMIN_TOKEN,
      ...overrides,
    },
  } as unknown as CliConfig
}

/** Start a control plane the test disposes at the end of the case. */
async function startPlane(
  config: CliConfig,
  configPath: string,
  overrides: { readonly host?: string; readonly port?: number } = {},
): Promise<RunningControlPlane> {
  const running = await startControlPlane({ config, configPath, ...overrides })
  cleanup.push(() => running.dispose())
  return running
}

/** A legacy signed registry bundle: the row shape before signing was retired. */
function legacySignedBundle(generation: number): Record<string, unknown> {
  const { privateKey } = generateKeyPairSync('ed25519')
  const signer = new Ed25519Signer({ privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), kid: 'registry' })
  return buildRegistryBundle({
    generation,
    providers: [{ id: 'mock', protocol: 'openai' }] as readonly ModelProvider[],
    models: [{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock', weight: 1 }],
    }] as readonly ModelDescriptor[],
  }, signer) as unknown as Record<string, unknown>
}

/** Seed the control database with one persisted registry generation. */
async function seedRegistryRow(
  databasePath: string,
  generation: number,
  bundle: string | Record<string, unknown>,
): Promise<void> {
  const database = new SqliteDatabase(databasePath)
  try {
    await database.exec(`
      CREATE TABLE IF NOT EXISTS registry_bundle (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        generation INTEGER NOT NULL,
        bundle TEXT NOT NULL
      )
    `)
    await database.run(
      'INSERT INTO registry_bundle (singleton, generation, bundle) VALUES (1, ?, ?)',
      [generation, typeof bundle === 'string' ? bundle : JSON.stringify(bundle)],
    )
  } finally {
    await database.close()
  }
}

/** Mint a server-side session for a principal the plane does not know. */
async function mintSession(databasePath: string, claims: FederatedClaims): Promise<string> {
  const database = new SqliteDatabase(databasePath)
  try {
    const sessions = new SqliteSessionStore(database)
    const session = await sessions.create(claims)
    return session.token
  } finally {
    await database.close()
  }
}

/** Read the first frame of an event stream, then close the stream. */
async function streamHead(
  url: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly text: string }> {
  const controller = new AbortController()
  const response = await fetch(url, { headers, signal: controller.signal })
  if (response.status !== 200) {
    const text = await response.text()
    controller.abort()
    return { status: response.status, text }
  }
  const reader = response.body!.getReader()
  const first = await reader.read()
  const text = new TextDecoder().decode(first.value)
  await reader.cancel()
  controller.abort()
  return { status: 200, text }
}

describe('the control plane registry row', () => {
  it('refuses a persisted registry row that is not JSON', async () => {
    const directory = await workspace()
    await seedRegistryRow(join(directory, 'control.sqlite'), 1, 'not json')
    const config = planeConfig(directory)
    const error = await startupFailure(startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') }))
    expect(error.diagnostic.cause).toMatch(/persisted registry document is not valid JSON/)
    expect(error.diagnostic.path).toBe(join(directory, 'control.sqlite'))
  })

  it('refuses a persisted row whose content digest no longer matches', async () => {
    const directory = await workspace()
    const document = buildRegistryDocument({
      generation: 1,
      providers: [{ id: 'mock', protocol: 'openai' }] as readonly ModelProvider[],
      models: [{
        id: 'mock-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'mock', weight: 1 }],
      }] as readonly ModelDescriptor[],
    })
    await seedRegistryRow(join(directory, 'control.sqlite'), 1, {
      ...document,
      models: [{ ...document.models[0]!, latencyMs: 7 }],
    })
    const config = planeConfig(directory)
    const error = await startupFailure(startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') }))
    expect(error.diagnostic.cause).toMatch(/content digest does not match/)
    expect(error.diagnostic.received).toBe('tampered')
  })

  it('refuses a persisted generation that does not match its row', async () => {
    const directory = await workspace()
    const document = buildRegistryDocument({
      generation: 1,
      providers: [{ id: 'mock', protocol: 'openai' }] as readonly ModelProvider[],
      models: [{
        id: 'mock-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'mock', weight: 1 }],
      }] as readonly ModelDescriptor[],
    })
    await seedRegistryRow(join(directory, 'control.sqlite'), 2, document)
    const config = planeConfig(directory)
    const error = await startupFailure(startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') }))
    expect(error.diagnostic.cause).toMatch(/generation 1 does not match its row 2/)
    expect(error.diagnostic.received).toBe('tampered')
  })

  it('migrates a legacy signed row to unsigned with a digest, once', async () => {
    const directory = await workspace()
    const databasePath = join(directory, 'control.sqlite')
    await seedRegistryRow(databasePath, 3, legacySignedBundle(3))
    const config = planeConfig(directory)
    const running = await startPlane(config, join(directory, 'gateway.config.yaml'))
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const document = await (await fetch(`${running.base}/admin/api/admin/registry/bundle`, { headers }))
      .json() as RegistryBundleDocument
    expect(document.generation).toBe(3)
    expect(document.signature).toBe('')
    expect(document.contentDigest).toBe(registryDocumentDigest(document))

    // R17: the one-time decision is audited, because the retired pin could not
    // be consulted.
    const database = new SqliteDatabase(databasePath)
    try {
      const entries = await new SqliteAdminAudit(database).query({ orgId: 'default' })
      const migration = entries.find(entry => entry.action === 'registry.bundle.upgrade')
      expect(migration?.actor).toBe('registry-migration')
      expect(migration?.payload).toMatch(/"from":"signed"/)
    } finally {
      await database.close()
    }

    // The migration is durable: a restart reads the unsigned row as current.
    await running.dispose()
    cleanup.pop()
    const again = await startPlane(config, join(directory, 'gateway.config.yaml'))
    const restored = await (await fetch(`${again.base}/admin/api/admin/registry/bundle`, { headers }))
      .json() as RegistryBundleDocument
    expect(restored.contentDigest).toBe(document.contentDigest)
  })

  it('refuses a port another listener already holds', async () => {
    const directory = await workspace()
    const blocker = createServer()
    await new Promise<void>((resolve) => { blocker.listen(0, '127.0.0.1', resolve) })
    cleanup.push(() => new Promise<void>((resolve) => { blocker.close(() => { resolve() }) }))
    const { port } = blocker.address() as AddressInfo

    const config = planeConfig(directory)
    const error = await startupFailure(startControlPlane({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      port,
    }))
    expect(error.diagnostic.stage).toBe('listen')
    expect(error.diagnostic.expected).toBe(`127.0.0.1:${port}`)
    expect(error.diagnostic.next).toBe(`aifudogs control serve --port ${port + 1}`)
  })
})

describe('the control plane admin surface', () => {
  it('generates a bootstrap token when the config names none, and serves the redacted settings', async () => {
    const directory = await workspace()
    // A non-object section is no section: the defaults have to be applied.
    const config = {
      host: '127.0.0.1',
      dataDir: directory,
      controlPlane: 'not-a-section',
    } as unknown as CliConfig
    // Port 0: the property is the generated token and the default section, not
    // the default port — which a developer machine's own gateway may hold.
    const running = await startPlane(config, join(directory, 'gateway.config.yaml'), { port: 0 })

    expect(running.generatedAdminToken).toMatch(/^[0-9a-f]{36}$/)
    const headers = { authorization: `Bearer ${running.generatedAdminToken}` }

    const settings = await fetch(`${running.base}/admin/api/admin/settings`, { headers })
    expect(settings.status).toBe(200)
    const body = await settings.json() as {
      dataDir: string
      console?: { gates?: { windowSeconds: number; minSamples: number; basis: string } }
    }
    expect(body.dataDir).toBe(directory)
    // D-C10-8: the SPA reads the resolved gate knobs from this route.
    expect(body.console?.gates).toMatchObject({ windowSeconds: 300, minSamples: 2, basis: 'fault' })

    // The generated token is the credential the plane accepts.
    const session = await fetch(`${running.base}/admin/api/admin/session`, { headers })
    expect(session.status).toBe(200)
    expect(await session.json()).toMatchObject({ subject: { principalId: 'admin' } })
  })

  it('exchanges the configured console credential for a session as its principal', async () => {
    const previous = process.env.AIFUDOGS_CONSOLE_CRED
    process.env.AIFUDOGS_CONSOLE_CRED = 'console-credential'
    cleanup.push(() => {
      if (previous === undefined) delete process.env.AIFUDOGS_CONSOLE_CRED
      else process.env.AIFUDOGS_CONSOLE_CRED = previous
    })
    const directory = await workspace()
    const config = planeConfig(directory, {
      login: { principal: 'console-admin', credential: '${AIFUDOGS_CONSOLE_CRED}' },
    })
    const running = await startPlane(config, join(directory, 'gateway.config.yaml'))
    const url = `${running.base}/admin/api/admin/session`
    const exchange = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'console-credential', principal: 'console-admin' }),
    })
    expect(exchange.status).toBe(200)
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    expect(cookie).toContain('aifudogs_admin=')

    const session = await fetch(url, { headers: { cookie } })
    const sessionText = await session.text()
    expect(session.status, sessionText).toBe(200)
    const body = JSON.parse(sessionText) as { subject?: { principalId?: string } }
    expect(body.subject?.principalId).toBe('console-admin')

    // The configured login principal is a console administrator, so its
    // session carries the wildcard capability.
    const settings = await fetch(`${running.base}/admin/api/admin/settings`, { headers: { cookie } })
    expect(settings.status).toBe(200)

    const mismatch = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'console-credential', principal: 'someone-else' }),
    })
    expect(mismatch.status).toBe(401)
    expect(await mismatch.json()).toMatchObject({ error: { code: 'principal_mismatch' } })
  })

  it('replaces a principal credential and makes the stored hash the only accepted secret', async () => {
    const directory = await workspace()
    const config = planeConfig(directory, {
      login: { principal: 'admin', credential: 'initial-console-credential' },
    })
    const running = await startPlane(config, join(directory, 'gateway.config.yaml'))
    const sessionUrl = `${running.base}/admin/api/admin/session`
    const credentialUrl = `${running.base}/admin/api/admin/credential`
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` }

    const next = 'New-Credential-9!'
    const changed = await fetch(credentialUrl, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ credential: next, confirm: next }),
    })
    expect(changed.status).toBe(200)
    expect(await changed.json()).toMatchObject({ principalId: 'admin', hasCredential: true })

    const status = await fetch(credentialUrl, { headers: auth })
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ hasCredential: true })

    const exchange = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: next, principal: 'admin' }),
    })
    expect(exchange.status).toBe(200)

    // Once a row exists, the old configured credential is refused for that
    // principal instead of silently remaining a second valid secret.
    const old = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'initial-console-credential', principal: 'admin' }),
    })
    expect(old.status).toBe(401)

    const weak = await fetch(credentialUrl, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ credential: 'password', confirm: 'password' }),
    })
    expect(weak.status).toBe(400)
  })

  it('fails startup when the configured console credential environment variable is unset', async () => {
    const previous = process.env.AIFUDOGS_CONSOLE_CRED
    delete process.env.AIFUDOGS_CONSOLE_CRED
    try {
      const directory = await workspace()
      const config = planeConfig(directory, {
        login: { principal: 'bootstrap', credential: '${AIFUDOGS_CONSOLE_CRED}' },
      })
      const error = await startupFailure(startControlPlane({
        config,
        configPath: join(directory, 'gateway.config.yaml'),
        port: 0,
      }))
      expect(error.diagnostic.cause).toContain('AIFUDOGS_CONSOLE_CRED')
      expect(error.diagnostic.expected).toContain('AIFUDOGS_CONSOLE_CRED')
      expect(error.diagnostic.next).toContain('AIFUDOGS_CONSOLE_CRED')
    } finally {
      if (previous === undefined) delete process.env.AIFUDOGS_CONSOLE_CRED
      else process.env.AIFUDOGS_CONSOLE_CRED = previous
    }
  })

  it('exchanges the bootstrap token, scopes a session to its own roles, and publishes revocations', async () => {
    const directory = await workspace()
    const config = planeConfig(directory, { scimToken: 'scim-token', compression: 'gzip' })
    const running = await startPlane(config, join(directory, 'gateway.config.yaml'))
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const url = (path: string): string => `${running.base}${path}`

    const exchanged = await fetch(url('/admin/api/admin/session'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    })
    expect(exchanged.status).toBe(200)
    expect(exchanged.headers.get('set-cookie')).toContain('aifudogs_admin=')

    const refused = await fetch(url('/admin/api/admin/session'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'wrong' }),
    })
    expect(refused.status).toBe(401)

    const settings = await (await fetch(url('/admin/api/admin/settings'), { headers: auth })).json() as {
      dataDir: string
      controlPlane: { adminToken: string }
    }
    expect(settings.dataDir).toBe(directory)
    expect(settings.controlPlane.adminToken).toBe('[redacted]')

    // The org tree a scoped delegation has to name must exist first.
    for (const unit of [
      { path: '/org/departments', body: { id: 'd1', name: 'Engineering' } },
      { path: '/org/teams', body: { id: 't1', name: 'Platform', departmentId: 'd1' } },
      { path: '/org/projects', body: { id: 'p1', name: 'Gateway', departmentId: 'd1', teamId: 't1' } },
    ]) {
      const created = await fetch(url(`/admin/api/admin${unit.path}`), {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(unit.body),
      })
      expect(created.status, await created.clone().text()).toBe(200)
    }

    for (const delegation of [
      { id: 'd-dev', principalId: 'dev', capability: 'admin' },
      { id: 'd-scoped', principalId: 'scoped', capability: 'viewer', scopeUnitId: 'p1' },
    ]) {
      const created = await fetch(url('/admin/api/admin/delegations'), {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(delegation),
      })
      expect(created.status, await created.clone().text()).toBe(200)
    }

    // A session the plane did not mint through the IdP: the store resolves it,
    // the grant admits it, and the capability list comes from its own roles.
    const token = await mintSession(join(directory, 'control.sqlite'), {
      principalId: 'dev',
      principalType: 'user',
      orgId: 'default',
      roles: ['viewer'],
    })
    const session = await fetch(url('/admin/api/admin/session'), {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(session.status).toBe(200)
    const sessionBody = await session.json() as {
      subject: { principalId: string }
      capabilities: string[]
    }
    expect(sessionBody.subject.principalId).toBe('dev')
    // The session's capabilities mirror its role's actions (the role is the
    // console's `viewer`; a data-plane role no longer exists, and no role
    // grants chat — v2 §3.4).
    expect(sessionBody.capabilities).toEqual([...DEFAULT_ROLES['viewer']!.actions])

    const revoked = await fetch(url('/admin/api/admin/service-accounts/revoke'), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ jti: 'j1', principalId: 'svc', expiresAt: '2027-01-01T00:00:00.000Z' }),
    })
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({ revoked: true })

    // The revocation and the delegations ride the next signed bundle, so the
    // data plane learns about them without a round trip.
    const bundle = await (await fetch(url('/admin/api/admin/policy/bundle'), { headers: auth })).json() as {
      config: {
        policy: { rbac: { grants: Array<{ principalId: string; role: string; scope: string }> } }
        revocations: { revoked: Array<{ jti: string }> }
      }
    }
    expect(bundle.config.revocations.revoked.map(entry => entry.jti)).toEqual(['j1'])
    expect(bundle.config.policy.rbac.grants).toContainEqual({
      principalId: 'dev', role: 'admin', scope: 'default',
    })
    // The backfill gives each non-root unit an immutable UUID and a paired
    // <slug>/<uuid> path, so read the delegated unit's scope instead of
    // assuming the legacy ids are still the path segments.
    const units = await (await fetch(url('/admin/api/admin/org/units'), { headers: auth })).json() as Array<{ name: string; path: string }>
    const gatewayPath = units.find(unit => unit.name === 'Gateway')?.path
    expect(gatewayPath).toBeDefined()
    expect(bundle.config.policy.rbac.grants).toContainEqual({
      principalId: 'scoped', role: 'viewer', scope: gatewayPath,
    })
    expect(bundle.config.policy.rbac.grants).toContainEqual({
      principalId: 'admin', role: 'admin', scope: 'default',
    })
  })

  it('streams policy, registry and event notifications, and refuses a caller without a grant', async () => {
    const directory = await workspace()
    const { publicKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    await writeFile(join(directory, DEFAULT_REGISTRY_PATH), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '        weight: 1',
      '',
    ].join('\n'))
    const config = planeConfig(directory, {
      audit: {
        chains: [{ id: 'main', ledger: join(directory, 'ledger.ndjson'), anchors: join(directory, 'anchors.ndjson') }],
        defaultChainId: 'main',
        keyring: { 'checkpoint-1': publicPem },
      },
      console: join(directory, 'console'),
    })
    await mkdir(join(directory, 'console'), { recursive: true })
    await writeFile(join(directory, 'console', 'index.html'), '<!doctype html><title>console</title>')
    const running = await startPlane(config, join(directory, 'gateway.config.yaml'))
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const url = (path: string): string => `${running.base}${path}`

    // A stream is never public, and an authenticated caller without a grant is
    // not silently admitted either.
    expect((await streamHead(url('/admin/policy/stream'), {})).status).toBe(401)
    const stranger = await mintSession(join(directory, 'control.sqlite'), {
      principalId: 'stranger',
      principalType: 'user',
      orgId: 'default',
      roles: ['viewer'],
    })
    expect((await streamHead(url('/admin/policy/stream'), { authorization: `Bearer ${stranger}` })).status).toBe(403)

    const policy = await streamHead(url('/admin/policy/stream'), auth)
    expect(policy.status).toBe(200)
    expect(policy.text).toContain('event: bundle')

    // The registry stream carries the persisted generation the control plane
    // restored (or seeded) at startup.
    const registry = await streamHead(url('/admin/registry/stream'), auth)
    expect(registry.status).toBe(200)
    expect(registry.text).toContain('event: bundle')
    expect(registry.text).toContain('"generation":1')

    expect((await streamHead(url('/admin/api/admin/events'), {})).status).toBe(401)
    const events = await streamHead(url('/admin/api/admin/events'), auth)
    expect(events.status).toBe(200)
    expect(events.text).toContain('retry: 3000')

    // The console is served from the same origin as the admin session.
    const console = await fetch(url('/console/'))
    expect(console.status).toBe(200)
    expect(await console.text()).toContain('<title>console</title>')
  })

  it('serves until SIGINT and prints the bootstrap credentials once', async () => {
    const directory = await workspace()
    await writeFile(join(directory, DEFAULT_REGISTRY_PATH), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '        weight: 1',
      '',
    ].join('\n'))
    // No adminToken: it is generated and printed.
    const config = {
      host: '127.0.0.1',
      dataDir: directory,
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: join(directory, 'control.sqlite'),
      },
    } as unknown as CliConfig

    const lines: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
      lines.push(values.map(value => String(value)).join(' '))
    })
    const before = new Set(process.listeners('SIGINT'))
    const serving = runControlServe({ config, configPath: join(directory, 'gateway.config.yaml') })
    try {
      // The banner is printed only after the listener is bound, so the signal
      // handler appearing is the readiness handshake.
      let shutdown: (() => void) | undefined
      for (let attempt = 0; attempt < 2_000 && shutdown === undefined; attempt += 1) {
        await new Promise<void>((resolve) => { setImmediate(resolve) })
        shutdown = process.listeners('SIGINT').find(listener => !before.has(listener))
      }
      expect(shutdown).toBeDefined()
      const printed = lines.join('\n')
      expect(printed).toContain('aifudogs control plane on http://127.0.0.1:')
      expect(printed).toContain('admin token')
      expect(printed).toContain('shown once — store it now')
      // No registry verification key is printed: the registry is unsigned.
      expect(printed).not.toContain('registry verification key')

      shutdown!()
      await serving
    } finally {
      for (const listener of process.listeners('SIGINT')) {
        if (!before.has(listener)) process.removeListener('SIGINT', listener)
      }
      log.mockRestore()
    }

    expect(lines.join('\n')).toContain('SIGINT — draining')
  })
})
