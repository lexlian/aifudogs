// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  cacheFacts,
  compressionFacts,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  runChunkWaterfall,
  toolCallFacts,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { estimateTextTokens, GatewayError } from '@aifudogs/gateway-core'
import { segmentPrefix } from '@aifudogs/gateway-cache'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { guardrailPlugin } from '@aifudogs/gateway-guardrail'
import {
  apiKeyIdentity,
  cacheLookupPlugin,
  compressionPlugin,
  ENTITLEMENT_PAIRS_KEY,
  firstPartyPlugins,
  identityPlugin,
  localIdentityPlugin,
  policyPlugin,
  routePlugin,
  toolCallInspector,
  upstreamPlugin,
} from '../src/index.ts'
import { LocalIdentity, VirtualKeyStore } from '@aifudogs/gateway-identity'
import type { KeyHasher } from '@aifudogs/gateway-identity'

/**
 * The first-party plugin set.
 *
 * Each plugin is exercised through the real runtime and a real request scope:
 * the contribution has to arrive through the phase machinery, not through a
 * direct function call, or it would not be a plugin.
 */

const KEY = 'sk-gw-plugin-test'

/** The admission record every test admits with. */
function input(authorization?: string): Parameters<GatewayRuntime['admit']>[0] {
  return {
    requestId: 'req-1',
    headers: authorization === undefined ? {} : { authorization: `Bearer ${authorization}` },
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  }
}

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock/mock-chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    ...overrides,
  }
}

/** A runtime with the supplied plugins registered. */
async function runtimeWith(plugins: Parameters<GatewayRuntime['use']>[0][]): Promise<GatewayRuntime> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of plugins) runtime.use(plugin)
  await runtime.ready()
  return runtime
}

/** Admit, then mint the request scope from the outcome. */
async function scopeFor(runtime: GatewayRuntime, authorization?: string) {
  const outcome = await runtime.admit(input(authorization))
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  const ctx = new Context()
  return await createRequestScope(ctx, {
    requestId: 'req-1',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })
}

