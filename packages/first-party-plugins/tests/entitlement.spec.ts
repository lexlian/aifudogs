// SPDX-License-Identifier: Apache-2.0
/**
 * The data plane's entitlement enforcement.
 *
 * These cases run the real runtime, the real `authorize` and `route` phases,
 * and a real request scope. The gate's two halves are exercised together: the
 * policy phase resolves the address to its pairs, intersects them with the
 * key's `M`, and records the result; the route phase cannot attempt a pair the
 * key does not hold, on either address form.
 *
 * The grant is two-dimensional: a **direct pair** grants `<provider>/<model>`
 * only, and a **virtual-model ref** grants the VM address plus the VM's pairs
 * through the provider form. A single-model VM is still a VM.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal, RouteDecision, StreamChunk } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, VirtualModel } from '@aifudogs/gateway-registry'
import { failoverDispatch } from '@aifudogs/gateway-routing'
import { apiKeyIdentity, identityPlugin, maxAttemptsOf, policyPlugin, routePlugin } from '../src/index.ts'

const KEY = 'sk-gw-entitlement-test'

const PROVIDERS: readonly ModelProvider[] = [
  { id: 'p1', protocol: 'openai' },
  { id: 'p2', protocol: 'openai' },
  { id: 'p3', protocol: 'openai' },
]

/** `chat` is served by p1 and p2; `embed` by p1 only. */
const MODELS: readonly ModelDescriptor[] = [
  {
    id: 'chat',
    capabilities: ['chat'],
    targets: [{ provider: 'p1' }, { provider: 'p2' }],
  },
  { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
  { id: 'alpha', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
  { id: 'delta', capabilities: ['chat'], targets: [{ provider: 'p2' }] },
  { id: 'gamma', capabilities: ['chat'], targets: [{ provider: 'p3' }] },
]

const VIRTUAL_MODELS: readonly VirtualModel[] = [
  { id: 'v_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] },
  { id: 'v_embed', models: [{ model: 'embed' }] },
  { id: 'v_off', disabled: true, models: [{ model: 'chat' }] },
  { id: 'v_single', models: [{ model: 'alpha', providers: ['p1'] }] },
  { id: 'v_trio', models: [{ model: 'alpha' }, { model: 'delta' }, { model: 'gamma' }] },
  { id: 'v_cap', maxAttempts: 2, models: [{ model: 'alpha' }, { model: 'delta' }, { model: 'gamma' }] },
  // A VM that holds only one provider of the shared model: the cherry-pick
  // fixture for a key that may pin p2 but not the whole of `chat`.
  { id: 'v_p2', models: [{ model: 'chat', providers: ['p2'] }] },
]

/** A registry over the fixture, installed through the bundle boundary. */
function registryOf(
  models: readonly ModelDescriptor[] = MODELS,
  virtualModels: readonly VirtualModel[] = VIRTUAL_MODELS,
): ModelRegistry {
  const registry = new ModelRegistry([], { providers: PROVIDERS })
  registry.applyBundle(models, { providers: PROVIDERS, virtualModels })
  return registry
}

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-entitlement',
    action: 'chat:complete',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    ...overrides,
  }
}

/** The entitlement a test key holds. */
interface KeyEntitlement {
  readonly models?: readonly string[]
  readonly virtualModels?: readonly string[]
  readonly operations?: readonly string[]
}

/** One running runtime over a registry and a key's entitlement. */
interface Fixture {
  readonly runtime: GatewayRuntime
  readonly registry: ModelRegistry
  readonly scope: RequestScope
}

/** A principal with the key's entitlement, as admission would produce it. */
function principalOf(entitlement: KeyEntitlement): Principal {
  return {
    tenant: 'acme',
    principalId: 'caller',
    roles: [],
    credentialFamily: 'virtual_key',
    attributed: true,
    ...entitlement,
  }
}

/**
 * Build a runtime with the key's entitlement and the policy/route phases.
 * @param entitlement - the key's `models`/`virtualModels`/`operations`.
 * @param options - the registry to use and whether to omit the policy plugin.
 * @returns the runtime, registry and an admitted scope for the key.
 */
async function fixture(
  entitlement: KeyEntitlement,
  options: { readonly registry?: ModelRegistry; readonly policy?: boolean } = {},
): Promise<Fixture> {
  const registry = options.registry ?? registryOf()
  const principal = principalOf(entitlement)
  const plugins: GatewayPlugin[] = [
    identityPlugin({
      resolve: admission => (admission.headers.authorization === `Bearer ${KEY}` ? principal : undefined),
    }),
  ]
  if (options.policy !== false) plugins.push(policyPlugin({ registry }))
  plugins.push(routePlugin({ registry }))
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of plugins) runtime.use(plugin)
  await runtime.ready()
  const outcome = await runtime.admit({
    requestId: 'req-entitlement',
    headers: { authorization: `Bearer ${KEY}` },
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  const handle = await createRequestScope(ctx, {
    requestId: 'req-entitlement',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })
  return { runtime, registry, scope: handle.scope }
}

/** Run the authorize and route phases and return the request they wrote. */
async function authorizeAndRoute(
  test: Fixture,
  parsed: GatewayRequest = request(),
): Promise<GatewayRequest> {
  await test.runtime.run(test.scope, parsed, ['authorize', 'route'])
  return parsed
}

/** The recorded entitlement pair order, parsed back from request metadata. */
function recordedPairs(parsed: GatewayRequest): unknown {
  return JSON.parse(parsed.metadata.get('entitlement.pairs') as string)
}

/** The `provider/gatewayModel` spelling of a candidate, the pair key. */
function pairOf(candidate: RouteDecision): string {
  return `${candidate.provider ?? ''}/${candidate.gatewayModel ?? candidate.model}`
}

/** Walk every candidate with a source that records the pair and always fails. */
async function walkAllFailing(candidates: readonly RouteDecision[]): Promise<string[]> {
  const attempted: string[] = []
  const source = (candidate: RouteDecision) => (async function* (): AsyncGenerator<StreamChunk> {
    const pair = pairOf(candidate)
    attempted.push(pair)
    throw new GatewayError('upstream_error', `the ${pair} pair failed`)
  })()
  await expect((async () => {
    for await (const _chunk of failoverDispatch(candidates, source)) { /* unreachable */ }
  })()).rejects.toBeInstanceOf(GatewayError)
  return attempted
}

/** A runtime with only the route phase, for the filter cases. */
async function routeOnly(registry: ModelRegistry): Promise<{ runtime: GatewayRuntime; scope: RequestScope }> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(routePlugin({ registry }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-route', tenant: 'acme', principal: principalOf({}) })
  return { runtime, scope: handle.scope }
}

describe('the entitlement gate', () => {
  it('refuses an address that is not a model address with the one 404 body', async () => {
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'ghost' })))
      .rejects.toMatchObject({
        code: 'not_found',
        status: 404,
        details: { model: 'ghost' },
      })
  })

  it('refuses a key with no pairs as no_covering_grant', async () => {
    const test = await fixture({ operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat' })))
      .rejects.toMatchObject({
        code: 'forbidden',
        status: 403,
        details: { code: 'no_covering_grant' },
      })
  })

  it('refuses a VM address whose ref the key does not hold', async () => {
    const test = await fixture({ models: ['p1/chat'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'v_chat' })))
      .rejects.toMatchObject({
        code: 'forbidden',
        status: 403,
        details: { code: 'no_covering_grant', virtualModel: 'v_chat', model: 'v_chat' },
      })
  })

  it('refuses a direct ref the live catalogue no longer contains and reports it', async () => {
    const test = await fixture({ models: ['p3/chat'], operations: ['All'] })
    // p3 is not a target of `chat` in this generation, so the ref is outside
    // the catalogue and M is empty.
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat' }))).rejects.toMatchObject({
      code: 'forbidden',
      details: { code: 'no_covering_grant', droppedRefs: ['p3/chat'] },
    })
  })

  it('refuses a pair the key does not hold as no_covering_grant, naming the address', async () => {
    const test = await fixture({ models: ['p1/chat'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'p2/chat' }))).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
      details: { code: 'no_covering_grant', model: 'p2/chat' },
    })
  })

  it('refuses a pair the key does not hold even with no authorizer configured', async () => {
    // The plugin is unconditional: no policy bundle, same entitlement.
    const test = await fixture({ models: ['p1/chat'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'p2/chat' }))).rejects.toMatchObject({
      code: 'forbidden',
      details: { code: 'no_covering_grant' },
    })
  })

  it('refuses a held pair without the operation as role_lacks_permission', async () => {
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['messages:complete'] })
    await expect(authorizeAndRoute(test)).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
      details: { code: 'role_lacks_permission', operation: 'chat:complete', model: 'v_chat' },
    })
  })

  it('names the missing operation before the missing capability', async () => {
    // The live bug: a key that holds only `chat:complete` asks a chat-only
    // model for `embeddings:create`. Both refusals are true, and the
    // operation is the one the caller can fix — the table's order is pair,
    // operation, capability, so this is a 403, never the capability 400.
    const test = await fixture({ models: ['p1/chat'], operations: ['chat:complete'] })
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat', action: 'embeddings:create' })))
      .rejects.toMatchObject({
        code: 'forbidden',
        status: 403,
        details: { code: 'role_lacks_permission', operation: 'embeddings:create', model: 'p1/chat' },
      })
  })

  it('refuses a model that cannot perform the operation as invalid_request', async () => {
    const test = await fixture({ models: ['p1/embed'], operations: ['chat:complete'] })
    await expect(authorizeAndRoute(test, request({ model: 'p1/embed' })))
      .rejects.toMatchObject({
        code: 'invalid_request',
        status: 400,
        details: { code: 'capability', operation: 'chat:complete', model: 'p1/embed' },
      })
  })

  it('refuses a held operation the model cannot perform as invalid_request, never 403', async () => {
    // The mirror of the case above: the key holds `embeddings:create` and the
    // model is chat-only, so the capability is the only missing fact — the 400
    // row.
    const test = await fixture({ models: ['p1/chat'], operations: ['embeddings:create'] })
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat', action: 'embeddings:create' })))
      .rejects.toMatchObject({
        code: 'invalid_request',
        status: 400,
        details: { code: 'capability', operation: 'embeddings:create', model: 'p1/chat' },
      })
  })

  it('refuses a ring in which no model can perform the operation with the one 400 body', async () => {
    const test = await fixture({ virtualModels: ['v_trio'], operations: ['embeddings:create'] })
    await expect(authorizeAndRoute(test, request({ model: 'v_trio', action: 'embeddings:create' })))
      .rejects.toMatchObject({
        code: 'invalid_request',
        status: 400,
        message: 'the model "v_trio" cannot perform "embeddings:create"',
        details: { code: 'capability', operation: 'embeddings:create', model: 'v_trio' },
      })
  })

  it('records only the capable models of a ring that spans capabilities', async () => {
    // One capable model in the ring is enough (the ring rule), and the route
    // must receive only that one: an incapable sibling is never attempted.
    const registry = registryOf(MODELS, [
      { id: 'v_mixed', models: [{ model: 'chat' }, { model: 'embed' }] },
    ])
    const test = await fixture(
      { virtualModels: ['v_mixed'], operations: ['embeddings:create'] },
      { registry },
    )
    const parsed = await authorizeAndRoute(test, request({ model: 'v_mixed', action: 'embeddings:create' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/embed'])
    expect(recordedPairs(parsed)).toEqual([{ provider: 'p1', model: 'embed' }])
  })

  it('refuses a key that names a virtual model this generation does not declare as 503', async () => {
    const test = await fixture({ virtualModels: ['v_missing'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat' }))).rejects.toMatchObject({
      code: 'unavailable',
      status: 503,
      details: { code: 'no_entitlement_generation', virtualModel: 'v_missing' },
    })
  })

  it('cherry-picks the entitled candidates in order and records the filtered pair list', async () => {
    const test = await fixture({ virtualModels: ['v_p2'], operations: ['All'] })
    const parsed = await authorizeAndRoute(test, request({ model: 'v_p2' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p2/chat'])
    expect(recordedPairs(parsed)).toEqual([{ provider: 'p2', model: 'chat' }])
    expect(parsed.metadata.get('entitlement.address')).toBe('v_p2')
  })

  it('refuses a disabled virtual model the key holds with virtual_model_disabled', async () => {
    const test = await fixture({ virtualModels: ['v_off'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'v_off' }))).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
      details: { code: 'virtual_model_disabled', virtualModel: 'v_off' },
    })
  })

  it('refuses a virtual-model first segment plus a model, and a three-segment path, as not_found', async () => {
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['All'] })
    for (const address of ['v_chat/chat', 'p1/chat/extra', 'chat', 'p1']) {
      await expect(authorizeAndRoute(test, request({ model: address })))
        .rejects.toMatchObject({ code: 'not_found', details: { model: address } })
    }
  })

  it('accepts the `groups` write alias for a virtual-model ref', async () => {
    // A key record from the previous release still names the VM; the data
    // plane folds the alias onto `virtualModels`.
    const registry = registryOf()
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    for (const plugin of [
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_chat'], operations: ['All'] }] }),
      policyPlugin({ registry }),
      routePlugin({ registry }),
    ]) runtime.use(plugin)
    await runtime.ready()
    const outcome = await runtime.admit({
      requestId: 'req-entitlement',
      headers: { authorization: `Bearer ${KEY}` },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })
    if (!outcome.ok) throw new Error('admission failed')
    expect(outcome.principal.virtualModels).toEqual(['v_chat'])
    const handle = await createRequestScope(ctx, {
      requestId: 'req-entitlement',
      tenant: outcome.tenant,
      principal: outcome.principal,
      carry: outcome.state,
    })
    const parsed = request()
    await runtime.run(handle.scope, parsed, ['authorize', 'route'])
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/chat', 'p2/chat'])
  })
})

