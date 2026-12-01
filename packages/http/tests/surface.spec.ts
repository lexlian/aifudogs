// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions, UpstreamDispatch } from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/**
 * The HTTP surface contracts:
 *
 * - a 429 publishes the provider's `Retry-After` when the delay is known and
 *   omits the header rather than inventing one when it is not;
 * - `GET /v1/models/{id}` serves the visible descriptor and agrees with the
 *   list, with the same 404 for unknown and invisible ids;
 * - a wrong method is `405` with `Allow`, answered before the body is read.
 */

const running: Array<{ dispose(): Promise<void> }> = []
/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

async function start(options: {
  registry?: ModelRegistry
  dispatch?: UpstreamDispatch
  modelFilter?: GatewayServerOptions['modelFilter']
  plugins?: (registry: ModelRegistry) => readonly GatewayPlugin[]
  maxBodyBytes?: number
} = {}): Promise<string> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = options.registry ?? entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  const plugins = options.plugins === undefined
    ? firstPartyPlugins({ identity: [testIdentity()], registry })
    : options.plugins(registry)
  for (const plugin of plugins) runtime.use(plugin)
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: options.dispatch ?? goodDispatch(),
    ...(options.modelFilter === undefined ? {} : { modelFilter: options.modelFilter }),
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the surface test server did not bind a port')
  running.push({
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  })
  return `http://127.0.0.1:${port}`
}

/** A dispatch that answers one delta and a normal finish. */
function goodDispatch(): UpstreamDispatch {
  return async function* (_request: GatewayRequest, _scope: RequestScope): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: 'stop' }
  }
}

const chatBody = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] })

describe('a 429 publishes Retry-After (api §13.3)', () => {
  it('renders the provider delay in delta-seconds, ceiled', async () => {
    const gateway = await start({
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('rate_limited', 'the upstream returned 429', { status: 429, retryAfterMs: 2_500 })
      },
    })
    const res = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('3')
    const body = await res.json() as { error: { code: string } }
    expect(body.error.code).toBe('rate_limited')
  })

  it('keeps counting an upstream 429 as a provider error', async () => {
    const gateway = await start({
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('rate_limited', 'the upstream returned 429', {
          class: 'rate-limited',
          status: 429,
          retryAfterMs: 1_000,
        })
      },
    })
    const res = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(429)
    const scrape = await (await fetch(`${gateway}/metrics`)).text()
    expect(scrape).toMatch(/gateway_provider_error_total\{[^}]*code="rate_limited"[^}]*\}\s+1/)
  })

  it('omits the header when no delay is known, rather than inventing one', async () => {
    const gateway = await start({
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('rate_limited', 'the upstream returned 429', { status: 429 })
      },
    })
    const res = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBeNull()
  })

  it('does not put Retry-After on a failure that is not a 429', async () => {
    const gateway = await start({
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('upstream_error', 'the upstream failed', { retryAfterMs: 1_000 })
      },
    })
    const res = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(502)
    expect(res.headers.get('retry-after')).toBeNull()
  })
})