describe('identity plugins (D31)', () => {
  it('assigns the principal a configured key names', async () => {
    const runtime = await runtimeWith([apiKeyIdentity({
      keys: [{ key: KEY, tenant: 'acme', principalId: 'developer' }],
    })])
    const outcome = await runtime.admit(input(KEY))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('unreachable')
    // A key carries no roles: its authority is its entitlement.
    expect(outcome.principal).toMatchObject({ tenant: 'acme', principalId: 'developer', roles: [] })
  })

  it('binds a configured data region to the plaintext-key principal', async () => {
    const runtime = await runtimeWith([apiKeyIdentity({
      keys: [{ key: KEY, tenant: 'acme', dataRegion: 'eu-west-1' }],
    })])
    const outcome = await runtime.admit(input(KEY))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('unreachable')
    expect(outcome.principal.dataRegion).toBe('eu-west-1')
  })

  it('refuses a request with no credential and one with the wrong key', async () => {
    const runtime = await runtimeWith([apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] })])
    for (const presented of [undefined, 'sk-gw-other']) {
      const outcome = await runtime.admit(input(presented))
      expect(outcome.ok).toBe(false)
    }
  })

  it('reads the same evidence as the identity file mode', async () => {
    const runtime = await runtimeWith([apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] })])
    // `x-api-key` wins over a bearer, as it does in the identity package.
    expect((await runtime.admit({
      requestId: 'req-1',
      headers: { 'x-api-key': KEY, authorization: 'Bearer wrong' },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })).ok).toBe(true)
    // A non-virtual-key `x-api-key` is not evidence; the bearer is read.
    expect((await runtime.admit({
      requestId: 'req-1',
      headers: { 'x-api-key': 'plain', authorization: `Bearer ${KEY}` },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })).ok).toBe(true)
    // ...and with no bearer, that request has no credential at all.
    expect((await runtime.admit({
      requestId: 'req-1',
      headers: { 'x-api-key': 'plain' },
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })).ok).toBe(false)
  })

  it('refuses an unusable key set at registration', () => {
    expect(() => apiKeyIdentity({ keys: [] })).toThrow(/at least one key/)
    expect(() => apiKeyIdentity({ keys: [{ key: '', tenant: 'acme' }] })).toThrow(/empty/)
    expect(() => apiKeyIdentity({ keys: [{ key: 'plain-dev', tenant: 'acme' }] })).toThrow(/sk-gw-/)
    expect(() => apiKeyIdentity({ keys: [{ key: KEY, tenant: '' }] })).toThrow(/tenant/)
    expect(() => apiKeyIdentity({ keys: [{ key: KEY, tenant: 'a' }, { key: KEY, tenant: 'b' }] }))
      .toThrow(/twice/)
  })

  it('adapts any resolver, and an undefined answer is not an error', async () => {
    const runtime = await runtimeWith([identityPlugin({
      resolve: admission => admission.headers.authorization === 'Bearer yes'
        ? { tenant: 'acme', principalId: 'resolved', roles: [] }
        : undefined,
    })])
    expect((await runtime.admit(input('yes'))).ok).toBe(true)
    expect((await runtime.admit(input('no'))).ok).toBe(false)
  })

  it('carries a verified key’s entitlements onto the request scope unchanged', async () => {
    const hasher: KeyHasher = {
      salt: () => '00112233445566778899aabbccddeeff',
      derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
    }
    const store = new VirtualKeyStore({ hasher })
    const entitlement = {
      models: ['azure-us/gpt-4o'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: ['bt_prod', 'bt_team_mlops'],
    }
    const issued = await store.issue({ name: 'entitled', orgId: 'acme', ...entitlement })
    const identity = new LocalIdentity({
      document: { version: 2, org: { orgId: 'acme' }, keys: store.records },
      hasher,
    })
    const runtime = await runtimeWith([localIdentityPlugin(identity)])
    const scope = await scopeFor(runtime, issued.plaintext)
    // The plugin spreads the resolved chain onto the principal, so nothing in
    // the copy may drop a list the record declared.
    expect(scope.scope.principal).toMatchObject({
      ...entitlement,
      budgetTagId: 'bt_prod',
      credentialFamily: 'virtual_key',
      attributed: true,
    })
  })
})

describe('the default set', () => {
  it('refuses to assemble without an identity plugin', () => {
    expect(() => firstPartyPlugins({
      identity: [],
      registry: new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }]),
    })).toThrow(/anonymous mode/)
  })

  it('registers identity, policy, cache, and route', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const runtime = await runtimeWith([...firstPartyPlugins({
      identity: [apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] })],
      registry,
      authorize: () => ({ allowed: true }),
    })])
    const names = runtime.ordering().map(entry => entry.plugin)
    expect(names).toEqual(expect.arrayContaining([
      'identity.api-key',
      'policy.bundle',
      'cache.lookup',
      'route.registry',
    ]))
  })

  it('registers the entitlement gate even when no authorizer is configured (AP8)', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const runtime = await runtimeWith([...firstPartyPlugins({
      identity: [apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] })],
      registry,
    })])
    expect(runtime.ordering().map(entry => entry.plugin)).toContain('policy.bundle')
  })
})

