// SPDX-License-Identifier: Apache-2.0
/**
 * The Messages passthrough names the **served** model, not the address.
 *
 * The caller names a gateway address (`<provider>/<model>` or
 * `<virtual_model>`); a provider knows only its own id. The passthrough used
 * to relay the caller's bytes unchanged, so the upstream received the VM id
 * and a strict provider refused the request.
 *
 * These cases pin the rewrite, the identity that must **not** move with it, and
 * the request that has no route to name.
 */

import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, RequestUsage, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { AccessLogEntry, GatewayServerOptions } from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { auditPlugin, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { AuditChain } from '@aifudogs/gateway-audit'
import { dataPlaneFetch, testIdentity } from './helpers.ts'

/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

/** The id the target names — the provider's own spelling of the model. */
const UPSTREAM_MODEL = 'mock-chat-v2'

/** The virtual model the fixture registry declares over its one model. */
const GROUP = 'grp_chat'

interface RunningGateway {
  readonly base: string
  dispose(): Promise<void>
}

const running: RunningGateway[] = []

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.dispose()
  }
})

/**
 * A registry whose one model's target names a different upstream id.
 *
 * The sharp case: the gateway id (`mock-chat`) and the provider's id
 * (`mock-chat-v2`) differ, so a body that still carries the address — or the
 * gateway id — is a body the provider would refuse.
 * @param region - the provider's residency region, when the case needs one.
 * @returns the registry, with `grp_chat` declared over the model.
 */
function registryWithTarget(region?: string): ModelRegistry {
  const providers: ModelProvider[] = [
    { id: 'mock', protocol: 'openai', ...(region === undefined ? {} : { region }) },
  ]
  const models: ModelDescriptor[] = [
    { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock', model: UPSTREAM_MODEL }] },
  ]
  const registry = new ModelRegistry([], { providers })
  registry.applyBundle(models, {
    providers,
    virtualModels: [{ id: GROUP, models: [{ model: 'mock-chat' }] }],
    generation: 'gen-0',
  })
  return registry
}

/** A dispatch that answers with one text delta and a finish. */
function mockDispatch(): GatewayServerOptions['dispatch'] {
  return async function* dispatch(_request: GatewayRequest, _scope: RequestScope): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: 'stop' }
  }
}

/**
 * Boot a gateway on an ephemeral port.
 *
 * The route plugin is registered by default, so the `route` phase resolves the
 * address. A case that needs a deployment **without** a route producer says so.
 * @param options - the registry, the plugins, and the sinks.
 * @returns the running gateway.
 */
async function startGateway(options: {
  readonly registry?: ModelRegistry
  readonly plugins?: readonly GatewayPlugin[]
  readonly anthropic?: GatewayServerOptions['anthropic']
  readonly onUsage?: GatewayServerOptions['onUsage']
  readonly accessLog?: GatewayServerOptions['accessLog']
  readonly modelFilter?: GatewayServerOptions['modelFilter']
  readonly planHeader?: boolean
} = {}): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = options.registry ?? registryWithTarget()
  const plugins = options.plugins ?? firstPartyPlugins({
    identity: [testIdentity({ groups: [GROUP] })],
    registry,
  })
  for (const plugin of plugins) runtime.use(plugin)
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: mockDispatch(),
    ...(options.anthropic === undefined ? {} : { anthropic: options.anthropic }),
    ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
    ...(options.accessLog === undefined ? {} : { accessLog: options.accessLog }),
    ...(options.modelFilter === undefined ? {} : { modelFilter: options.modelFilter }),
    ...(options.planHeader === undefined ? {} : { planHeader: options.planHeader }),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

/** A passthrough that records the body it was handed and answers one JSON body. */
function recordingPassthrough(seen: { body?: string }): GatewayServerOptions['anthropic'] {
  return async (body) => {
    seen.body = body
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: (async function* () { yield Buffer.from('{"type":"message","usage":{"input_tokens":3,"output_tokens":2}}') })(),
    }
  }
}

/**
 * A passthrough that answers with a terminal Anthropic SSE stream.
 *
 * A non-streamed body never carries `message_stop`, so the usage fold never
 * completes and no ledger row is written; the row only exists for a stream
 * that ended.
 * @param seen - the recorder for the body the passthrough was handed.
 * @returns the passthrough.
 */
function ssePassthrough(seen: { body?: string }): GatewayServerOptions['anthropic'] {
  const wire = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('')
  return async (body) => {
    seen.body = body
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: (async function* () { yield Buffer.from(wire) })(),
    }
  }
}

/** A Messages body naming an address. */
function messagesBody(model: string): string {
  return JSON.stringify({
    model,
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
  })
}

