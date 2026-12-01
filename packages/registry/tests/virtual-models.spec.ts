// SPDX-License-Identifier: Apache-2.0
/**
 * Virtual models, the two address forms, and the pair ring.
 *
 * The parser is grammar-only: one or two addressable segments, folded to lower
 * case. The registry classifies: a bare segment is a **virtual model** (never a
 * model id and never a provider), a two-segment address is
 * `<provider>/<model>`, and `<virtual_model>/<model>` is not an address at all.
 * Every discovery miss answers the same `404` body, echoing the caller's text.
 *
 * A provider address resolves to exactly one pair. A virtual-model address
 * resolves to the VM's **ring**: every model in admin order, each entry's
 * providers in admin order (or every target when the entry omits them). Health
 * and capability are deliberately not consulted here — the route plugin skips
 * an unhealthy pair and the policy phase owns capability — so a rejection here
 * is either a malformed address or a malformed generation.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  BundleValidationError,
  DEFAULT_MAX_ATTEMPTS,
  GroupValidationError,
  MAX_MAX_ATTEMPTS,
  ModelRegistry,
  VirtualModelValidationError,
  isAddressableId,
  parseModelAddress,
  strategyOf,
  validateGroups,
  validateVirtualModels,
} from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, VirtualModel } from '@aifudogs/gateway-registry'

const PROVIDERS: readonly ModelProvider[] = [
  { id: 'azure-us', protocol: 'openai', baseUrl: 'https://us.test/v1', credentialRef: 'AZURE_US_KEY', region: 'us' },
  { id: 'azure-eu', protocol: 'openai', baseUrl: 'https://eu.test/v1', credentialRef: 'AZURE_EU_KEY', region: 'eu' },
  { id: 'volc-ark', protocol: 'openai', region: 'cn-beijing' },
  { id: 'p1', protocol: 'openai' },
  { id: 'p2', protocol: 'openai' },
  { id: 'p3', protocol: 'openai' },
]

const MODELS: readonly ModelDescriptor[] = [
  {
    id: 'gpt-4o',
    capabilities: ['chat', 'tools'],
    targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }],
  },
  { id: 'deepseek-v4-flash', capabilities: ['chat'], targets: [{ provider: 'volc-ark' }] },
  { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'azure-us' }] },
  // Two deployments behind one provider: a provider address must still be a
  // list of one, while a VM entry naming that provider keeps both.
  {
    id: 'twin',
    capabilities: ['chat'],
    targets: [{ provider: 'azure-us', model: 'twin-a' }, { provider: 'azure-us', model: 'twin-b' }],
  },
  // `beta` is served by p1 and p2; a VM entry may select only p2, and the ring
  // must then never contain (p1, beta) — a provider id never expands a model.
  { id: 'alpha', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
  { id: 'beta', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] },
]

/**
 * `v_chat` lists gpt-4o's providers in the reverse of declaration order, so an
 * assertion on its ring cannot accidentally pass by using target order.
 * `v_open` omits `providers`, which must fall back to declaration order.
 * `v_trio` is the three-model ring; `grp_legacy` keeps a v2 id, which stays
 * valid because there is no prefix rule any more.
 */
const VIRTUAL_MODELS: readonly VirtualModel[] = [
  {
    id: 'v_chat',
    models: [
      { model: 'gpt-4o', providers: ['azure-eu', 'azure-us'] },
      { model: 'deepseek-v4-flash' },
    ],
  },
  { id: 'v_open', models: [{ model: 'gpt-4o' }] },
  {
    id: 'v_trio',
    models: [
      { model: 'alpha', providers: ['p1'] },
      { model: 'beta', providers: ['p2'] },
    ],
  },
  { id: 'grp_legacy', disabled: true, models: [{ model: 'gpt-4o' }] },
  // A VM id may equal a model id: the bare token is the VM, the two-segment
  // address is the model.
  { id: 'twin', models: [{ model: 'gpt-4o' }] },
]

const CONTEXT = { tenant: 'acme', at: new Date('2026-06-01T00:00:00.000Z') }

/** A registry over the shared fixture, installed through the bundle boundary. */
function registryOf(virtualModels: readonly VirtualModel[] = VIRTUAL_MODELS): ModelRegistry {
  const registry = new ModelRegistry([], { providers: PROVIDERS })
  registry.applyBundle(MODELS, { providers: PROVIDERS, virtualModels })
  return registry
}