describe('the two grants, two addresses', () => {
  it('refuses a direct-pair holder the VM address, but serves the provider address', async () => {
    // The key holds one pair of a three-model VM. The VM definition is live, so
    // a direct pair is not a VM grant.
    const test = await fixture({ models: ['p1/alpha'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({ model: 'v_trio' }))).rejects.toMatchObject({
      code: 'forbidden',
      details: { code: 'no_covering_grant', virtualModel: 'v_trio' },
    })

    const served = await authorizeAndRoute(test, request({ model: 'p1/alpha' }))
    expect(served.candidates?.map(pairOf)).toEqual(['p1/alpha'])
  })

  it('lets a ref holder select any model of the VM', async () => {
    const test = await fixture({ virtualModels: ['v_trio'], operations: ['All'] })
    const parsed = await authorizeAndRoute(test, request({ model: 'v_trio' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/alpha', 'p2/delta', 'p3/gamma'])
    expect(recordedPairs(parsed)).toEqual([
      { provider: 'p1', model: 'alpha' },
      { provider: 'p2', model: 'delta' },
      { provider: 'p3', model: 'gamma' },
    ])
  })

  it('treats a single-model VM as a VM: the pair alone cannot call it', async () => {
    const pairOnly = await fixture({ models: ['p1/alpha'], operations: ['All'] })
    await expect(authorizeAndRoute(pairOnly, request({ model: 'v_single' }))).rejects.toMatchObject({
      code: 'forbidden',
      details: { code: 'no_covering_grant', virtualModel: 'v_single' },
    })
    // The same pair is callable through the provider form.
    await expect(authorizeAndRoute(pairOnly, request({ model: 'p1/alpha' }))).resolves.toBeDefined()

    const refHolder = await fixture({ virtualModels: ['v_single'], operations: ['All'] })
    const parsed = await authorizeAndRoute(refHolder, request({ model: 'v_single' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/alpha'])
  })
})

describe('the live registry expansion', () => {
  it('widens the key when a virtual model gains a provider, with no key edit', async () => {
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['All'] })
    const first = await authorizeAndRoute(test)
    expect(first.candidates?.map(pairOf)).toEqual(['p1/chat', 'p2/chat'])

    // A live VM edit: the model gains a target and the VM names it.
    const models = [{
      id: 'chat',
      capabilities: ['chat' as const],
      targets: [{ provider: 'p1' }, { provider: 'p2' }, { provider: 'p3' }],
    }]
    test.registry.applyBundle(models, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'chat', providers: ['p1', 'p2', 'p3'] }] }],
    })

    const second = await authorizeAndRoute(test, request())
    expect(second.candidates?.map(pairOf)).toEqual(['p1/chat', 'p2/chat', 'p3/chat'])
  })

  it('drops a direct ref whose pair leaves the catalogue and reports it', async () => {
    const test = await fixture({ models: ['p2/chat'], operations: ['All'] })
    // The first generation's catalogue contains p2/chat through v_chat.
    await expect(authorizeAndRoute(test, request({ model: 'p2/chat' }))).resolves.toBeDefined()

    // The last VM drops p2: the direct ref stops resolving.
    test.registry.applyBundle(MODELS, {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'chat', providers: ['p1'] }] }],
    })
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat' }))).rejects.toMatchObject({
      code: 'forbidden',
      details: { code: 'no_covering_grant', droppedRefs: ['p2/chat'] },
    })
  })

  it('does not widen a direct-pair holder when the virtual model gains a provider', async () => {
    // §5.7 item 18: the widening is a VM-ref holder's; the direct pair is a
    // snapshot of the catalogue and stays exactly what the key holds.
    const test = await fixture({ models: ['p1/chat'], operations: ['All'] })
    test.registry.applyBundle([{
      id: 'chat',
      capabilities: ['chat' as const],
      targets: [{ provider: 'p1' }, { provider: 'p2' }, { provider: 'p3' }],
    }], {
      providers: PROVIDERS,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'chat', providers: ['p1', 'p2', 'p3'] }] }],
    })

    const parsed = await authorizeAndRoute(test, request({ model: 'p1/chat' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/chat'])
    // And the widened VM is still not callable without its ref.
    await expect(authorizeAndRoute(test, request({ model: 'v_chat' }))).rejects.toMatchObject({
      code: 'forbidden',
      details: { code: 'no_covering_grant' },
    })
  })

  it('does not grant a pair outside the VM the key holds', async () => {
    // The key holds `v_p2` (chat on p2 only) and a direct ref to p1/chat. The
    // VM address is the VM's ring, so it must not widen to the direct pair.
    const test = await fixture({ virtualModels: ['v_p2'], models: ['p1/chat'], operations: ['All'] })
    const parsed = await authorizeAndRoute(test, request({ model: 'v_p2' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p2/chat'])
    // The direct pair is still callable on its own address.
    await expect(authorizeAndRoute(test, request({ model: 'p1/chat' }))).resolves.toBeDefined()
  })
})

describe('the operation grant', () => {
  it('lets All grant a model operation but not a gateway one', async () => {
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['All'] })
    await expect(authorizeAndRoute(test)).resolves.toBeDefined()
    await expect(test.runtime.run(test.scope, request({ action: 'files:write', model: '' }), ['authorize']))
      .rejects.toMatchObject({
        code: 'forbidden',
        details: { code: 'role_lacks_permission', operation: 'files:write' },
      })
  })

  it('honours an explicitly named gateway operation', async () => {
    const test = await fixture({ operations: ['files:write'] })
    await expect(test.runtime.run(test.scope, request({ action: 'files:write', model: '' }), ['authorize']))
      .resolves.toBeUndefined()
  })

  it('requires the pair for fine_tuning:create', async () => {
    const test = await fixture({ operations: ['fine_tuning:create'] })
    await expect(authorizeAndRoute(test, request({ action: 'fine_tuning:create' })))
      .rejects.toMatchObject({ code: 'forbidden', details: { code: 'no_covering_grant' } })
  })

  it('lets All list models, and refuses a key that does not hold discovery', async () => {
    const all = await fixture({ virtualModels: ['v_chat'], operations: ['All'] })
    await expect(all.runtime.run(all.scope, request({ action: 'models:list', model: '*' }), ['authorize']))
      .resolves.toBeUndefined()
    const narrow = await fixture({ virtualModels: ['v_chat'], operations: ['chat:complete'] })
    await expect(narrow.runtime.run(narrow.scope, request({ action: 'models:list', model: '*' }), ['authorize']))
      .rejects.toMatchObject({ code: 'forbidden', details: { code: 'role_lacks_permission', operation: 'models:list' } })
  })
})