describe('the Messages passthrough and the served model', () => {
  it('sends the served target\'s upstream model id for a virtual-model address', async () => {
    const seen: { body?: string } = {}
    const gateway = await startGateway({ anthropic: recordingPassthrough(seen) })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(200)
    // The upstream is asked for the model its own target names, not for the
    // gateway's address.
    expect(JSON.parse(seen.body!).model).toBe(UPSTREAM_MODEL)
    // The address must not survive anywhere in the body.
    expect(seen.body).not.toContain(GROUP)
  })

  it('sends the served target\'s upstream model id for a provider address', async () => {
    const seen: { body?: string } = {}
    const gateway = await startGateway({ anthropic: recordingPassthrough(seen) })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('mock/mock-chat'),
    })
    expect(res.status).toBe(200)
    expect(JSON.parse(seen.body!).model).toBe(UPSTREAM_MODEL)
  })

  it('changes the model value and nothing else in the body', async () => {
    const seen: { body?: string } = {}
    const gateway = await startGateway({ anthropic: recordingPassthrough(seen) })

    // A body with the caller's own spacing and a nested `model` key: only the
    // root object's `model` member is the provider's model.
    const body = '{ "model" : "grp_chat", "max_tokens":1024, "metadata":{"model":"caller-owned"}, "messages":[{"role":"user","content":"hi"}] }'
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(res.status).toBe(200)
    // Byte for byte, except the model value itself.
    expect(seen.body).toBe(body.replace('"grp_chat"', JSON.stringify(UPSTREAM_MODEL)))
    // The nested member is the caller's own data and is untouched.
    expect(JSON.parse(seen.body!).metadata.model).toBe('caller-owned')
  })

  it('records the requested address on the ledger row and the access log', async () => {
    const records: RequestUsage[] = []
    const entries: AccessLogEntry[] = []
    const gateway = await startGateway({
      anthropic: ssePassthrough({}),
      onUsage: (record) => { records.push(record) },
      accessLog: (entry) => { entries.push(entry) },
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(200)
    await res.text()

    // The identity of the request does not move with the body: the row and
    // the log name what the caller asked for, not the model the provider was
    // asked for.
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      model: GROUP,
      requestedModel: GROUP,
      provider: 'mock',
    })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      route: 'messages',
      model: GROUP,
      status: 200,
    })
  })

  it('names the requested address and the served model apart in the audit record', async () => {
    const chain = new AuditChain()
    const registry = registryWithTarget()
    const gateway = await startGateway({
      registry,
      plugins: [
        ...firstPartyPlugins({ identity: [testIdentity({ groups: [GROUP] })], registry }),
        auditPlugin({ chain }),
      ],
      anthropic: recordingPassthrough({}),
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(200)
    await res.text()

    const event = chain.records()[0]!.event
    // The audit trail names both: the address the caller sent, and the model
    // the provider was asked for.
    expect(event.target).toBe(GROUP)
    expect(event.metadata?.model).toBe(GROUP)
    expect(event.metadata?.servedModel).toBe(UPSTREAM_MODEL)
  })

  it('resolves the address itself when no route phase ran', async () => {
    // A deployment without a route producer has no phase to have decided: the
    // route resolves the address the way the chat route's route plugin does,
    // rather than guessing the model id.
    const seen: { body?: string } = {}
    const captured: GatewayRequest[] = []
    const registry = registryWithTarget()
    const gateway = await startGateway({
      registry,
      plugins: [
        ...firstPartyPlugins({ identity: [testIdentity({ groups: [GROUP] })], registry })
          .filter(plugin => plugin.name !== 'route.registry'),
        definePlugin({
          name: 'test.capture',
          phases: ['request'],
          apply(_ctx, hooks) {
            hooks.on('request', (_scope, request) => { captured.push(request) })
          },
        }),
      ],
      anthropic: recordingPassthrough(seen),
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(200)
    expect(JSON.parse(seen.body!).model).toBe(UPSTREAM_MODEL)
    // The route phase really did not run, so the registry's own resolution is
    // what named the model.
    expect(captured[0]!.metadata.get('route.requested')).toBeUndefined()
  })

  it('refuses a request with no route instead of relaying it with a wrong model id', async () => {
    let called = false
    // The caller's region excludes the only target, so the address resolves to
    // no pair: the request has no route to name.
    const registry = registryWithTarget('us')
    const gateway = await startGateway({
      registry,
      plugins: firstPartyPlugins({
        identity: [testIdentity({ groups: [GROUP], dataRegion: 'eu' })],
        registry,
      }),
      anthropic: async () => {
        called = true
        return { status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () { yield Buffer.from('{}') })() }
      },
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      type: 'error',
      error: { message: expect.stringContaining('no target in this deployment') },
    })
    // Nothing was dialled: a request with no route is refused, never relayed
    // with a model id the gateway guessed.
    expect(called).toBe(false)
  })

  it('relays the upstream response unchanged', async () => {
    const wire = '{"type":"message","content":[{"type":"text","text":"hello"}]}'
    const gateway = await startGateway({
      anthropic: async () => ({
        status: 201,
        headers: { 'content-type': 'application/json', 'x-upstream-id': 'req_1' },
        body: (async function* () { yield Buffer.from(wire) })(),
      }),
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(201)
    expect(res.headers.get('x-upstream-id')).toBe('req_1')
    expect(await res.text()).toBe(wire)
  })

  /**
   * A route producer that publishes a pair without a `gatewayModel`.
   *
   * The registry's own route always names it; a third-party producer may not,
   * which is why the passthrough derives the model id from the address.
   * @param route - the pair the producer publishes.
   * @returns the plugin.
   */
  function routeWithoutGatewayModel(route: { model: string; provider: string }): GatewayPlugin {
    return definePlugin({
      name: 'test.route',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', (_scope, request) => {
          request.route = route
        })
      },
    })
  }

  it('derives the gateway model id from a provider address when the route omits it', async () => {
    const seen: Array<{ id: string; provider: string }> = []
    const registry = registryWithTarget()
    const gateway = await startGateway({
      registry,
      plugins: [
        ...firstPartyPlugins({ identity: [testIdentity({ groups: [GROUP] })], registry })
          .filter(plugin => plugin.name !== 'route.registry'),
        routeWithoutGatewayModel({ model: UPSTREAM_MODEL, provider: 'mock' }),
      ],
      modelFilter: (model) => {
        seen.push(model)
        return true
      },
      anthropic: recordingPassthrough({}),
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('mock/mock-chat'),
    })
    expect(res.status).toBe(200)
    // The filter sees the gateway model, not the provider's upstream id.
    expect(seen).toEqual([{ id: 'mock-chat', provider: 'mock' }])
  })

  it('derives the virtual-model id from a VM address when the route omits it', async () => {
    const seen: Array<{ id: string; provider: string }> = []
    const registry = registryWithTarget()
    const gateway = await startGateway({
      registry,
      plugins: [
        ...firstPartyPlugins({ identity: [testIdentity({ groups: [GROUP] })], registry })
          .filter(plugin => plugin.name !== 'route.registry'),
        routeWithoutGatewayModel({ model: UPSTREAM_MODEL, provider: 'mock' }),
      ],
      modelFilter: (model) => {
        seen.push(model)
        return true
      },
      anthropic: recordingPassthrough({}),
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody(GROUP),
    })
    expect(res.status).toBe(200)
    // A VM address is the resource the filter and the policy see.
    expect(seen).toEqual([{ id: GROUP, provider: 'mock' }])
  })

  it('falls back to the address itself when the route names no model the registry knows', async () => {
    const seen: Array<{ id: string; provider: string }> = []
    const registry = registryWithTarget()
    const gateway = await startGateway({
      registry,
      plugins: [
        // No policy and no registry route: the producer below is the only
        // route decision, and the address is deliberately not one the registry
        // classifies.
        ...firstPartyPlugins({ identity: [testIdentity({ groups: [GROUP] })], registry })
          .filter(plugin => plugin.name !== 'route.registry' && plugin.name !== 'policy.bundle'),
        routeWithoutGatewayModel({ model: UPSTREAM_MODEL, provider: 'mock' }),
      ],
      modelFilter: (model) => {
        seen.push(model)
        return true
      },
      anthropic: recordingPassthrough({}),
    })

    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('not-an-address'),
    })
    expect(res.status).toBe(200)
    // A non-address is echoed, never guessed: the filter's id is the caller's
    // own text.
    expect(seen).toEqual([{ id: 'not-an-address', provider: 'mock' }])
  })
})