/** Run a call expected to throw and return its `GatewayError`. */
function gatewayErrorOf(run: () => unknown): GatewayError {
  try {
    run()
  } catch (error) {
    if (error instanceof GatewayError) return error
    throw error
  }
  throw new Error('the call succeeded; a GatewayError was expected')
}

/** The generation identity a rejected swap must leave untouched. */
function generationOf(registry: ModelRegistry): unknown {
  return {
    generation: registry.generation,
    models: registry.all.map(model => model.id),
    virtualModels: registry.virtualModels.map(virtualModel => virtualModel.id),
    providers: registry.allProviders.map(provider => provider.id).sort(),
  }
}

describe('the id grammar', () => {
  const accepted = ['mock-chat', 'gpt-4o', 'deepseek-v4-flash', 'v_chat', 'grp_chat', 'a.b_c-d', '0abc', 'v_a.b-c_d']
  const rejected = ['', 'Chat', 'V_Chat', '_x', '-x', '.x', '/x', 'a/b', 'a b', 'v_chat/x']

  it.each(accepted)('accepts %s', (id) => {
    expect(isAddressableId(id)).toBe(true)
  })

  it.each(rejected)('rejects %s', (id) => {
    expect(isAddressableId(id)).toBe(false)
  })

  it('exposes the pair-attempt bounds', () => {
    expect(DEFAULT_MAX_ATTEMPTS).toBe(10)
    expect(MAX_MAX_ATTEMPTS).toBe(10)
  })
})

describe('the model address grammar is grammar-only', () => {
  it.each([
    ['azure-us/gpt-4o', ['azure-us', 'gpt-4o']],
    ['v_chat', ['v_chat']],
    ['V_Chat', ['v_chat']],
    ['Azure-US/GPT-4o', ['azure-us', 'gpt-4o']],
    ['grp_legacy', ['grp_legacy']],
  ])('parses %s into its folded segments', (address, segments) => {
    expect(parseModelAddress(address)).toEqual({ segments })
  })

  it.each([
    ['a three-segment path', 'v_chat/gpt-4o/azure-us'],
    ['an empty first segment', '/gpt-4o'],
    ['an empty model segment', 'azure-us/'],
    ['an empty middle segment', 'azure-us//gpt-4o'],
    ['a non-addressable first segment', '-bad/gpt-4o'],
    ['a non-addressable model segment', 'azure-us/gpt 4o'],
    ['an empty string', ''],
  ])('refuses %s', (_name, address) => {
    expect(parseModelAddress(address)).toBeUndefined()
  })
})

describe('address classification', () => {
  it('classifies a two-segment provider address', () => {
    expect(registryOf().classifyAddress('azure-us/gpt-4o'))
      .toEqual({ kind: 'provider', provider: 'azure-us', model: 'gpt-4o' })
  })

  it('classifies a bare token as a virtual model', () => {
    expect(registryOf().classifyAddress('v_chat')).toEqual({ kind: 'virtual_model', id: 'v_chat' })
  })

  it('folds the case of both segments', () => {
    expect(registryOf().classifyAddress('Azure-US/GPT-4o'))
      .toEqual({ kind: 'provider', provider: 'azure-us', model: 'gpt-4o' })
    expect(registryOf().classifyAddress('V_Chat')).toEqual({ kind: 'virtual_model', id: 'v_chat' })
  })

  it('resolves a VM id that equals a model id to the VM, while the model stays reachable', () => {
    const registry = registryOf()
    expect(registry.classifyAddress('twin')).toEqual({ kind: 'virtual_model', id: 'twin' })
    expect(registry.classifyAddress('azure-us/twin'))
      .toEqual({ kind: 'provider', provider: 'azure-us', model: 'twin' })
    // The VM is the ring; the provider form pins one deployment of the model.
    expect(registry.resolveAddress('twin', CONTEXT).map(route => `${route.provider}/${route.gatewayModel}`))
      .toEqual(['azure-us/gpt-4o', 'azure-eu/gpt-4o'])
    expect(registry.resolveAddress('azure-us/twin', CONTEXT).map(route => route.model)).toEqual(['twin-a'])
  })

  it.each([
    ['a bare model id', 'gpt-4o'],
    ['a bare provider', 'azure-us'],
    ['an unknown virtual model', 'v_ghost'],
    ['a virtual-model first segment plus a model', 'v_chat/gpt-4o'],
    ['a three-segment path', 'v_chat/gpt-4o/azure-us'],
    ['a provider that does not serve the model', 'azure-us/deepseek-v4-flash'],
    ['an unknown model', 'azure-us/ghost'],
    ['an unknown provider', 'azure-xx/gpt-4o'],
  ])('refuses %s with the one 404 body', (_name, address) => {
    const error = gatewayErrorOf(() => registryOf().classifyAddress(address))
    expect(error).toMatchObject({
      code: 'not_found',
      status: 404,
      details: { model: address },
    })
    expect(error.message).toBe(`model "${address}" is not available to this tenant`)
  })

  it('echoes the caller’s own text, not the folded address', () => {
    const error = gatewayErrorOf(() => registryOf().classifyAddress('Ghost/Model'))
    expect(error.details).toEqual({ model: 'Ghost/Model' })
    expect(error.message).toContain('"Ghost/Model"')
  })
})