describe('the policy bundle narrows and never widens', () => {
  it('hands the bundle the VM id for a VM address and the model id for a pin', async () => {
    const seen: string[] = []
    const registry = registryOf()
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    for (const plugin of [
      identityPlugin({ resolve: () => principalOf({ virtualModels: ['v_chat'], models: ['p1/chat'], operations: ['All'] }) }),
      policyPlugin({ registry, authorize: (input) => { seen.push(input.model); return { allowed: true } } }),
      routePlugin({ registry }),
    ]) runtime.use(plugin)
    await runtime.ready()
    const outcome = await runtime.admit({
      requestId: 'req-entitlement',
      headers: { authorization: `Bearer ${KEY}` },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })
    if (!outcome.ok) throw new Error('admission failed')
    const handle = await createRequestScope(ctx, {
      requestId: 'req-entitlement',
      tenant: outcome.tenant,
      principal: outcome.principal,
      carry: outcome.state,
    })
    await runtime.run(handle.scope, request({ model: 'v_chat' }), ['authorize'])
    await runtime.run(handle.scope, request({ model: 'p1/chat' }), ['authorize'])
    expect(seen).toEqual(['v_chat', 'chat'])
  })

  it('applies the bundle deny after the entitlement passes', async () => {
    const registry = registryOf()
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    for (const plugin of [
      identityPlugin({ resolve: () => principalOf({ virtualModels: ['v_chat'], operations: ['All'] }) }),
      policyPlugin({ registry, authorize: () => ({ allowed: false, reason: 'no_covering_grant' }) }),
      routePlugin({ registry }),
    ]) runtime.use(plugin)
    await runtime.ready()
    const outcome = await runtime.admit({
      requestId: 'req-entitlement',
      headers: { authorization: `Bearer ${KEY}` },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })
    if (!outcome.ok) throw new Error('admission failed')
    const handle = await createRequestScope(ctx, {
      requestId: 'req-entitlement',
      tenant: outcome.tenant,
      principal: outcome.principal,
      carry: outcome.state,
    })
    await expect(runtime.run(handle.scope, request(), ['authorize', 'route'])).rejects.toMatchObject({
      code: 'forbidden',
      details: { reason: 'no_covering_grant' },
    })
  })

  it('an authorizer that allows everything still cannot widen a key', async () => {
    // The entitlement runs first; a permissive bundle is a narrowing seam, so it
    // cannot manufacture a pair the key does not hold.
    const registry = registryOf()
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    for (const plugin of [
      identityPlugin({ resolve: () => principalOf({ operations: ['chat:complete'] }) }),
      policyPlugin({ registry, authorize: () => ({ allowed: true }) }),
      routePlugin({ registry }),
    ]) runtime.use(plugin)
    await runtime.ready()
    const outcome = await runtime.admit({
      requestId: 'req-entitlement',
      headers: { authorization: `Bearer ${KEY}` },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })
    if (!outcome.ok) throw new Error('admission failed')
    const handle = await createRequestScope(ctx, {
      requestId: 'req-entitlement',
      tenant: outcome.tenant,
      principal: outcome.principal,
      carry: outcome.state,
    })
    await expect(runtime.run(handle.scope, request(), ['authorize', 'route']))
      .rejects.toMatchObject({ code: 'forbidden', details: { code: 'no_covering_grant' } })
  })
})

