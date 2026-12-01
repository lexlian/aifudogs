// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelProvider } from '@aifudogs/gateway-registry'
import { initI18n } from '@aifudogs/gateway-i18n'
import { StartupError } from '../src/diagnostics.ts'
import {
  DEFAULT_REGISTRY_PATH,
  applyRegistry,
  defaultRegistryModels,
  defaultRegistryProviders,
  loadRegistry,
  registryPathFor,
  validateRegistryModel,
} from '../src/registry-config.ts'

/**
 * The model registry file (D69, D71).
 *
 * A model is defined once, in `registry.yaml`, as a logical model with
 * `targets[]`; its providers are declared once beside it. The file is the
 * artifact the control plane signs and `applyBundle` installs, so its
 * validation is the registry's — a rejected bundle leaves the generation
 * already in place untouched.
 */

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** Capture the startup error a call raised. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

/** A built-in registry, so a swap has a previous generation to preserve. */
function builtIn(): ModelRegistry {
  return new ModelRegistry(defaultRegistryModels(), { providers: defaultRegistryProviders() })
}

describe('the registry file', () => {
  it('resolves beside the deployment config', () => {
    expect(registryPathFor('/etc/aifudogs/gateway.config.yaml')).toBe(`/etc/aifudogs/${DEFAULT_REGISTRY_PATH}`)
  })

  it('resolves a configured seed beside the config, not the cwd', () => {
    expect(registryPathFor('/etc/aifudogs/gateway.config.yaml', 'registry-embed.yaml'))
      .toBe('/etc/aifudogs/registry-embed.yaml')
    expect(registryPathFor('/etc/aifudogs/gateway.config.yaml', '/srv/registry.yaml')).toBe('/srv/registry.yaml')
  })

  it('fails when a required seed is absent, naming the resolved path', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry-embed.yaml')
    const error = startupError(() => loadRegistry(path, { required: true }))
    expect(error.diagnostic.path).toBe(path)
    expect(error.diagnostic.cause).toMatch(/seed/i)
    expect(error.diagnostic.next).toMatch(/remove modelRegistry.seed/)
    // The default name stays optional: a fresh checkout serves the mock.
    expect(loadRegistry(path).found).toBe(false)
  })

  it('serves the built-in mock when the file is absent', async () => {
    const directory = await workspace()
    const loaded = loadRegistry(join(directory, DEFAULT_REGISTRY_PATH))
    expect(loaded.found).toBe(false)
    expect(loaded.models.map(model => model.id)).toEqual(['mock-chat'])
    expect(loaded.models[0]?.targets[0]?.provider).toBe('mock')
    expect(loaded.providers.map(provider => provider.id)).toEqual(['mock'])
  })

  it('loads the two-level shape: providers, targets and pricing', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'version: 1',
      'providers:',
      '  - id: omlx',
      '    protocol: openai',
      '    baseUrl: http://127.0.0.1:8000/v1',
      '    credentialRef: OMLX_KEY',
      '    region: local',
      '    probe:',
      '      enabled: true',
      '      healthPath: /health',
      '      required: true',
      '      timeoutMs: 900',
      '    headers:',
      '      x-tenant: acme',
      'models:',
      '  - id: local-chat',
      '    canonicalId: mock/chat',
      '    capabilities: [chat, vision]',
      '    tiers: [balanced]',
      '    latencyMs: 120',
      '    pricing:',
      '      currency: CNY',
      '      billingCurrency: USD',
      '      inputPer1k: 0.00015',
      '      outputPer1k: 0.0006',
      '      cacheReadPer1k: 0.00001',
      '      tiers:',
      '        - fromInputTokens: 128000',
      '          inputPer1k: 0.0003',
      '          outputPer1k: 0.0012',
      '    targets:',
      '      - provider: omlx',
      '        model: gemma-4-e4b-it-4bit',
      '        weight: 3',
      '        region: local',
      '        health:',
      '          state: healthy',
      '',
    ].join('\n'))

    const loaded = loadRegistry(path)
    expect(loaded.found).toBe(true)
    expect(loaded.providers).toEqual([{
      id: 'omlx',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      credentialRef: 'OMLX_KEY',
      region: 'local',
      probe: { enabled: true, healthPath: '/health', required: true, timeoutMs: 900 },
      headers: { 'x-tenant': 'acme' },
    }])
    expect(loaded.models).toHaveLength(1)
    expect(loaded.models[0]).toMatchObject({
      id: 'local-chat',
      canonicalId: 'mock/chat',
      capabilities: ['chat', 'vision'],
      tiers: ['balanced'],
      latencyMs: 120,
      pricing: {
        currency: 'CNY',
        billingCurrency: 'USD',
        inputPer1k: 0.00015,
        outputPer1k: 0.0006,
        cacheReadPer1k: 0.00001,
        tiers: [{ fromInputTokens: 128000, inputPer1k: 0.0003, outputPer1k: 0.0012 }],
      },
      targets: [{
        provider: 'omlx',
        model: 'gemma-4-e4b-it-4bit',
        weight: 3,
        region: 'local',
        health: { state: 'healthy' },
      }],
    })
  })

  it('round-trips an optional model note through registry.yaml', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'version: 1',
      'providers:',
      '  - id: local',
      '    protocol: openai',
      'models:',
      '  - id: noted-chat',
      '    capabilities: [chat]',
      "    notes: 'Wake the local runtime before a traffic spike.'",
      '    targets:',
      '      - provider: local',
      '',
    ].join('\n'))

    const loaded = loadRegistry(path)
    expect(loaded.found).toBe(true)
    expect(loaded.models[0]?.notes).toBe('Wake the local runtime before a traffic spike.')
    expect(validateRegistryModel(loaded.models[0]!)).toBeUndefined()
  })

  it('refuses a malformed note and still refuses an unknown descriptor key', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    const base = [
      'version: 1',
      'providers:',
      '  - id: local',
      '    protocol: openai',
      'models:',
      '  - id: noted-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: local',
    ]
    await writeFile(path, [...base, `    notes: '${'x'.repeat(241)}'`, ''].join('\n'))
    expect(() => loadRegistry(path)).toThrow(StartupError)

    await writeFile(path, [...base, '    notes: 42', ''].join('\n'))
    expect(() => loadRegistry(path)).toThrow(StartupError)

    // The note did not widen the descriptor allowlist: a typo is still fatal.
    await writeFile(path, [...base, '    note: a typo', ''].join('\n'))
    expect(() => loadRegistry(path)).toThrow(StartupError)
  })

  it('defaults tiers and target weight rather than leaving a route unpickable', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: local',
      '    protocol: openai',
      'models:',
      '  - id: bare',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: local',
      '',
    ].join('\n'))
    const [model] = loadRegistry(path).models
    expect(model?.tiers).toEqual(['balanced'])
    expect(model?.targets[0]?.weight).toBe(1)
  })

  it('reads a model’s L0 cache block', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: local',
      '    protocol: openai',
      'models:',
      '  - id: local-chat',
      '    capabilities: [chat]',
      '    cache:',
      '      minPrefixTokens: 256',
      '      increment: 64',
      '      style: openai',
      '    targets:',
      '      - provider: local',
      '',
    ].join('\n'))
    const [model] = loadRegistry(path).models
    expect(model?.cache).toEqual({ minPrefixTokens: 256, increment: 64, style: 'openai' })
  })

  it('refuses an unknown cache field and a non-positive increment', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'models:',
      '  - id: odd',
      '    capabilities: [chat]',
      '    cache:',
      '      minPrefixToken: 256',
      '    targets:',
      '      - provider: local',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].cache.minPrefixToken')

    await writeFile(path, [
      'models:',
      '  - id: odd',
      '    capabilities: [chat]',
      '    cache:',
      '      increment: 0',
      '    targets:',
      '      - provider: local',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].cache.increment')
  })

  it('refuses a target that does not name a provider', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, 'models:\n  - id: odd\n    capabilities: [chat]\n    targets:\n      - weight: 1\n')
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toMatch(/malformed/i)
  })

  it('refuses a .json registry', async () => {
    const directory = await workspace()
    const error = startupError(() => loadRegistry(join(directory, 'registry.json')))
    expect(error.diagnostic.expected).toBe(DEFAULT_REGISTRY_PATH)
  })

  it('refuses a registry with no models', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, 'version: 1\n')
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toMatch(/no models/i)
  })

  it('refuses an unsupported schema version and an unknown section', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, 'version: 2\nmodels:\n  - id: x\n    targets: [{ provider: p }]\n')
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toMatch(/version/i)

    await writeFile(path, 'sections: []\nmodels:\n  - id: x\n    targets: [{ provider: p }]\n')
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toMatch(/unknown/i)
  })

  it('refuses a malformed entry and a misspelled field', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)

    await writeFile(path, 'models:\n  - capabilities: [chat]\n    targets: [{ provider: p }]\n')
    expect(startupError(() => loadRegistry(path)).diagnostic.path).toBe(path)

    // A misspelled rate would otherwise price the model at nothing, silently.
    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    pricing:',
      '      inputPer1K: 1',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toMatch(/unknown/i)
  })

  it('rejects an invalid pricing block', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    pricing:',
      '      inputPer1k: -1',
      '      outputPer1k: 0.5',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toMatch(/inputPer1k/)

    // A pricing block without both base rates is not a price at all.
    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    pricing:',
      '      inputPer1k: 0.5',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toMatch(/outputPer1k/)
  })

  it('reads a currency-only pricing block and installs it as unpriced', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    pricing:',
      '      currency: CNY',
      '      billingCurrency: USD',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    const loaded = loadRegistry(path)
    expect(loaded.models[0]?.pricing).toEqual({ currency: 'CNY', billingCurrency: 'USD' })
    expect(validateRegistryModel(loaded.models[0]!)).toBeUndefined()
    const registry = builtIn()
    applyRegistry(registry, loaded.models, path, loaded.providers)
    // Installed, but with no rate: unpriced is not free and not zero-rated.
    expect(registry.get('x')?.pricing).toEqual({ currency: 'CNY', billingCurrency: 'USD' })
  })

  it('refuses an unknown currency label in a pricing block', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    pricing:',
      '      currency: EUR',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.currency')

    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: openai',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    pricing:',
      '      currency: CNY',
      '      billingCurrency: EUR',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toBe('models[0].pricing.billingCurrency')
  })

  it('reads `virtualModels:` with upstreamRouting, maxAttempts and a provider subset', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: azure-us',
      '    protocol: openai',
      '  - id: azure-eu',
      '    protocol: openai',
      'models:',
      '  - id: gpt-4o',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: azure-us',
      '      - provider: azure-eu',
      'virtualModels:',
      '  - id: v_chat',
      '    upstreamRouting:',
      '      strategy: round_robin',
      '    maxAttempts: 3',
      '    models:',
      '      - model: gpt-4o',
      '        providers: [azure-eu]',
      '  - id: grp_legacy',
      '    disabled: true',
      '    models:',
      '      - model: gpt-4o',
      '',
    ].join('\n'))

    const loaded = loadRegistry(path)
    expect(loaded.virtualModels.map(virtualModel => virtualModel.id)).toEqual(['v_chat', 'grp_legacy'])
    expect(loaded.virtualModels[0]).toEqual({
      id: 'v_chat',
      models: [{ model: 'gpt-4o', providers: ['azure-eu'] }],
      upstreamRouting: { strategy: 'round_robin' },
      maxAttempts: 3,
    })
    // A v2 `grp_` id is a valid v3 id, and `disabled` is the stop.
    expect(loaded.virtualModels[1]).toEqual({
      id: 'grp_legacy',
      models: [{ model: 'gpt-4o' }],
      disabled: true,
    })
    // The deprecated alias names the same list.
    expect(loaded.groups).toEqual(loaded.virtualModels)
  })

  it('reads `groups:` as the deprecated alias of `virtualModels:`', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'groups:',
      '  - id: grp_chat',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))
    const loaded = loadRegistry(path)
    expect(loaded.virtualModels.map(virtualModel => virtualModel.id)).toEqual(['grp_chat'])
    expect(loaded.groups).toEqual(loaded.virtualModels)
  })

  it('refuses a file that declares both `virtualModels:` and `groups:`', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_chat',
      '    models:',
      '      - model: mock-chat',
      'groups:',
      '  - id: v_other',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))
    const error = startupError(() => loadRegistry(path))
    expect(error.diagnostic.received).toContain('both')
  })

  it('refuses an unknown upstream-routing strategy, naming the virtual model', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_chat',
      '    upstreamRouting:',
      '      strategy: least_busy',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))
    // An unknown strategy is refused, never read as `disabled`.
    const error = startupError(() => loadRegistry(path))
    expect(error.diagnostic.cause).toContain('v_chat')
    expect(error.diagnostic.cause).toContain('least_busy')
    expect(error.diagnostic.expected).toContain('round_robin')
  })

  it('refuses maxAttempts outside 1..10, naming the virtual model', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    const document = (maxAttempts: number): string => [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_chat',
      `    maxAttempts: ${maxAttempts}`,
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n')

    await writeFile(path, document(0))
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toContain('v_chat')
    await writeFile(path, document(11))
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toContain('v_chat')
    await writeFile(path, document(2.5))
    expect(startupError(() => loadRegistry(path)).diagnostic.expected).toContain('1..10')
    // The range is inclusive: 1 and 10 are legal.
    await writeFile(path, document(10))
    expect(loadRegistry(path).virtualModels[0]?.maxAttempts).toBe(10)
  })

  it('refuses an unknown field on a virtual model', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_chat',
      '    strategy: round_robin',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))
    // `strategy` belongs inside `upstreamRouting`; a top-level typo is refused.
    expect(startupError(() => loadRegistry(path)).diagnostic.received).toContain('strategy')
  })

  it('reads an upstreamRouting mapping with no strategy as the default', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_chat',
      '    upstreamRouting: {}',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))
    // An empty section is "no strategy declared", which the registry reads as
    // `disabled` rather than an unknown value.
    expect(loadRegistry(path).virtualModels[0]?.upstreamRouting).toEqual({})
  })

  /**
   * Each document is malformed in exactly one place. The loader must name the
   * field, so a typo is a diagnostic rather than a silently dropped setting.
   */
  const malformed: ReadonlyArray<{
    readonly name: string
    readonly virtualModels: readonly string[]
    readonly metric: 'received' | 'expected'
    readonly contains: string
  }> = [
    {
      name: 'a model entry that is not a mapping',
      virtualModels: ['  - id: v_chat', '    models:', '      - mock-chat'],
      metric: 'received',
      contains: 'models[0]',
    },
    {
      name: 'an unknown field on a model entry',
      virtualModels: ['  - id: v_chat', '    models:', '      - model: mock-chat', '        provider: mock'],
      metric: 'received',
      contains: 'provider',
    },
    {
      name: 'an upstreamRouting section that is not a mapping',
      virtualModels: ['  - id: v_chat', '    upstreamRouting: round_robin', '    models:', '      - model: mock-chat'],
      metric: 'received',
      contains: 'upstreamRouting',
    },
    {
      name: 'an unknown field inside upstreamRouting',
      virtualModels: ['  - id: v_chat', '    upstreamRouting:', '      retries: 2', '    models:', '      - model: mock-chat'],
      metric: 'received',
      contains: 'retries',
    },
    {
      name: 'a virtual model that is not a mapping',
      virtualModels: ['  - just-a-string'],
      metric: 'received',
      contains: 'virtualModels[0]',
    },
    {
      name: 'a virtual model with an empty models list',
      virtualModels: ['  - id: v_chat', '    models: []'],
      metric: 'expected',
      contains: 'non-empty "models" list',
    },
    {
      name: 'a virtual model whose disabled flag is not a boolean',
      virtualModels: ['  - id: v_chat', '    disabled: maybe', '    models:', '      - model: mock-chat'],
      metric: 'expected',
      contains: 'boolean "disabled"',
    },
    {
      name: 'a virtual model entry with no model id',
      virtualModels: ['  - id: v_chat', '    models:', '      - providers: [mock]'],
      metric: 'received',
      contains: 'has no model',
    },
    {
      name: 'a virtual model entry whose providers are not a list',
      virtualModels: ['  - id: v_chat', '    models:', '      - model: mock-chat', '        providers: mock'],
      metric: 'received',
      contains: 'providers',
    },
    {
      name: 'a virtual model entry with an empty provider id',
      virtualModels: ['  - id: v_chat', '    models:', '      - model: mock-chat', '        providers: [""]'],
      metric: 'received',
      contains: 'providers[0]',
    },
  ]

  for (const entry of malformed) {
    it(`refuses ${entry.name}`, async () => {
      const directory = await workspace()
      const path = join(directory, DEFAULT_REGISTRY_PATH)
      await writeFile(path, [
        'providers:',
        '  - id: mock',
        '    protocol: openai',
        'models:',
        '  - id: mock-chat',
        '    capabilities: [chat]',
        '    targets:',
        '      - provider: mock',
        'virtualModels:',
        ...entry.virtualModels,
        '',
      ].join('\n'))
      const error = startupError(() => loadRegistry(path))
      expect(error.diagnostic[entry.metric]).toContain(entry.contains)
    })
  }

  it('refuses a `groups:` alias that is not a list', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'groups: not-a-list',
      '',
    ].join('\n'))
    const error = startupError(() => loadRegistry(path))
    expect(error.diagnostic.expected).toContain('"groups" list')
  })

  it('refuses a provider with an unknown protocol', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, [
      'providers:',
      '  - id: p',
      '    protocol: grpc',
      'models:',
      '  - id: x',
      '    capabilities: [chat]',
      '    targets: [{ provider: p }]',
      '',
    ].join('\n'))
    expect(startupError(() => loadRegistry(path)).diagnostic.cause).toMatch(/malformed provider/i)
  })

  it('reports a YAML syntax error with the parser message', async () => {
    const directory = await workspace()
    const path = join(directory, DEFAULT_REGISTRY_PATH)
    await writeFile(path, 'models: [unclosed\n')
    const error = startupError(() => loadRegistry(path))
    expect(error.diagnostic.cause).toMatch(/valid YAML/i)
    expect(error.diagnostic.received?.length).toBeGreaterThan(0)
  })
})