describe('virtual-model validation at the bundle boundary', () => {
  it('rejects a duplicate virtual-model id', () => {
    const registry = registryOf()
    expect(() => registry.applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [...VIRTUAL_MODELS, { id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
    })).toThrow(VirtualModelValidationError)
    expect(() => registry.applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [...VIRTUAL_MODELS, { id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
    })).toThrow(/duplicate virtual-model id/)
  })

  it('rejects a virtual-model id that collides with a provider in the first-segment namespace', () => {
    // A permissive in-process registration can still produce the collision;
    // the bundle boundary is what refuses it.
    const registry = new ModelRegistry([], { providers: [...PROVIDERS, { id: 'v_chat', protocol: 'openai' }] })
    expect(() => registry.applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
    })).toThrow(/collides with a provider/)
  })

  it('rejects a virtual model that names an unknown model', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'not-a-model' }] }],
    })).toThrow(/unknown model "not-a-model"/)
  })

  it('rejects a provider that is not a target of the model', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o', providers: ['volc-ark'] }] }],
    })).toThrow(/provider "volc-ark", which is not a target/)
  })

  it('rejects a virtual model with no entries', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [] }],
    })).toThrow(/at least one model entry/)
  })

  it('rejects an explicit empty provider list instead of silently using every target', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o', providers: [] }] }],
    })).toThrow(/empty providers list/)
  })

  it('rejects the same model twice in one virtual model', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{
        id: 'v_chat',
        models: [{ model: 'gpt-4o' }, { model: 'gpt-4o', providers: ['azure-us'] }],
      }],
    })).toThrow(/declared more than once/)
  })

  it.each([0, 11, 1.5, -1])('rejects maxAttempts %s', (maxAttempts) => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }], maxAttempts }],
    })).toThrow(/maxAttempts/)
  })

  it.each([1, DEFAULT_MAX_ATTEMPTS, MAX_MAX_ATTEMPTS])('accepts maxAttempts %s', (maxAttempts) => {
    const registry = registryOf([{ id: 'v_chat', models: [{ model: 'gpt-4o' }], maxAttempts }])
    expect(registry.virtualModel('v_chat')?.maxAttempts).toBe(maxAttempts)
  })

  it('rejects an unknown upstream-routing strategy instead of reading it as disabled', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{
        id: 'v_chat',
        models: [{ model: 'gpt-4o' }],
        upstreamRouting: { strategy: 'least_busy' as 'round_robin' },
      }],
    })).toThrow(/strategy "least_busy" is not one of disabled, round_robin/)
  })

  it('rejects a virtual-model id outside the id grammar', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'V Chat', models: [{ model: 'gpt-4o' }] }],
    })).toThrow(/lower-case, slash-free segment/)
  })

  it('rejects a model id outside the address grammar', () => {
    expect(() => registryOf().applyBundle([
      { id: 'GPT-4o', capabilities: ['chat'], targets: [{ provider: 'azure-us' }] },
    ], { providers: PROVIDERS })).toThrow(/model id is not addressable/)
  })

  it('rejects a provider id outside the address grammar', () => {
    expect(() => registryOf().applyBundle(MODELS, {
      providers: [{ id: 'Azure-US', protocol: 'openai' }],
    })).toThrow(/provider id is not addressable/)
  })

  it('reports the first problem through the exported validator', () => {
    expect(validateVirtualModels(VIRTUAL_MODELS, MODELS, PROVIDERS)).toBeUndefined()
    expect(validateVirtualModels([{ id: 'v_chat', models: [] }], MODELS, PROVIDERS)).toEqual({
      virtualModel: 'v_chat',
      reason: 'a virtual model needs at least one model entry',
    })
  })

  it('keeps the deprecated validator and error aliases working for one release', () => {
    expect(validateGroups(VIRTUAL_MODELS, MODELS, PROVIDERS)).toBeUndefined()
    // The alias is a subclass of the new error, and `applyBundle` throws the
    // new one: a caller catching either keeps working.
    expect(new GroupValidationError('v_chat', 'nope')).toBeInstanceOf(VirtualModelValidationError)
    expect(() => registryOf().applyBundle(MODELS, {
      providers: PROVIDERS,
      groups: [{ id: 'v_chat', models: [] }],
    })).toThrow(VirtualModelValidationError)
  })

  it('leaves the previous generation intact when a virtual model is rejected', () => {
    const registry = registryOf()
    const before = generationOf(registry)
    expect(() => registry.applyBundle([
      { id: 'new-model', capabilities: ['chat'], targets: [{ provider: 'azure-us' }] },
    ], {
      providers: [{ id: 'new-provider', protocol: 'openai' }],
      virtualModels: [{ id: 'v_bad', models: [] }],
    })).toThrow(VirtualModelValidationError)

    expect(generationOf(registry)).toEqual(before)
    expect(registry.getProvider('new-provider')).toBeUndefined()
    expect(registry.get('new-model')).toBeUndefined()
  })

  it('does not mutate the previous generation on a model grammar rejection', () => {
    const registry = registryOf()
    const before = generationOf(registry)
    expect(() => registry.applyBundle([
      { id: 'bad/model', capabilities: ['chat'], targets: [{ provider: 'azure-us' }] },
    ], { providers: PROVIDERS })).toThrow(BundleValidationError)
    expect(generationOf(registry)).toEqual(before)
  })
})