describe('the compress plugin', () => {
  const system = 'You must always answer in JSON. Never invent facts.'
  const older = 'x'.repeat(4_000)
  const live = JSON.stringify(
    Array.from({ length: 80 }, (_, index) => ({
      id: index,
      status: 'ok',
      message: index === 61 ? 'fatal: upstream reset' : `result ${index}`,
    })),
  )

  it('rewrites the live zone and records the fact', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      compressionPlugin({ profile: { minTokens: 1, minSavings: 0 } }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request({
      messages: [
        { role: 'system', content: system },
        { role: 'assistant', content: older },
        { role: 'user', content: live },
      ],
    })
    await runtime.run(handle.scope, parsed, ['compress'])
    expect(parsed.messages[0]?.content).toBe(system)
    expect(parsed.messages[1]?.content).toBe(older)
    expect(parsed.messages[2]?.content.length).toBeLessThan(live.length)
    expect(parsed.messages[2]?.content).toContain('fatal: upstream reset')
    expect(compressionFacts(handle.scope)).toMatchObject({
      applied: true,
      stage: 'extractive',
      contentType: 'json',
    })
    expect(compressionFacts(handle.scope)!.tokensBefore).toBeGreaterThan(compressionFacts(handle.scope)!.tokensAfter)
  })

  it('runs before cacheLookup and leaves the prefix hash unchanged', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      compressionPlugin({ profile: { minTokens: 1, minSavings: 0 } }),
      cacheLookupPlugin(),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request({
      messages: [
        { role: 'system', content: system },
        { role: 'assistant', content: older },
        { role: 'user', content: live },
      ],
    })
    await runtime.run(handle.scope, parsed, ['compress', 'cacheLookup'])
    const compressedPrefix = cacheFacts(handle.scope)?.prefixHash
    const plainScope = await scopeFor(runtime, KEY)
    const plain = request({
      messages: [
        { role: 'system', content: system },
        { role: 'assistant', content: older },
        { role: 'user', content: live },
      ],
    })
    await runtime.run(plainScope.scope, plain, ['cacheLookup'])
    // The live-zone rewrite is not in the stable prefix, so the prefix identity
    // is the same with and without compression (D-C05-9).
    expect(compressedPrefix).toBe(cacheFacts(plainScope.scope)?.prefixHash)
    const order = runtime.ordering().map(entry => entry.phase)
    expect(order.indexOf('compress')).toBeLessThan(order.lastIndexOf('cacheLookup'))
  })

  it('fails open with degraded:true when the compressor throws', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      compressionPlugin({
        profile: { minTokens: 1, minSavings: 0 },
        countTokens: () => {
          throw new Error('estimator unavailable')
        },
      }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request({ messages: [{ role: 'user', content: live }] })
    await runtime.run(handle.scope, parsed, ['compress'])
    expect(parsed.messages[0]?.content).toBe(live)
    expect(compressionFacts(handle.scope)).toMatchObject({
      applied: false,
      degraded: true,
      reason: 'estimator unavailable',
    })
  })
})