describe('installing the registry', () => {
  const providers: ModelProvider[] = [{ id: 'p', protocol: 'openai' }]

  it('replaces the built-in generation when every descriptor is valid', () => {
    const registry = builtIn()
    applyRegistry(registry, [
      { id: 'a', capabilities: ['chat'], targets: [{ provider: 'p' }] },
      { id: 'b', capabilities: ['chat'], targets: [{ provider: 'p' }] },
    ], 'registry.yaml', providers)
    expect(registry.all.map(model => model.id)).toEqual(['a', 'b'])
  })

  it('leaves the built-in generation intact when one descriptor is rejected', () => {
    const registry = builtIn()
    const before = registry.generation
    const error = startupError(() => applyRegistry(registry, [
      { id: 'a', capabilities: ['chat'], targets: [{ provider: 'p' }] },
      { id: 'broken', capabilities: [], targets: [{ provider: 'p' }] },
    ], 'registry.yaml', providers))

    expect(error.diagnostic.expected).toContain('descriptor')
    // Validate-then-commit: not one entry of the rejected bundle landed.
    expect(registry.all.map(model => model.id)).toEqual(['mock-chat'])
    expect(registry.generation).toBe(before)
  })

  it('rejects a target naming an unknown provider and keeps the generation', () => {
    const registry = builtIn()
    const before = registry.generation
    const error = startupError(() => applyRegistry(registry, [
      { id: 'orphan', capabilities: ['chat'], targets: [{ provider: 'nobody' }] },
    ], 'registry.yaml', providers))

    expect(error.diagnostic.received).toMatch(/unknown provider "nobody"/)
    expect(registry.all.map(model => model.id)).toEqual(['mock-chat'])
    expect(registry.generation).toBe(before)
    // The provider from the rejected bundle did not land either.
    expect(registry.getProvider('p')).toBeUndefined()
  })

  it('checks the descriptor fields the route depends on', () => {
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [{ provider: 'p' }],
    })).toBeUndefined()
    expect(validateRegistryModel({
      id: '',
      capabilities: ['chat'],
      targets: [{ provider: 'p' }],
    })).toMatch(/id/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: [],
      targets: [{ provider: 'p' }],
    })).toMatch(/capability/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['telepathy' as 'chat'],
      targets: [{ provider: 'p' }],
    })).toMatch(/unknown capability/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [],
    })).toMatch(/at least one target/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [{ provider: '' }],
    })).toMatch(/provider/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [{ provider: 'p', weight: -1 }],
    })).toMatch(/weight/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [{ provider: 'p' }],
      pricing: { inputPer1k: -1, outputPer1k: 1 },
    })).toMatch(/pricing/)
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [{ provider: 'p' }],
      pricing: { currency: 'CNY' },
    })).toBeUndefined()
    expect(validateRegistryModel({
      id: 'a',
      capabilities: ['chat'],
      targets: [{ provider: 'p' }],
      pricing: { currency: 'EUR' },
    })).toMatch(/pricing\.currency/)
  })
})