describe('one L0 plan across both wire shapes', () => {
  it('renders byte-identical X-Gateway-Cache-Plan on chat and Messages', async () => {
    const seen: { plan?: unknown } = {}
    const gateway = await startGateway({
      anthropic: async (_body, _headers, context) => {
        seen.plan = context?.cachePlan
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: (async function* () { yield Buffer.from('{"type":"message","usage":{"input_tokens":3,"output_tokens":2}}') })(),
        }
      },
    })
    const messages = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('mock/mock-chat'),
    })
    const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(messages.status).toBe(200)
    expect(chat.status).toBe(200)
    // The passthrough received the plan cacheLookup computed, not a second one
    // built from the Anthropic body.
    expect(seen.plan).toBeDefined()
    expect(messages.headers.get('x-gateway-cache-plan')).toBe(chat.headers.get('x-gateway-cache-plan'))
  })

  it('suppresses the plan on both shapes from the one flag', async () => {
    const gateway = await startGateway({ planHeader: false, anthropic: recordingPassthrough({}) })
    const messages = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('mock/mock-chat'),
    })
    const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(messages.status).toBe(200)
    expect(chat.status).toBe(200)
    // Messages used to set the header unconditionally, so an operator who turned
    // it off kept leaking it on the Anthropic surface.
    expect(messages.headers.get('x-gateway-cache-plan')).toBeNull()
    expect(chat.headers.get('x-gateway-cache-plan')).toBeNull()
  })
})