describe('the route plugin', () => {
  it('records the resolved route on the request', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      routePlugin({ registry }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request()
    await runtime.run(handle.scope, parsed, ['route'])
    expect(parsed.route).toMatchObject({ provider: 'mock', reason: 'registry:mock/mock-chat' })
    expect(parsed.metadata.get('route.requested')).toBe('mock/mock-chat')
  })

  it('fails closed on an address for a model the tenant cannot see', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      routePlugin({ registry }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await expect(runtime.run(handle.scope, request({ model: 'mock/missing' }), ['route']))
      .rejects.toMatchObject({ code: 'not_found' })
  })

  it('refuses with a structured 4xx when readiness excludes every target', async () => {
    const registry = new ModelRegistry([{
      id: 'chat',
      capabilities: ['chat'],
      targets: [{ provider: 'loading' }],
    }])
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      routePlugin({ registry, isTargetReady: async () => false }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await expect(runtime.run(handle.scope, request({ model: 'loading/chat' }), ['route']))
      .rejects.toMatchObject({ code: 'invalid_request', status: 400 })
  })

  it('keeps a candidate eligible when its probe has no observation', async () => {
    const registry = new ModelRegistry([{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'local' }] }])
    const states = new Map<string, 'ready' | 'loading'>()
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      routePlugin({
        registry,
        isTargetReady: (route) => {
          const state = states.get(route.targetId ?? '')
          return state === undefined || state === 'ready'
        },
      }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request({ model: 'local/chat' })
    await runtime.run(handle.scope, parsed, ['route'])
    expect(parsed.route?.provider).toBe('local')
  })

  it('uses the authenticated principal region when no explicit reader is supplied', async () => {
    const registry = new ModelRegistry([{
      id: 'chat', capabilities: ['chat'], targets: [
        { provider: 'eu', region: 'eu' },
        { provider: 'us', region: 'us' },
      ],
    }])
    const runtime = await runtimeWith([
      identityPlugin({
        resolve: () => ({ tenant: 'acme', principalId: 'caller', dataRegion: 'eu', roles: [] }),
      }),
      routePlugin({ registry }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request({ model: 'eu/chat' })
    await runtime.run(handle.scope, parsed, ['route'])
    expect(parsed.route).toMatchObject({ provider: 'eu', region: 'eu' })
  })

  it('fails before dispatch when the principal has no eligible target', async () => {
    const registry = new ModelRegistry([{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'eu', region: 'eu' }] }])
    let dialed = false
    const runtime = await runtimeWith([
      identityPlugin({
        resolve: () => ({ tenant: 'acme', principalId: 'caller', dataRegion: 'us', roles: [] }),
      }),
      routePlugin({ registry }),
      upstreamPlugin({ dispatchFor: () => {
        dialed = true
        return async function* () { yield { type: 'finish', reason: 'stop' } as const }
      } }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await expect(runtime.run(handle.scope, request({ model: 'eu/chat' }), ['route', 'upstream'])).rejects.toMatchObject({ code: 'invalid_request' })
    expect(dialed).toBe(false)
  })
})

describe('the upstream phase producer (D68)', () => {
  it('records a dispatch thunk and does not consume it', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    let calls = 0
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      routePlugin({ registry }),
      upstreamPlugin({
        dispatchFor: () => () => {
          calls += 1
          return (async function* () {
            yield { type: 'finish', reason: 'stop' } as const
          })()
        },
      }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request()
    await runtime.run(handle.scope, parsed, ['route', 'upstream'])
    // Recording is not dialling: the phase must not consume the stream.
    expect(calls).toBe(0)
    expect(parsed.dispatch).toBeTypeOf('function')
    const chunks: StreamChunk[] = []
    for await (const chunk of parsed.dispatch!()) chunks.push(chunk)
    expect(calls).toBe(1)
    expect(chunks).toEqual([{ type: 'finish', reason: 'stop' }])
  })
})

/**
 * A registry with one model and one virtual model, so an in-process key can
 * hold a live entitlement. The policy plugin expands the ref against this
 * generation.
 *
 * The dev key record below still spells the ref as `groups`: `DevApiKey` has
 * no `virtualModels` field yet, and the policy plugin folds the deprecated
 * alias, which is the one-release contract.
 */
function policyRegistry(): ModelRegistry {
  const providers = [{ id: 'mock', protocol: 'openai' as const }]
  const registry = new ModelRegistry([], { providers })
  registry.applyBundle(
    [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
    { providers, virtualModels: [{ id: 'v_all', models: [{ model: 'mock-chat' }] }] },
  )
  return registry
}

describe('the policy plugin (D30)', () => {
  it('reads the data class from the guardrail, never from a request header', async () => {
    const seen: Array<string | undefined> = []
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_all'], operations: ['All'] }] }),
      guardrailPlugin({ mode: 'monitor' }),
      policyPlugin({ registry: policyRegistry(), authorize: (input) => { seen.push(input.dataClass); return { allowed: true } } }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request({
      messages: [{ role: 'user', content: 'mail alice@example.com' }],
      // A caller cannot select the class: the header is never read.
      metadata: new Map([['x-aifudogs-data-class', 'public']]),
    }), ['request', 'authorize'])
    expect(seen).toEqual(['confidential'])
  })

  it('refuses a denied request with a 403 that keeps its code', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_all'], operations: ['All'] }] }),
      policyPlugin({ registry: policyRegistry(), authorize: () => ({ allowed: false, reason: 'no_covering_grant' }) }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await expect(runtime.run(handle.scope, request(), ['authorize']))
      .rejects.toMatchObject({ status: 403 })
    await expect(runtime.run(handle.scope, request(), ['authorize']))
      .rejects.toBeInstanceOf(GatewayError)
  })

  it('authorizes a list endpoint by the models:list operation, not a per-model predicate', async () => {
    const seen: string[] = []
    const registry = policyRegistry()
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_all'], operations: ['models:list'] }] }),
      policyPlugin({ registry, authorize: (input) => { seen.push(input.action); return { allowed: true } } }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const parsed = request({ action: 'models:list', model: '*' })
    await runtime.run(handle.scope, parsed, ['authorize'])
    // The route builds the address list itself from the key's `M`, so the
    // phase installs no per-model predicate the list route would apply and
    // records no pair order: a list request names no pair. The bundle
    // authorizer is therefore not consulted either.
    expect(parsed.metadata.get(ENTITLEMENT_PAIRS_KEY)).toBeUndefined()
    expect(seen).toEqual([])
  })

  it('serves a list endpoint for All, and refuses a key that lacks models:list', async () => {
    const registry = policyRegistry()
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_all'], operations: ['All'] }] }),
      policyPlugin({ registry }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await expect(runtime.run(handle.scope, request({ action: 'models:list', model: '*' }), ['authorize']))
      .resolves.toBeUndefined()

    // A narrow key does not hold discovery, and is told so by name.
    const narrow = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_all'], operations: ['chat:complete'] }] }),
      policyPlugin({ registry }),
    ])
    const narrowHandle = await scopeFor(narrow, KEY)
    await expect(narrow.run(narrowHandle.scope, request({ action: 'models:list', model: '*' }), ['authorize']))
      .rejects.toMatchObject({
        status: 403,
        details: { code: 'role_lacks_permission', operation: 'models:list' },
      })
  })

  it('authorizes the action the request names', async () => {
    const seen: string[] = []
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme', groups: ['v_all'], operations: ['All'] }] }),
      policyPlugin({ registry: policyRegistry(), authorize: (input) => { seen.push(input.action); return { allowed: true } } }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request({ action: 'messages:complete' }), ['authorize'])
    expect(seen).toEqual(['messages:complete'])
  })
})

describe('the cache lookup plugin', () => {
  it('records the prefix identity and its eligibility', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin({ estimateTokens: () => 2_048 }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request({
      messages: [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'hi' },
      ],
    }), ['cacheLookup'])
    const facts = cacheFacts(handle.scope)
    expect(facts?.eligible).toBe(true)
    expect(facts?.prefixHash).toMatch(/^[0-9a-f]{64}$/)
    expect(facts?.stableChars).toBeGreaterThan(0)
  })

  it('changes the prefix hash when the tool schema changes (C10)', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin({ estimateTokens: () => 2_048 }),
    ])
    const withSearch = await scopeFor(runtime, KEY)
    await runtime.run(withSearch.scope, request({
      messages: [{ role: 'user', content: 'same prompt' }],
      parameters: { tools: [{ type: 'function', function: { name: 'search' } }] },
    }), ['cacheLookup'])
    const withLookup = await scopeFor(runtime, KEY)
    await runtime.run(withLookup.scope, request({
      messages: [{ role: 'user', content: 'same prompt' }],
      parameters: { tools: [{ type: 'function', function: { name: 'lookup' } }] },
    }), ['cacheLookup'])
    const withoutTools = await scopeFor(runtime, KEY)
    await runtime.run(withoutTools.scope, request({
      messages: [{ role: 'user', content: 'same prompt' }],
    }), ['cacheLookup'])
    const hashes = [withSearch, withLookup, withoutTools].map(handle => cacheFacts(handle.scope)?.prefixHash)
    expect(new Set(hashes).size).toBe(3)
  })

  it('binds the prefix hash to the tenant (D-C3)', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }, { key: `${KEY}-2`, tenant: 'globex' }] }),
      cacheLookupPlugin({ estimateTokens: () => 2_048 }),
    ])
    const acme = await scopeFor(runtime, KEY)
    await runtime.run(acme.scope, request({
      messages: [{ role: 'user', content: 'identical prompt' }],
    }), ['cacheLookup'])
    const globex = await scopeFor(runtime, `${KEY}-2`)
    await runtime.run(globex.scope, request({
      messages: [{ role: 'user', content: 'identical prompt' }],
    }), ['cacheLookup'])
    expect(cacheFacts(acme.scope)?.stableChars).toBe(cacheFacts(globex.scope)?.stableChars)
    expect(cacheFacts(acme.scope)?.prefixHash).not.toBe(cacheFacts(globex.scope)?.prefixHash)
    expect(cacheFacts(acme.scope)?.namespace).toBe('acme')
  })

  it('reports a prefix below the provider minimum as ineligible', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin({ estimateTokens: () => 10 }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request(), ['cacheLookup'])
    expect(cacheFacts(handle.scope)?.eligible).toBe(false)
    expect(cacheFacts(handle.scope)?.reason).toMatch(/minimum/)
  })

  it('takes the minimum from the model the address names', async () => {
    // The deployment default is 1024 tokens; the model caches from 8. The
    // plugin runs before `route`, so the policy arrives by address.
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin({
        estimateTokens: () => 100,
        policyOf: request => (request.model === 'local/probe' ? { minPrefixTokens: 8 } : undefined),
      }),
    ])
    const pinned = await scopeFor(runtime, KEY)
    await runtime.run(pinned.scope, request({ model: 'local/probe' }), ['cacheLookup'])
    expect(cacheFacts(pinned.scope)?.eligible).toBe(true)

    const other = await scopeFor(runtime, KEY)
    await runtime.run(other.scope, request({ model: 'cloud/probe' }), ['cacheLookup'])
    expect(cacheFacts(other.scope)?.eligible).toBe(false)
  })

  it('lets the deployment switch L0 off over a model that declares facts', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin({
        l0: { enabled: false },
        estimateTokens: () => 100,
        policyOf: () => ({ minPrefixTokens: 8 }),
      }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request({ model: 'local/probe' }), ['cacheLookup'])
    // The identity is still recorded; the marker budget is zero.
    expect(cacheFacts(handle.scope)?.prefixHash).toMatch(/^[0-9a-f]{64}$/)
    expect(cacheFacts(handle.scope)?.breakpoints).toBe(0)
  })

  it('honours the policy style when no lookup injects one', async () => {
    // `cache.l0.style` used to be shadowed by a hard-coded 'openai' here.
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin({ l0: { style: 'anthropic' }, estimateTokens: () => 2_048 }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request(), ['cacheLookup'])
    expect(cacheFacts(handle.scope)?.style).toBe('anthropic')
  })

  it('counts a CJK stable prefix with the default estimate exactly as the ledger does', async () => {
    // No injected estimateTokens: this exercises cache-lookup's default (core estimateTokens).
    const messages: GatewayRequest['messages'] = [
      { role: 'system', content: '你好世界' },
      { role: 'user', content: 'hi' },
    ]
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin(),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request({ messages }), ['cacheLookup'])
    const stableText = segmentPrefix(messages).stableText
    // Before the fix: ceil(11 / 4) === 3; the ledger counts CJK 1:1 === 6.
    expect(estimateTextTokens(stableText)).toBe(6)
    expect(cacheFacts(handle.scope)?.stableTokens).toBe(estimateTextTokens(stableText))
  })

  it('keeps ASCII parity with the ledger using the default estimate', async () => {
    const messages: GatewayRequest['messages'] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'hi' },
    ]
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      cacheLookupPlugin(),
    ])
    const handle = await scopeFor(runtime, KEY)
    await runtime.run(handle.scope, request({ messages }), ['cacheLookup'])
    expect(cacheFacts(handle.scope)?.stableTokens).toBe(estimateTextTokens(segmentPrefix(messages).stableText))
  })
})