describe('the authorize gate at its edges', () => {
  it('refuses an action outside the operation vocabulary as a programming fault', async () => {
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['All'] })
    await expect(authorizeAndRoute(test, request({
      action: 'not:an:operation' as NonNullable<GatewayRequest['action']>,
    }))).rejects.toMatchObject({ code: 'internal' })
  })

  it('refuses a key record carrying a retired operation', async () => {
    // A stored operation the normaliser does not know is a bad record, not a
    // caller decision: it fails as invalid_request, never as a 403.
    const test = await fixture({ virtualModels: ['v_chat'], operations: ['legacy:charge'] })
    await expect(authorizeAndRoute(test)).rejects.toMatchObject({
      code: 'invalid_request',
    })
  })

  it('refuses a key that holds no operation at all', async () => {
    const test = await fixture({ virtualModels: ['v_chat'] })
    await expect(authorizeAndRoute(test)).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
      details: { code: 'role_lacks_permission', operation: 'chat:complete' },
    })
  })
})

describe('the route entitlement filter', () => {
  it('drops candidates outside the recorded pairs and preserves order', async () => {
    const { runtime, scope } = await routeOnly(registryOf())
    const parsed = request({ metadata: new Map([
      ['entitlement.pairs', JSON.stringify([{ provider: 'p2', model: 'chat' }])],
    ]) })
    await runtime.run(scope, parsed, ['route'])
    expect(parsed.candidates?.map(pairOf)).toEqual(['p2/chat'])
  })

  it('filters by gateway model, not by served name, across a VM ring', async () => {
    // Two of the three models are entitled; the third is dropped in place.
    const { runtime, scope } = await routeOnly(registryOf())
    const parsed = request({
      model: 'v_trio',
      metadata: new Map([
        ['entitlement.pairs', JSON.stringify([
          { provider: 'p1', model: 'alpha' },
          { provider: 'p3', model: 'gamma' },
        ])],
      ]),
    })
    await runtime.run(scope, parsed, ['route'])
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/alpha', 'p3/gamma'])
  })

  it('changes nothing when the metadata is absent', async () => {
    const { runtime, scope } = await routeOnly(registryOf())
    const parsed = request({ model: 'v_chat' })
    await runtime.run(scope, parsed, ['route'])
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/chat', 'p2/chat'])
  })
})