describe('GET /v1/models/{address} (api §9; virtual models v3 §4.1)', () => {
  /** A catalogue with an alias, a tiered regional model, and a foreign tenant's model. */
  function catalogue(): ModelRegistry {
    return entitledRegistry([
      { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      {
        id: 'chat-alias',
        canonicalId: 'openai/gpt-4o',
        capabilities: ['chat', 'tools'],
        tiers: ['fast', 'balanced'],
        targets: [
          { provider: 'openai', model: 'gpt-4o-2026-01-01', region: 'eu-west' },
        ],
      },
      { id: 'foreign', capabilities: ['chat'], tenants: ['other-tenant'], targets: [{ provider: 'mock' }] },
    ], {
      providers: [
        { id: 'mock', protocol: 'openai' },
        { id: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.test/v1' },
      ],
    })
  }

  it('lists the held virtual model with its pinned alternates', async () => {
    const gateway = await start({ registry: catalogue() })
    const res = await fetch(`${gateway}/v1/models`)
    expect(res.status).toBe(200)
    const body = await res.json() as { data: Array<Record<string, unknown>> }
    // One entry per held VM ref: the id is the VM, `owned_by` the gateway, and
    // the alternates are the provider addresses of the VM's visible pairs. The
    // foreign model is invisible to this tenant, so it is not an alternate.
    expect(body.data).toEqual([{
      id: 'grp_all',
      object: 'model',
      owned_by: 'aifudogs',
      created: 0,
      also_available_as: ['mock/mock-chat', 'openai/chat-alias'],
    }])
  })

  it('never lists a model inside a virtual model', async () => {
    const gateway = await start({ registry: catalogue() })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as {
      data: Array<{ id: string; also_available_as?: string[] }>
    }
    const heldVirtualModels = ['grp_all']
    for (const entry of list.data) {
      // `<vm>/<model>` is not an address, so no listed id may take that shape.
      for (const virtualModel of heldVirtualModels) {
        expect(entry.id.startsWith(`${virtualModel}/`), entry.id).toBe(false)
      }
      // Every alternate is a provider pair: exactly one slash, first segment a
      // provider id, never a virtual-model id.
      for (const alternate of entry.also_available_as ?? []) {
        const segments = alternate.split('/')
        expect(segments).toHaveLength(2)
        expect(heldVirtualModels).not.toContain(segments[0])
      }
    }
  })

  it('describes a virtual model with its models, strategy and alternates', async () => {
    const gateway = await start({ registry: catalogue() })
    const res = await fetch(`${gateway}/v1/models/grp_all`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: 'grp_all',
      object: 'model',
      created: 0,
      owned_by: 'aifudogs',
      capabilities: ['chat', 'tools'],
      models: [
        { model: 'mock-chat', providers: ['mock'] },
        { model: 'chat-alias', providers: ['openai'] },
      ],
      upstream_routing: { strategy: 'disabled' },
      also_available_as: ['mock/mock-chat', 'openai/chat-alias'],
    })
  })

  it('reports the virtual model\'s declared upstream-routing strategy', async () => {
    const registry = catalogue()
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{
        id: 'v_rr',
        upstreamRouting: { strategy: 'round_robin' },
        models: [{ model: 'mock-chat' }, { model: 'chat-alias' }],
      }],
    })
    const gateway = await start({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ groups: ['v_rr'] })],
        registry: registryValue,
      }),
    })
    const body = await (await fetch(`${gateway}/v1/models/v_rr`)).json() as {
      upstream_routing?: { strategy?: string }
      models?: Array<{ model: string }>
    }
    expect(body.upstream_routing).toEqual({ strategy: 'round_robin' })
    expect(body.models?.map(entry => entry.model)).toEqual(['mock-chat', 'chat-alias'])
  })

  it('accepts the percent-encoded virtual-model address form', async () => {
    const gateway = await start({ registry: catalogue() })
    expect((await fetch(`${gateway}/v1/models/grp_all%2Fchat-alias`)).status).toBe(404)
    expect((await fetch(`${gateway}/v1/models/grp%5Fall`)).status).toBe(200)
  })

  it('returns a provider detail with the OpenAI model shape and the serving model', async () => {
    const gateway = await start({ registry: catalogue() })
    const res = await fetch(`${gateway}/v1/models/openai/chat-alias`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: 'openai/chat-alias',
      object: 'model',
      created: 0,
      owned_by: 'openai',
      capabilities: ['chat', 'tools'],
      tiers: ['fast', 'balanced'],
      region: 'eu-west',
      serving_model: 'gpt-4o-2026-01-01',
      // The other address for the same pair: the held VM that contributes it.
      also_available_as: ['grp_all'],
    })
  })

  it('reports the id itself as the serving model when there is no alias', async () => {
    const gateway = await start({ registry: catalogue() })
    const body = await (await fetch(`${gateway}/v1/models/mock/mock-chat`)).json() as Record<string, unknown>
    expect(body).toMatchObject({
      id: 'mock/mock-chat',
      object: 'model',
      serving_model: 'mock-chat',
      region: null,
      also_available_as: ['grp_all'],
    })
  })

  it('names the VM form as also_available_as on a pinned pair the key also holds', async () => {
    // A registry whose VM names only the alias, so the pair is reachable through
    // the VM and directly. One pair, two addresses: the list names the VM once
    // and the detail of the pin names the VM.
    const registry = catalogue()
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{ id: 'v_alias', models: [{ model: 'chat-alias' }] }],
    })
    const gateway = await start({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ models: ['openai/chat-alias'], groups: ['v_alias'] })],
        registry: registryValue,
      }),
    })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as {
      data: Array<{ id: string; also_available_as?: string[] }>
    }
    expect(list.data).toEqual([{
      id: 'v_alias',
      object: 'model',
      owned_by: 'aifudogs',
      created: 0,
      also_available_as: ['openai/chat-alias'],
    }])
    const detail = await (await fetch(`${gateway}/v1/models/openai/chat-alias`)).json() as Record<string, unknown>
    expect(detail.also_available_as).toEqual(['v_alias'])
  })

  it('lists a direct pair that sits in a VM the key does not hold as a provider address', async () => {
    const gateway = await start({
      registry: catalogue(),
      plugins: registry => firstPartyPlugins({
        // A direct pair only: the VM ref is what grants `<vm>`, so the
        // key may pin the pair and must not see the VM in the list.
        identity: [testIdentity({ models: ['openai/chat-alias'], groups: [] })],
        registry,
      }),
    })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as { data: Array<{ id: string }> }
    expect(list.data.map(model => model.id)).toEqual(['openai/chat-alias'])
    expect((await fetch(`${gateway}/v1/models/openai/chat-alias`)).status).toBe(200)
    // The list does not offer the VM, so the detail must not either.
    expect((await fetch(`${gateway}/v1/models/grp_all`)).status).toBe(404)
  })

  it('does not grant a single-model virtual model through its direct pair (Q46)', async () => {
    const providers = [{ id: 'mock', protocol: 'openai' as const }]
    const registry = new ModelRegistry([], { providers })
    registry.applyBundle([
      { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
    ], {
      providers,
      virtualModels: [{ id: 'v_solo', models: [{ model: 'mock-chat' }] }],
      generation: 'gen-0',
    })
    const gateway = await start({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ models: ['mock/mock-chat'], groups: [] })],
        registry: registryValue,
      }),
    })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as { data: Array<{ id: string }> }
    // A single-model VM is still a VM: holding only the pair sees the pin.
    expect(list.data.map(model => model.id)).toEqual(['mock/mock-chat'])
    expect((await fetch(`${gateway}/v1/models/mock/mock-chat`)).status).toBe(200)
    expect((await fetch(`${gateway}/v1/models/v_solo`)).status).toBe(404)
    const call = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'v_solo', messages: [{ role: 'user', content: 'hi' }] }),
    })
    // A direct pair is not a substitute for the VM ref (§4 truth table).
    expect(call.status).toBe(403)
  })

  it('lists a held virtual model once when the key names it twice', async () => {
    const gateway = await start({
      registry: catalogue(),
      plugins: registry => firstPartyPlugins({
        identity: [testIdentity({ groups: ['grp_all', 'grp_all'] })],
        registry,
      }),
    })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as { data: Array<{ id: string }> }
    // One ref, one entry: a duplicated ref is one grant.
    expect(list.data.map(model => model.id)).toEqual(['grp_all'])
  })

  it('does not list a disabled virtual model the key holds', async () => {
    const registry = catalogue()
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{ id: 'v_off', disabled: true, models: [{ model: 'mock-chat' }] }],
    })
    const gateway = await start({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ groups: ['v_off'] })],
        registry: registryValue,
      }),
    })
    // The emergency stop grants nothing, so the key resolves to no model and
    // discovery refuses rather than answering an empty list.
    const response = await fetch(`${gateway}/v1/models`)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { details: { code: 'no_covering_grant' } } })
  })

  it('drops a direct ref that is not an address or names a pair outside the ceiling', async () => {
    const gateway = await start({
      registry: catalogue(),
      plugins: registry => firstPartyPlugins({
        identity: [testIdentity({ models: ['bare-model', 'openai/gpt-4o/extra', 'openai/not-served'], groups: [] })],
        registry,
      }),
    })
    // None of the three refs is a legal, catalogue-carried pair, so the key
    // resolves to no model and discovery refuses rather than listing phantoms.
    const response = await fetch(`${gateway}/v1/models`)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { details: { code: 'no_covering_grant' } } })
  })

  it('lists a pair a virtual model declares twice only once', async () => {
    const registry = catalogue()
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{ id: 'v_dup', models: [{ model: 'mock-chat', providers: ['mock', 'mock'] }] }],
    })
    const gateway = await start({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ groups: ['v_dup'] })],
        registry: registryValue,
      }),
    })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as {
      data: Array<{ id: string; also_available_as?: string[] }>
    }
    expect(list.data).toEqual([{
      id: 'v_dup',
      object: 'model',
      owned_by: 'aifudogs',
      created: 0,
      also_available_as: ['mock/mock-chat'],
    }])
  })

  it('does not advertise a virtual model whose every pair is invisible', async () => {
    const registry = catalogue()
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{ id: 'v_foreign', models: [{ model: 'foreign' }] }],
    })
    const gateway = await start({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ groups: ['v_foreign'] })],
        registry: registryValue,
      }),
    })
    // Listing the VM would advertise an address that answers 400: every pair is
    // in another tenant.
    const list = await (await fetch(`${gateway}/v1/models`)).json() as { data: Array<{ id: string }> }
    expect(list.data).toEqual([])
  })

  it('names a model on two providers once, with both providers', async () => {
    const registry = entitledRegistry([
      {
        id: 'multi',
        capabilities: ['chat'],
        targets: [{ provider: 'mock' }, { provider: 'openai' }],
      },
    ], { providers: [{ id: 'mock', protocol: 'openai' }, { id: 'openai', protocol: 'openai' }] })
    const gateway = await start({ registry })
    const body = await (await fetch(`${gateway}/v1/models/grp_all`)).json() as {
      models?: Array<{ model: string; providers: string[] }>
    }
    // One model entry per gateway model id; the provider list carries both
    // deployments, so the VM's detail is not a list of duplicate models.
    expect(body.models).toEqual([{ model: 'multi', providers: ['mock', 'openai'] }])
  })

  it('applies the deployment model filter to a provider detail', async () => {
    const gateway = await start({
      registry: catalogue(),
      modelFilter: ({ id }) => id !== 'chat-alias',
    })
    // The pair is entitled and visible, but the deployment refuses the model:
    // the detail answers the same 404 as an entitlement miss.
    expect((await fetch(`${gateway}/v1/models/openai/chat-alias`)).status).toBe(404)
    expect((await fetch(`${gateway}/v1/models/mock/mock-chat`)).status).toBe(200)
  })

  it('answers 404 for a virtual model whose every pair the filter removes', async () => {
    const gateway = await start({
      registry: catalogue(),
      modelFilter: () => false,
    })
    expect((await fetch(`${gateway}/v1/models/grp_all`)).status).toBe(404)
  })

  it('answers an unknown address with the same 404 body as an invisible one (api §10)', async () => {    const gateway = await start({ registry: catalogue() })
    const unknown = await fetch(`${gateway}/v1/models/grp_all/nope`)
    const invisible = await fetch(`${gateway}/v1/models/mock/foreign`)
    expect(unknown.status).toBe(404)
    expect(invisible.status).toBe(404)
    expect(await unknown.json()).toMatchObject({
      error: {
        code: 'not_found',
        message: 'model "grp_all/nope" is not available to this tenant',
        details: { model: 'grp_all/nope' },
      },
    })
    // "Invisible" must be indistinguishable from "does not exist": the same
    // status and the same body the chat route produces for that address.
    const chatUnknown = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/foreign', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(chatUnknown.status).toBe(404)
    expect(await invisible.json()).toEqual(await chatUnknown.json())
  })

  it('agrees with GET /v1/models: every listed address resolves, and no other id does', async () => {
    const gateway = await start({ registry: catalogue(), modelFilter: model => model.id !== 'mock-chat' })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as {
      data: Array<{ id: string; owned_by: string; also_available_as?: string[] }>
    }
    expect(list.data.map(model => model.id)).toEqual(['grp_all'])
    expect(list.data[0]!.also_available_as).toEqual(['openai/chat-alias'])

    for (const listed of list.data) {
      const one = await fetch(`${gateway}/v1/models/${listed.id}`)
      expect(one.status).toBe(200)
      const body = await one.json() as { id: string; owned_by: string }
      expect(body.id).toBe(listed.id)
      expect(body.owned_by).toBe(listed.owned_by)
    }
    for (const alternate of list.data[0]!.also_available_as ?? []) {
      expect((await fetch(`${gateway}/v1/models/${alternate}`)).status).toBe(200)
    }

    // The filter excludes `mock-chat` from the list, so neither address form
    // serves it: the VM address is not an address at all, and the pin is not
    // entitled.
    expect((await fetch(`${gateway}/v1/models/grp_all/mock-chat`)).status).toBe(404)
    expect((await fetch(`${gateway}/v1/models/mock/mock-chat`)).status).toBe(404)
  })

  it('applies the entitlement to the list and the detail alike', async () => {
    const gateway = await start({
      registry: catalogue(),
      plugins: registry => firstPartyPlugins({
        // A key holding only the pin: the list and the detail show that pair.
        identity: [testIdentity({ models: ['openai/chat-alias'], groups: [] })],
        registry,
      }),
    })
    const list = await (await fetch(`${gateway}/v1/models`)).json() as { data: Array<{ id: string }> }
    expect(list.data.map(model => model.id)).toEqual(['openai/chat-alias'])
    expect((await fetch(`${gateway}/v1/models/openai/chat-alias`)).status).toBe(200)
    // A visible pair the key does not hold is the same 404 as an unknown one.
    expect((await fetch(`${gateway}/v1/models/mock/mock-chat`)).status).toBe(404)
    // The list does not offer the VM member, so the detail must not either.
    expect((await fetch(`${gateway}/v1/models/grp_all/mock-chat`)).status).toBe(404)
  })

  it('answers every reason a detail can miss with one 404 body', async () => {
    const gateway = await start({
      registry: catalogue(),
      plugins: registry => firstPartyPlugins({
        identity: [testIdentity({ models: ['openai/chat-alias'], groups: [] })],
        registry,
      }),
    })
    // Entitled, unknown, unentitled-but-existing, a bare model id, a bare
    // provider, an unknown VM, a held-by-another VM `<vm>/<model>`, and a deep
    // path: each echoes the caller's own text and nothing else. The status and
    // body are identical, so a caller cannot probe existence or entitlement
    for (const path of [
      'openai/chat-alias',
      'nope/nope',
      'grp_all/mock-chat',
      'mock/foreign',
      'chat-alias',
      'openai',
      'grp_all',
      'openai/chat-alias/extra',
    ]) {
      const res = await fetch(`${gateway}/v1/models/${path}`)
      if (path === 'openai/chat-alias') {
        expect(res.status).toBe(200)
        continue
      }
      expect(res.status, path).toBe(404)
      expect(await res.json()).toEqual({
        error: {
          code: 'not_found',
          message: `model "${path}" is not available to this tenant`,
          details: { model: path },
        },
      })
    }
  })

  it('refuses an unauthenticated retrieve before the registry is consulted', async () => {
    const gateway = await start({ registry: catalogue() })
    const res = await globalThis.fetch(`${gateway}/v1/models/grp_all`)
    expect(res.status).toBe(401)
  })

  it('treats a deeper path as an unknown address', async () => {
    const gateway = await start({ registry: catalogue() })
    for (const path of ['grp_all/chat-alias/extra', 'chat-alias', 'nope']) {
      const res = await fetch(`${gateway}/v1/models/${path}`)
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({
        error: {
          code: 'not_found',
          message: `model "${path}" is not available to this tenant`,
          details: { model: path },
        },
      })
    }
  })
})