describe('the tool-call inspector', () => {
  /** Three deltas that only parse as JSON together. */
  const deltas: StreamChunk[] = [
    { type: 'tool-call-delta', index: 0, id: 'call_1' as never, name: 'lookup', argumentsDelta: '{"q":' },
    { type: 'tool-call-delta', index: 0, id: 'call_1' as never, argumentsDelta: '"gate' },
    { type: 'tool-call-delta', index: 0, id: 'call_1' as never, argumentsDelta: 'way"}' },
  ]

  it('reassembles arguments split across three deltas in the shipped path', async () => {
    const seen: string[] = []
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      toolCallInspector({
        decide: (call) => {
          seen.push(call.arguments)
          return { action: 'allow' }
        },
      }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    expect(inspectors).toHaveLength(1)

    const chunks: StreamChunk[] = []
    for await (const chunk of runChunkWaterfall(
      (async function* () { yield* deltas })(),
      inspectors,
      handle.scope,
    )) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(3)
    expect(seen).toEqual(['{"q":"gateway"}'])
    expect(toolCallFacts(handle.scope)).toMatchObject({ completed: 1, names: ['lookup'] })
  })

  it('reports every decision through onDecision, including the observe-only allow', async () => {
    const decisions: string[] = []
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      toolCallInspector({ onDecision: decision => decisions.push(`${decision.rule}:${decision.action}`) }),
    ])
    const handle = await scopeFor(runtime, KEY)
    for await (const _chunk of runChunkWaterfall(
      (async function* () { yield* deltas })(),
      runtime.chunkInspectors().map(entry => entry.inspector),
      handle.scope,
    )) { /* drain */ }
    expect(decisions).toEqual(['tool-call-assembly:allow'])
  })

  it('fails closed and reports a degraded decision when the policy throws', async () => {
    const decisions: string[] = []
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      toolCallInspector({
        decide: () => {
          throw new Error('the policy engine is down')
        },
        onDecision: decision => decisions.push(`${decision.rule}:${decision.action}`),
      }),
    ])
    const handle = await scopeFor(runtime, KEY)
    await expect(async () => {
      for await (const _chunk of runChunkWaterfall(
        (async function* () { yield* deltas })(),
        runtime.chunkInspectors().map(entry => entry.inspector),
        handle.scope,
      )) { /* drain */ }
    }).rejects.toThrow(/policy engine is down/)
    expect(decisions).toEqual(['tool-call-policy:degraded'])
  })

  it('blocks the stream when the seam refuses a completed call', async () => {
    const runtime = await runtimeWith([
      apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] }),
      toolCallInspector({ decide: () => ({ action: 'block', reason: 'the tool is not permitted' }) }),
    ])
    const handle = await scopeFor(runtime, KEY)
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    await expect(async () => {
      for await (const _chunk of runChunkWaterfall(
        (async function* () { yield* deltas })(),
        inspectors,
        handle.scope,
      )) { /* drain */ }
    }).rejects.toThrow(/not permitted/)
  })
})

describe('the plugin inventory', () => {
  it('does not register a chunk inspector when the tool-call seam is omitted', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const runtime = await runtimeWith([...firstPartyPlugins({
      identity: [apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] })],
      registry,
      toolCalls: false,
      guardrail: false,
    })])
    expect(runtime.chunkInspectors()).toHaveLength(0)
  })

  it('registers the Tier-A guardrail by default (R2-a)', async () => {
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    const runtime = await runtimeWith([...firstPartyPlugins({
      identity: [apiKeyIdentity({ keys: [{ key: KEY, tenant: 'acme' }] })],
      registry,
    })])
    const names = runtime.chunkInspectors().map(entry => entry.inspector.name)
    expect(names).toContain('guardrail.layer-1')
  })

  it('keeps a plugin that contributes nothing to the waterfall out of it', async () => {
    const runtime = await runtimeWith([definePlugin({
      name: 'test.pass',
      phase: 'request',
      apply() { /* nothing */ },
    })])
    expect(runtime.chunkInspectors()).toHaveLength(0)
  })
})