describe('the committed virtual-model view', () => {
  it('exposes virtual models in declaration order and by id', () => {
    const registry = registryOf()
    expect(registry.virtualModels.map(virtualModel => virtualModel.id))
      .toEqual(['v_chat', 'v_open', 'v_trio', 'grp_legacy', 'twin'])
    expect(registry.virtualModel('v_chat')?.models.map(entry => entry.model))
      .toEqual(['gpt-4o', 'deepseek-v4-flash'])
    expect(registry.virtualModel('v_missing')).toBeUndefined()
  })

  it('keeps the deprecated `groups`/`group` accessors as aliases', () => {
    const registry = registryOf()
    expect(registry.groups.map(virtualModel => virtualModel.id))
      .toEqual(registry.virtualModels.map(virtualModel => virtualModel.id))
    expect(registry.group('v_chat')).toBe(registry.virtualModel('v_chat'))
  })

  it('carries the frozen virtual models in the snapshot', () => {
    const snapshot = registryOf().snapshot()
    expect(snapshot.virtualModels.map(virtualModel => virtualModel.id))
      .toEqual(['v_chat', 'v_open', 'v_trio', 'grp_legacy', 'twin'])
    expect(snapshot.groups).toBe(snapshot.virtualModels)
    expect(Object.isFrozen(snapshot.virtualModels)).toBe(true)
    expect(Object.isFrozen(snapshot.virtualModels[0])).toBe(true)
  })

  it('reads the routing strategy, defaulting to disabled', () => {
    const registry = registryOf([
      { id: 'v_off', models: [{ model: 'gpt-4o' }] },
      { id: 'v_rr', upstreamRouting: { strategy: 'round_robin' }, models: [{ model: 'gpt-4o' }] },
    ])
    expect(strategyOf(registry.virtualModel('v_off')!)).toBe('disabled')
    expect(strategyOf(registry.virtualModel('v_rr')!)).toBe('round_robin')
  })
})

describe('the provider address pins one pair', () => {
  it('resolves to exactly one pair, naming the gateway model beside the served name', () => {
    const routes = registryOf().resolveAddress('azure-us/gpt-4o', CONTEXT)
    expect(routes).toHaveLength(1)
    expect(routes[0]).toMatchObject({
      provider: 'azure-us',
      model: 'gpt-4o',
      gatewayModel: 'gpt-4o',
      upstream: 'https://us.test/v1',
      credentialRef: 'AZURE_US_KEY',
      reason: 'registry:azure-us/gpt-4o',
    })
  })

  it('pins one deployment even when the provider serves two', () => {
    expect(registryOf().resolveAddress('azure-us/twin', CONTEXT).map(route => route.model))
      .toEqual(['twin-a'])
  })

  it('never expands to another model, whatever the model list of the VM', () => {
    const registry = registryOf()
    expect(registry.resolveAddress('azure-eu/gpt-4o', CONTEXT).map(route => route.gatewayModel))
      .toEqual(['gpt-4o'])
    expect(registry.resolveAddress('p1/alpha', CONTEXT).map(route => route.gatewayModel))
      .toEqual(['alpha'])
  })

  it('does not consult the capability: the policy phase owns that refusal', () => {
    // `embed` cannot chat, but address resolution is not the operation gate.
    expect(registryOf().resolveAddress('azure-us/embed', CONTEXT)).toHaveLength(1)
  })
})