describe('method filtering (api §2)', () => {
  it('answers GET /v1/chat/completions with 405 and Allow, before admission', async () => {
    const gateway = await start()
    // No credential on purpose: the method refusal precedes admission, so the
    // answer is 405 and not 401.
    const res = await globalThis.fetch(`${gateway}/v1/chat/completions`)
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
    const body = await res.json() as { error: { code: string; details: { allow: string[] } } }
    expect(body.error.code).toBe('invalid_request')
    expect(body.error.details.allow).toEqual(['POST'])
  })

  it('answers POST /v1/models with 405 and a GET Allow header', async () => {
    const gateway = await start()
    const res = await fetch(`${gateway}/v1/models`, { method: 'POST' })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  })

  it('refuses a wrong method before the body cap or the JSON parser runs', async () => {
    // A body over the cap would be `400 exceeds` and malformed JSON would be
    // `400 invalid_request`; a 405 proves neither path was entered.
    const gateway = await start({ maxBodyBytes: 8 })
    const res = await fetch(`${gateway}/v1/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ not: 'json for this route', padding: 'x'.repeat(200) }),
    })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  })

  it('refuses a wrong method on the retrieve, passthrough, and drain routes', async () => {
    const gateway = await start()
    expect((await fetch(`${gateway}/v1/models/grp_all`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`${gateway}/v1/messages`)).status).toBe(405)
    expect((await fetch(`${gateway}/drain`)).status).toBe(405)
    expect((await fetch(`${gateway}/healthz`, { method: 'POST' })).status).toBe(405)
  })

  it('keeps the correct methods working', async () => {
    const gateway = await start()
    expect((await fetch(`${gateway}/v1/models`)).status).toBe(200)
    expect((await fetch(`${gateway}/v1/models/grp_all`)).status).toBe(200)
    expect((await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })).status).toBe(200)
  })
})
