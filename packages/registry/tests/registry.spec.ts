import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  BundleValidationError,
  DEPLOYMENT_ORDER,
  ModelRegistry,
  compareByOrder,
  providerOf,
  targetOf,
} from '@aifudogs/gateway-registry'
import type { DeploymentFacts, ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'

/**
 * The two-level registry (D71): a logical model with `targets[]`, and a
 * provider map that holds each endpoint and credential reference once.
 */

const providers: ModelProvider[] = [
  { id: 'mock', protocol: 'openai' },
  { id: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.test/v1', credentialRef: 'OPENAI_API_KEY' },
]

const models: ModelDescriptor[] = [
  { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
  { id: 'gpt-4o', capabilities: ['chat', 'tools', 'vision'], targets: [{ provider: 'openai' }] },
  { id: 'premium', capabilities: ['chat'], tenants: ['enterprise'], targets: [{ provider: 'openai' }] },
  { id: 'secret', capabilities: ['chat'], tenants: [], targets: [{ provider: 'openai' }] },
  {
    id: 'retired',
    capabilities: ['chat'],
    availableUntil: '2026-01-01T00:00:00.000Z',
    targets: [{ provider: 'openai' }],
  },
  {
    id: 'future',
    capabilities: ['chat'],
    availableFrom: '2027-01-01T00:00:00.000Z',
    targets: [{ provider: 'openai' }],
  },
  { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'openai' }] },
]

/** A registry over the shared fixture. */
function registryOf(entries: readonly ModelDescriptor[] = models): ModelRegistry {
  return new ModelRegistry(entries, { providers })
}

describe('the model registry', () => {
  it('lists every model for a tenant with no restriction', () => {
    const registry = registryOf()
    const visible = registry.visible({ tenant: 'acme', at: new Date('2026-06-01T00:00:00.000Z') })
    expect(visible.map(model => model.id)).toEqual(['mock-chat', 'gpt-4o', 'embed'])
  })

  it('hides a model the tenant is not entitled to', () => {
    const registry = registryOf()
    const visible = registry.visible({ tenant: 'enterprise', at: new Date('2026-06-01T00:00:00.000Z') })
    expect(visible.map(model => model.id)).toContain('premium')
    expect(registry.visible({ tenant: 'acme', at: new Date('2026-06-01T00:00:00.000Z') }))
      .not.toContainEqual(expect.objectContaining({ id: 'premium' }))
  })

  it('hides a model with an empty tenant list from everyone', () => {
    const registry = registryOf()
    for (const tenant of ['acme', 'enterprise']) {
      expect(registry.visible({ tenant, at: new Date('2026-06-01T00:00:00.000Z') }).map(model => model.id))
        .not.toContain('secret')
    }
  })

  it('honours the effective-dated availability window', () => {
    const registry = registryOf()
    const visible = registry.visible({ tenant: 'acme', at: new Date('2026-06-01T00:00:00.000Z') })
    expect(visible.map(model => model.id)).not.toContain('retired')
    expect(visible.map(model => model.id)).not.toContain('future')
  })

  it('resolves a visible model to the target its provider declares', () => {
    const registry = registryOf()
    const route = registry.resolve('gpt-4o', { tenant: 'acme', at: new Date('2026-06-01T00:00:00.000Z') })
    expect(route).toEqual({
      model: 'gpt-4o',
      gatewayModel: 'gpt-4o',
      provider: 'openai',
      upstream: 'https://api.openai.test/v1',
      credentialRef: 'OPENAI_API_KEY',
      targetId: 'openai:gpt-4o',
      reason: 'registry:gpt-4o',
    })
  })

  it('uses the target model id and the provider endpoint when they differ', () => {
    const registry = new ModelRegistry([{
      id: 'local-gemma',
      capabilities: ['chat'],
      targets: [{ provider: 'local', model: 'gemma-4-e4b-it-4bit' }],
    }], {
      providers: [{ id: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1' }],
    })
    expect(registry.resolve('local-gemma', { tenant: 'acme' })).toMatchObject({
      model: 'gemma-4-e4b-it-4bit',
      provider: 'local',
      upstream: 'http://127.0.0.1:8000/v1',
      targetId: 'local:gemma-4-e4b-it-4bit',
    })
  })

  it('reports an invisible model as not found, never as forbidden', () => {
    const registry = registryOf()
    expect(() => registry.resolve('premium', { tenant: 'acme' })).toThrow(GatewayError)
    try {
      registry.resolve('premium', { tenant: 'acme' })
    } catch (error) {
      expect((error as GatewayError).code).toBe('not_found')
    }
  })

  it('refuses a model that does not support chat', () => {
    const registry = registryOf()
    expect(() => registry.resolve('embed', { tenant: 'acme' })).toThrow(/does not support chat/)
  })

  it('reports capabilities', () => {
    const registry = registryOf()
    expect(registry.supports('gpt-4o', 'tools')).toBe(true)
    expect(registry.supports('mock-chat', 'vision')).toBe(false)
  })

  it('registers and unregisters at runtime', () => {
    const registry = new ModelRegistry([], { providers })
    registry.register({ id: 'late', capabilities: ['chat'], targets: [{ provider: 'mock' }] })
    expect(registry.get('late')?.targets[0]?.provider).toBe('mock')
    expect(registry.unregister('late')).toBe(true)
    expect(registry.get('late')).toBeUndefined()
  })

  it('registers providers alongside the models', () => {
    const registry = registryOf()
    expect(registry.getProvider('openai')?.baseUrl).toBe('https://api.openai.test/v1')
    expect(registry.allProviders.map(provider => provider.id)).toEqual(['mock', 'openai'])
    expect(providerOf(registry.get('gpt-4o')!, registry.providers)?.id).toBe('openai')
    expect(targetOf(registry.get('gpt-4o')!)?.provider).toBe('openai')
  })

  it('refuses a provider that declares an unknown protocol', () => {
    const registry = new ModelRegistry()
    expect(() => registry.registerProvider({
      id: 'legacy',
      protocol: 'grpc' as 'openai',
    })).toThrow(/unknown protocol/)
  })

  it('exposes an immutable snapshot with a generation id', () => {
    const registry = registryOf([{ id: 'a', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const snapshot = registry.snapshot()
    expect(snapshot.generation).toBe('gen-0')
    expect(snapshot.models.map(model => model.id)).toEqual(['a'])
  })

  it('applies a bundle and advances the generation', () => {
    const registry = registryOf([{ id: 'a', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const snapshot = registry.applyBundle([
      { id: 'b', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
    ], { generation: 'gen-7' })
    expect(snapshot.generation).toBe('gen-7')
    expect(registry.all.map(model => model.id)).toEqual(['b'])
  })

  it('installs a bundle provider in the same commit as its models', () => {
    const registry = new ModelRegistry()
    registry.applyBundle([{
      id: 'gemma',
      capabilities: ['chat'],
      targets: [{ provider: 'omlx' }],
    }], { providers: [{ id: 'omlx', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1' }] })
    expect(registry.getProvider('omlx')?.baseUrl).toBe('http://127.0.0.1:8000/v1')
    expect(registry.resolve('gemma', { tenant: 'acme' }).upstream).toBe('http://127.0.0.1:8000/v1')
  })

  it('leaves the previous generation fully intact when one target is invalid', () => {
    const registry = registryOf([{ id: 'a', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    expect(() => registry.applyBundle([
      { id: 'b', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      { id: 'bad', capabilities: ['chat'], targets: [{ provider: 'ghost' }] },
    ])).toThrow(/empty target provider|unknown provider/)

    // Nothing from the rejected bundle leaked in, and the old model still
    // resolves — the swap was validate-then-commit, not a partial apply.
    expect(registry.all.map(model => model.id)).toEqual(['a'])
    expect(registry.generation).toBe('gen-0')
    expect(registry.resolve('a', { tenant: 'acme' }).model).toBe('a')
  })

  it('rejects a bundle whose target names an unknown provider and keeps the generation', () => {
    const registry = registryOf([{ id: 'a', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    let seen: unknown
    try {
      registry.applyBundle([
        { id: 'orphan', capabilities: ['chat'], targets: [{ provider: 'nobody' }] },
      ], { providers: [{ id: 'omlx', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1' }] })
    } catch (error) {
      seen = error
    }
    expect(seen).toBeInstanceOf(BundleValidationError)
    expect((seen as BundleValidationError).reason).toMatch(/unknown provider "nobody"/)
    // Not one descriptor, and not one provider, from the rejected bundle landed.
    expect(registry.all.map(model => model.id)).toEqual(['a'])
    expect(registry.getProvider('omlx')).toBeUndefined()
    expect(registry.generation).toBe('gen-0')
  })

  it('rejects a model with no targets', () => {
    const registry = new ModelRegistry()
    expect(() => registry.applyBundle([{ id: 'a', capabilities: ['chat'], targets: [] }]))
      .toThrow(/at least one target/)
  })

  it('rejects a duplicate id in a bundle', () => {
    const registry = new ModelRegistry([], { providers })
    expect(() => registry.applyBundle([
      { id: 'a', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      { id: 'a', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
    ])).toThrow(/duplicate/)
    expect(registry.all).toEqual([])
  })

  it('exposes tier membership', () => {
    const registry = registryOf([
      { id: 'fast', capabilities: ['chat'], tiers: ['fast'], targets: [{ provider: 'mock' }] },
      { id: 'slow', capabilities: ['chat'], tiers: ['slow'], targets: [{ provider: 'mock' }] },
    ])
    expect(registry.inTier('fast').map(model => model.id)).toEqual(['fast'])
  })
})

describe('the two-level descriptor (D71)', () => {
  const twoProviders: ModelProvider[] = [
    { id: 'primary', protocol: 'openai', baseUrl: 'https://primary.test/v1', credentialRef: 'PRIMARY_KEY' },
    { id: 'secondary', protocol: 'openai', baseUrl: 'https://secondary.test/v1', credentialRef: 'SECONDARY_KEY' },
  ]

  it('resolves two models on two providers to their own endpoints', () => {
    const registry = new ModelRegistry([
      {
        id: 'primary-chat',
        canonicalId: 'vendor/chat',
        capabilities: ['chat'],
        targets: [{ provider: 'primary' }],
      },
      {
        id: 'secondary-chat',
        canonicalId: 'vendor/chat',
        capabilities: ['chat'],
        targets: [{ provider: 'secondary' }],
      },
    ], { providers: twoProviders })

    const primary = registry.resolve('primary-chat', { tenant: 'acme' })
    const secondary = registry.resolve('secondary-chat', { tenant: 'acme' })
    expect(primary.upstream).toBe('https://primary.test/v1')
    expect(primary.credentialRef).toBe('PRIMARY_KEY')
    expect(secondary.upstream).toBe('https://secondary.test/v1')
    expect(secondary.credentialRef).toBe('SECONDARY_KEY')
    // The logical identity is shared; the deployments are not.
    expect(registry.canonicalGroups().get('vendor/chat')?.map(model => model.id))
      .toEqual(['primary-chat', 'secondary-chat'])
  })

  it('groups a two-target model under its canonicalId', () => {
    const registry = new ModelRegistry([
      {
        id: 'chat',
        canonicalId: 'vendor/chat',
        capabilities: ['chat'],
        targets: [{ provider: 'primary' }, { provider: 'secondary' }],
      },
      {
        id: 'plain',
        capabilities: ['chat'],
        targets: [{ provider: 'primary' }],
      },
    ], { providers: twoProviders })

    expect(registry.get('chat')?.targets).toHaveLength(2)
    const group = registry.canonicalGroups().get('vendor/chat')
    expect(group?.map(model => model.id)).toEqual(['chat'])
    expect(group?.[0]?.targets.map(target => target.provider)).toEqual(['primary', 'secondary'])
    // A model without a canonicalId is a group of one, keyed by its id.
    expect(registry.canonicalGroups().get('plain')?.map(model => model.id)).toEqual(['plain'])
  })

  it('resolves a multi-target model to the highest-weight healthy target', () => {
    const registry = new ModelRegistry([
      {
        id: 'chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'primary', weight: 1, health: { state: 'healthy' } },
          { provider: 'secondary', weight: 5, health: { state: 'healthy' } },
        ],
      },
    ], { providers: twoProviders })

    const candidates = registry.resolveCandidates('chat', { tenant: 'acme' })
    expect(candidates.map(candidate => candidate.provider)).toEqual(['secondary', 'primary'])
    expect(registry.resolve('chat', { tenant: 'acme' }).provider).toBe('secondary')
  })

  it('prefers a healthy target over a degraded one at equal weight', () => {
    const registry = new ModelRegistry([
      {
        id: 'chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'primary', weight: 2, health: { state: 'degraded' } },
          { provider: 'secondary', weight: 2, health: { state: 'healthy' } },
        ],
      },
    ], { providers: twoProviders })

    expect(registry.resolve('chat', { tenant: 'acme' }).provider).toBe('secondary')
  })

  it('selects the in-region target when residency is constrained', () => {
    const registry = new ModelRegistry([
      {
        id: 'chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'primary', region: 'eu', weight: 10 },
          { provider: 'secondary', region: 'us', weight: 1 },
        ],
      },
    ], { providers: twoProviders })

    const us = registry.resolveCandidates('chat', { tenant: 'acme' }, 'chat', { region: 'us' })
    expect(us).toHaveLength(1)
    expect(us[0]?.provider).toBe('secondary')
    expect(us[0]?.region).toBe('us')
    // Residency is a filter, not a preference: the heavier EU target is not a
    // candidate at all when the request must stay in the US.
    expect(registry.orderedTargets(registry.get('chat')!, { region: 'us' })).toHaveLength(1)
  })

  it('falls back to the provider region when the target declares none', () => {
    const registry = new ModelRegistry([
      { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'regional' }] },
    ], {
      providers: [{ id: 'regional', protocol: 'openai', baseUrl: 'https://regional.test/v1', region: 'ap' }],
    })
    expect(registry.resolve('chat', { tenant: 'acme' }).region).toBe('ap')
    expect(registry.resolveCandidates('chat', { tenant: 'acme' }, 'chat', { region: 'ap' })).toHaveLength(1)
  })

  it('breaks a tie between identical targets by declaration order', () => {
    const registry = new ModelRegistry([
      {
        id: 'chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'secondary', health: { state: 'healthy', inFlight: 1 } },
          { provider: 'primary', health: { state: 'healthy', inFlight: 1 } },
        ],
      },
    ], { providers: twoProviders })

    // Same weight, health and capacity: the final deployment term is the
    // declaration index, not the provider id.
    expect(registry.orderedTargets(registry.get('chat')!).map(target => target.provider))
      .toEqual(['secondary', 'primary'])
  })
})

describe('the shared deployment ordering', () => {
  it('is one exported term list, weight first and declaration last', () => {
    expect(DEPLOYMENT_ORDER.map(term => term.name)).toEqual(['weight', 'health', 'inFlight', 'declaration'])
    expect(DEPLOYMENT_ORDER.map(term => term.direction)).toEqual(['desc', 'asc', 'asc', 'asc'])
  })

  it('orders a target list through the generic comparator', () => {
    const facts: DeploymentFacts[] = [
      { target: { provider: 'light', weight: 1 } },
      { target: { provider: 'heavy', weight: 9, health: { state: 'unhealthy' } } },
      { target: { provider: 'busy', weight: 9, health: { state: 'healthy', inFlight: 4 } } },
      { target: { provider: 'idle', weight: 9, health: { state: 'healthy', inFlight: 1 } } },
    ]

    expect([...facts].sort((left, right) => compareByOrder(DEPLOYMENT_ORDER, left, right))
      .map(fact => fact.target?.provider)).toEqual(['idle', 'busy', 'heavy', 'light'])
  })

  it('uses that term list for orderedTargets, declaration tiebreak included', () => {
    const registry = new ModelRegistry([
      {
        id: 'chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'first', weight: 2, health: { state: 'healthy', inFlight: 2 } },
          { provider: 'fast', weight: 2, health: { state: 'healthy', inFlight: 1 } },
          { provider: 'twin', weight: 2, health: { state: 'healthy', inFlight: 2 } },
          { provider: 'degraded', weight: 2, health: { state: 'degraded', inFlight: 0 } },
          { provider: 'heavy', weight: 3, health: { state: 'unhealthy', inFlight: 0 } },
        ],
      },
    ])

    const model = registry.get('chat')!
    const facts = model.targets.map((target, declaration) => ({ target, declaration }))
    expect(registry.orderedTargets(model).map(target => target.provider))
      .toEqual([...facts].sort((left, right) => compareByOrder(DEPLOYMENT_ORDER, left, right))
        .map(fact => fact.target.provider))
    expect(registry.orderedTargets(model).map(target => target.provider))
      .toEqual(['heavy', 'fast', 'first', 'twin', 'degraded'])
  })
})

describe('the single-target fast path', () => {
  const providers: ModelProvider[] = [
    { id: 'primary', protocol: 'openai' },
    { id: 'secondary', protocol: 'openai' },
  ]

  it('returns the descriptor’s own target array without ordering it', () => {
    const registry = new ModelRegistry([
      { id: 'solo', capabilities: ['chat'], targets: [{ provider: 'primary' }] },
    ], { providers })

    const model = registry.get('solo')!
    expect(registry.orderedTargets(model)).toBe(model.targets)
    expect(registry.orderedTargets(model)[0]).toBe(model.targets[0])
  })

  it('applies the residency filter before the fast path', () => {
    const model: ModelDescriptor = {
      id: 'chat',
      capabilities: ['chat'],
      targets: [
        { provider: 'primary', region: 'eu', weight: 100 },
        { provider: 'secondary', region: 'us', weight: 1 },
      ],
    }
    const registry = new ModelRegistry([model], { providers })

    const us = registry.orderedTargets(model, { region: 'us' })
    expect(us).toHaveLength(1)
    expect(us[0]).toBe(model.targets[1])
  })

  it('returns an empty list for a model with no target in the region', () => {
    const registry = new ModelRegistry([
      { id: 'eu', capabilities: ['chat'], targets: [{ provider: 'primary', region: 'eu' }] },
    ], { providers })

    expect(registry.orderedTargets(registry.get('eu')!, { region: 'us' })).toEqual([])
  })
})