describe('the virtual-model address resolves to the ring', () => {
  it('resolves the ring in admin order, model by model', () => {
    const routes = registryOf().resolveAddress('v_chat', CONTEXT)
    expect(routes.map(route => `${route.provider}/${route.gatewayModel}`)).toEqual([
      'azure-eu/gpt-4o',
      'azure-us/gpt-4o',
      'volc-ark/deepseek-v4-flash',
    ])
    expect(routes.every(route => route.reason === 'registry:v_chat')).toBe(true)
  })

  it('falls back to target declaration order when an entry omits providers', () => {
    const routes = registryOf().resolveAddress('v_open', CONTEXT)
    expect(routes.map(route => route.provider)).toEqual(['azure-us', 'azure-eu'])
    expect(routes.map(route => route.reason)).toEqual(['registry:v_open', 'registry:v_open'])
  })

  it('keeps a named provider’s pair once, whichever deployment serves it', () => {
    // A pair is `(provider, model)`, not a deployment: `twin` has two targets
    // on azure-us, and the entry names the provider, so the ring carries the
    // pair once (the provider form pins one deployment the same way).
    const registry = registryOf([{ id: 'v_twin', models: [{ model: 'twin', providers: ['azure-us'] }] }])
    expect(registry.resolveAddress('v_twin', CONTEXT).map(route => route.targetId)).toEqual(['azure-us:twin-a'])
  })

  it('keeps one pair when an omitted provider list repeats a provider', () => {
    // `twin` has two targets on azure-us. Omitting `providers` expands every
    // target, so the provider name repeats; the attempt unit is still the pair.
    const registry = registryOf([{ id: 'v_twin_open', models: [{ model: 'twin' }] }])
    expect(registry.resolveAddress('v_twin_open', CONTEXT).map(route => route.targetId))
      .toEqual(['azure-us:twin-a'])
  })

  it('never expands a provider to another model (no (p1, beta) pair)', () => {
    // `beta` is served by p1 and p2, but v_trio declares it on p2 only. A
    // failure at (p1, alpha) must not reach (p1, beta).
    const routes = registryOf().resolveAddress('v_trio', CONTEXT)
    expect(routes.map(route => `${route.provider}/${route.gatewayModel}`)).toEqual(['p1/alpha', 'p2/beta'])
  })

  it('folds the address case', () => {
    expect(registryOf().resolveAddress('V_CHAT', CONTEXT).map(route => route.provider))
      .toEqual(['azure-eu', 'azure-us', 'volc-ark'])
  })

  it('filters the ring to the requested region without reordering the rest', () => {
    const routes = registryOf().resolveAddress('v_chat', CONTEXT, { region: 'eu' })
    expect(routes.map(route => route.provider)).toEqual(['azure-eu'])
  })

  it('returns no pair when the region filter removes every target', () => {
    expect(registryOf().resolveAddress('v_chat', CONTEXT, { region: 'apac' })).toEqual([])
  })

  it('refuses a disabled virtual model with virtual_model_disabled', () => {
    expect(gatewayErrorOf(() => registryOf().resolveAddress('grp_legacy', CONTEXT))).toMatchObject({
      code: 'forbidden',
      status: 403,
      details: { code: 'virtual_model_disabled', virtualModel: 'grp_legacy' },
    })
  })

  it('refuses every non-address with the same 404 body', () => {
    const registry = registryOf()
    for (const address of ['gpt-4o', 'azure-us', 'v_ghost', 'v_chat/gpt-4o', 'v_chat/gpt-4o/azure-us']) {
      expect(gatewayErrorOf(() => registry.resolveAddress(address, CONTEXT))).toMatchObject({
        code: 'not_found',
        status: 404,
        details: { model: address },
      })
    }
  })
})