describe('the failover property (§5.7) — every attempted pair is in key.M', () => {
  it('attempts only the held pair on the provider form', async () => {
    const test = await fixture({ models: ['p1/chat'], operations: ['chat:complete'] })
    const parsed = await authorizeAndRoute(test, request({ model: 'p1/chat' }))
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/chat'])
    expect(await walkAllFailing(parsed.candidates ?? [])).toEqual(['p1/chat'])
  })

  it('attempts only the VM ring on the VM form, never a sibling direct ref', async () => {
    // `p1/chat` is in M through the direct ref, but it is not in v_trio, so the
    // VM address must not attempt it.
    const test = await fixture({ virtualModels: ['v_trio'], models: ['p1/chat'], operations: ['chat:complete'] })
    const parsed = await authorizeAndRoute(test, request({ model: 'v_trio' }))
    const ring = ['p1/alpha', 'p2/delta', 'p3/gamma']
    expect(parsed.candidates?.map(pairOf)).toEqual(ring)

    const attempted = await walkAllFailing(parsed.candidates ?? [])
    expect(attempted).toEqual(ring)
    const entitled = new Set((recordedPairs(parsed) as Array<{ provider: string; model: string }>)
      .map(pair => `${pair.provider}/${pair.model}`))
    for (const pair of attempted) expect(entitled.has(pair)).toBe(true)
  })

  it('bounds the walk at the recorded cap, whose unit is a pair', async () => {
    const test = await fixture({ virtualModels: ['v_cap'], operations: ['chat:complete'] })
    const parsed = await authorizeAndRoute(test, request({ model: 'v_cap' }))
    expect(parsed.candidates).toHaveLength(3)
    expect(maxAttemptsOf(parsed)).toBe(2)

    const attempted: string[] = []
    const source = (candidate: RouteDecision) => (async function* (): AsyncGenerator<StreamChunk> {
      attempted.push(pairOf(candidate))
      throw new GatewayError('upstream_error', 'failed')
    })()
    await expect((async () => {
      for await (const _chunk of failoverDispatch(parsed.candidates ?? [], source, {
        maxAttempts: maxAttemptsOf(parsed),
      })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(GatewayError)
    expect(attempted).toEqual(['p1/alpha', 'p2/delta'])
  })
})
