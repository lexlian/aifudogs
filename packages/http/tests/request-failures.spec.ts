// SPDX-License-Identifier: Apache-2.0
/**
 * The request path's failure edges (coverage of `server.ts`).
 *
 * Every other suite proves a happy path or one specific defect. This one walks
 * the miss paths an operator actually meets — a body the codec cannot shape, a
 * route that is not there, an upstream that faults after the head is out, a
 * usage observer that must stay bounded, the admin cache surface, and the
 * telemetry each outcome contributes — and asserts what the client observes.
 *
 * The harness is the one `server.spec.ts` uses: a real listener on an ephemeral
 * port, the real phase runtime, and `fetch` as the client.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { ChunkInspector, FailurePolicy, GatewayPlugin } from '@aifudogs/gateway-plugin'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, RequestUsage, StreamChunk } from '@aifudogs/gateway-core'
import {
  AlertEvaluator,
  buildGenAiSpan,
  createMemorySpanExporter,
  DEFAULT_ALERT_RULES,
  defineGatewayServer,
  GatewayMetrics,
  gaugeOf,
  JsonlSpanExporter,
  MetricRegistry,
  renderFiredAlerts,
  sampleValue,
  spanOfRequest,
} from '@aifudogs/gateway-http'
import type {
  AlertRule,
  AlertView,
  GatewayServerControl,
  GatewayServerOptions,
  GenAiSpan,
  UpstreamDispatch,
} from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { guardrailPlugin } from '@aifudogs/gateway-guardrail'
import { MemoryCacheStore, SingleFlight } from '@aifudogs/gateway-cache'
import { decodeSseEvents, messagesCodec } from '../src/anthropic-governance.ts'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

interface RunningGateway {
  readonly base: string
  readonly usage: RequestUsage[]
  readonly spans: GenAiSpan[]
  /** The drain control the composition root received, once the server built it. */
  readonly control: () => GatewayServerControl | undefined
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

/** A dispatch that answers one delta and a normal finish. */
function goodDispatch(calls?: { count: number }): UpstreamDispatch {
  return async function* (): AsyncIterable<StreamChunk> {
    if (calls !== undefined) calls.count++
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: 'stop' }
  }
}

async function startGateway(options: {
  readonly overrides?: Partial<GatewayServerOptions>
  readonly plugins?: (registry: ModelRegistry) => readonly GatewayPlugin[]
  readonly dispatch?: UpstreamDispatch
  readonly registry?: ModelRegistry
} = {}): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = options.registry
    ?? entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  const set = options.plugins === undefined
    ? firstPartyPlugins({ identity: [testIdentity()], registry })
    : options.plugins(registry)
  for (const plugin of set) runtime.use(plugin)
  await runtime.ready()

  const usage: RequestUsage[] = []
  const spans: GenAiSpan[] = []
  let control: GatewayServerControl | undefined
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: options.dispatch ?? goodDispatch(),
    heartbeatMs: 5,
    onUsage: (record) => { usage.push(record) },
    spanSink: (span) => { spans.push(span) },
    onControl: (value) => { control = value },
    ...options.overrides,
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the request-failure test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    usage,
    spans,
    control: () => control,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

/** A promise with an exposed resolver. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => { resolve = settle })
  return { promise, resolve }
}

const chatBody = JSON.stringify({
  model: 'mock/mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
})

/** POST a JSON body to the chat route. */
function postChat(base: string, body: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
}

describe('the chat route request shapes', () => {
  it('refuses a JSON body that is not an object before any dispatch', async () => {
    const calls = { count: 0 }
    const gateway = await startGateway({ dispatch: goodDispatch(calls) })
    const res = await postChat(gateway.base, '[1,2,3]')
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'invalid_request', message: 'the request body must be a JSON object' },
    })
    expect(calls.count).toBe(0)
  })

  it('accepts array content only for a model that declares vision', async () => {
    const registry = entitledRegistry([
      { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      { id: 'mock-vision', capabilities: ['chat', 'vision'], targets: [{ provider: 'mock' }] },
    ])
    const gateway = await startGateway({ registry })
    const arrayContent = (model: string): string => JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'https://x.test/a.png' } }],
      }],
    })

    // The registry owns the capability rule: the codec refuses the array form
    // for a model that cannot see images, and accepts it for one that can.
    const refused = await postChat(gateway.base, arrayContent('mock/mock-chat'))
    expect(refused.status).toBe(400)
    expect((await refused.json() as { error: { code: string } }).error.code).toBe('invalid_request')

    // The route resolves the address to the model id before reading the
    // capability, so a vision model's address is served.
    const accepted = await postChat(gateway.base, arrayContent('mock/mock-vision'))
    expect(accepted.status).toBe(200)
  })

  it('treats a virtual-model address whose VM lookup is skewed as not vision', async () => {
    const registry = entitledRegistry([
      { id: 'mock-vision', capabilities: ['chat', 'vision'], targets: [{ provider: 'mock' }] },
    ])
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{ id: 'grp_vision', models: [{ model: 'mock-vision' }] }],
    })
    // Bundle skew: the address classifies as a VM, but the lookup returns
    // nothing. The capability rule must fail closed — array content is refused
    // rather than admitted on a model the route could not read.
    const lookup = registry.virtualModel.bind(registry)
    vi.spyOn(registry, 'virtualModel').mockImplementation((id: string) => id === 'grp_vision' ? undefined : lookup(id))
    const gateway = await startGateway({
      registry,
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ groups: ['grp_vision'] })],
        registry: registryValue,
      }),
    })
    const refused = await postChat(gateway.base, JSON.stringify({
      model: 'grp_vision',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'https://x.test/a.png' } }],
      }],
    }))
    expect(refused.status).toBe(400)
    expect((await refused.json() as { error: { code: string } }).error.code).toBe('invalid_request')
    vi.restoreAllMocks()
  })

  it('answers a path no route owns with a 404, and never treats a deeper path as the chat route', async () => {
    const gateway = await startGateway()
    expect((await globalThis.fetch(`${gateway.base}/v1/unknown`)).status).toBe(404)
    // The model list is the only prefix route; the chat route is exact.
    const deeper = await postChat(gateway.base, chatBody).then(() => globalThis.fetch(`${gateway.base}/v1/chat/completions/extra`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    }))
    expect(deeper.status).toBe(404)
  })
})

describe('the chat route failure telemetry', () => {
  it('counts one failed conversation and one provider error when the dispatch throws', async () => {
    const metrics = new GatewayMetrics()
    const gateway = await startGateway({
      overrides: { metrics },
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('upstream_error', 'the provider refused the connection')
      },
    })
    const res = await postChat(gateway.base, chatBody)
    expect(res.status).toBe(502)
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'upstream_error' } })

    const text = metrics.render()
    expect(text).toContain('gateway_conversations_total{outcome="error",route="chat.completions"} 1')
    expect(text).toContain('gateway_provider_error_total{code="upstream_error",provider="mock"} 1')
    // The failure is one incident, not one per counter that noticed it.
    expect(text).not.toContain('gateway_provider_error_total{code="upstream_error",provider="mock"} 2')
  })

  it('ledgers a guardrail block as the 403 it answered, crediting no model', async () => {
    const calls = { count: 0 }
    const gateway = await startGateway({
      dispatch: goodDispatch(calls),
      plugins: _registry => [testIdentity(), guardrailPlugin({ mode: 'block' })] as GatewayPlugin[],
    })
    const res = await postChat(gateway.base, JSON.stringify({
      model: 'mock/mock-chat',
      messages: [{ role: 'user', content: 'mail alice@example.com' }],
    }))
    expect(res.status).toBe(403)
    const body = await res.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('forbidden')
    expect(body.error.details).toMatchObject({ guardrail: true })
    // The block landed in the opening phases: the provider was never called.
    expect(calls.count).toBe(0)
    // The ledger row states what the client was told. It used to say `200`
    // with the requested model credited because the row is settled before
    // `sendError` writes the refusal.
    const [record] = gateway.usage
    expect(record).toBeDefined()
    expect(record!.status).toBe(403)
    expect(record!.servedModel).toBe('')
    expect(record!.requestedModel).toBe('mock/mock-chat')
    expect(record!.attempts).toEqual([])
    expect(record!.outcome).toBe('guardrail')
    expect(record!.guardrail?.ruleIds).toContain('pii.email')
  })

  it('does not attribute a budget refusal to the provider', async () => {
    const metrics = new GatewayMetrics()
    const gateway = await startGateway({
      overrides: { metrics },
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('budget_exceeded', 'the team has no headroom', { status: 402 })
      },
    })
    const res = await postChat(gateway.base, chatBody)
    expect(res.status).toBe(402)
    const text = metrics.render()
    expect(text).toContain('gateway_conversations_total{outcome="error",route="chat.completions"} 1')
    // A budget rejection is the gateway's decision, not an upstream fault.
    expect(text).not.toContain('gateway_provider_error_total')
  })

  it('emits one error span for a settled failure and none for a refused admission', async () => {
    const gateway = await startGateway({
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        throw new GatewayError('upstream_error', 'the provider refused the connection')
      },
    })
    const unauthenticated = await globalThis.fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(unauthenticated.status).toBe(401)
    // A refused admission mints no request scope, so it contributes no span.
    expect(gateway.spans).toHaveLength(0)

    const failed = await postChat(gateway.base, chatBody)
    expect(failed.status).toBe(502)
    expect(gateway.spans).toHaveLength(1)
    const span = gateway.spans[0]!
    expect(span.attributes['gateway.outcome']).toBe('error')
    // The span names the address the caller sent; the served model is a
    // different attribute when the target renames it.
    expect(span.attributes['gen_ai.request.model']).toBe('mock/mock-chat')
    // No provider answered, so the span must not claim token usage.
    expect(span.attributes['gen_ai.usage.input_tokens']).toBeUndefined()
    expect(span.attributes['gen_ai.usage.output_tokens']).toBeUndefined()
  })

  it('answers 500 plugin_failure when the model list authorization throws', async () => {
    const gateway = await startGateway({
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        definePlugin({
          name: 'broken.authorize',
          phase: 'authorize',
          onError: 'fail-closed',
          apply(_ctx, hooks) {
            hooks.on('authorize', () => { throw new Error('the policy store is unreachable') })
          },
        }),
      ],
    })
    const res = await fetch(`${gateway.base}/v1/models`)
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'plugin_failure', details: { plugin: 'broken.authorize' } },
    })
  })
})

describe('the model retrieve route id parsing', () => {
  it('treats a malformed percent-encoding and an empty id as an unknown model', async () => {
    const gateway = await startGateway()
    const malformed = await fetch(`${gateway.base}/v1/models/%`)
    expect(malformed.status).toBe(404)
    expect(await malformed.json()).toMatchObject({
      error: { code: 'not_found', message: 'model "" is not available to this tenant' },
    })
    const empty = await fetch(`${gateway.base}/v1/models/`)
    expect(empty.status).toBe(404)
  })
})

describe('the Anthropic Messages route failures', () => {
  /** A passthrough that returns one non-streamed JSON body. */
  function jsonPassthrough(body: string): GatewayServerOptions['anthropic'] {
    return async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: (async function* () { yield Buffer.from(body) })(),
    })
  }

  const messagesBody = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] })

  it('refuses a Messages body that carries no messages array as a client error', async () => {
    let called = false
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => {
          called = true
          return { status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () { yield Buffer.from('{}') })() }
        },
      },
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat' }),
    })
    // The body names a model but has no conversation: that is the caller's
    // error (400), not a gateway failure (500).
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } })
    expect(called).toBe(false)
  })

  it('relays a non-JSON upstream body byte for byte and records no usage', async () => {
    const wire = 'this is not json at all'
    const gateway = await startGateway({ overrides: { anthropic: jsonPassthrough(wire) } })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(wire)
    expect(gateway.usage).toHaveLength(0)
  })

  it('refuses a blocked non-streamed response before the head goes out', async () => {
    const secret = 'card 4111 1111 1111 1111'
    const gateway = await startGateway({
      overrides: {
        anthropic: jsonPassthrough(JSON.stringify({ type: 'message', content: [{ type: 'text', text: secret }] })),
      },
      plugins: _registry => [testIdentity(), guardrailPlugin({ mode: 'block' })].filter(Boolean) as GatewayPlugin[],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(res.status).toBe(403)
    const body = await res.json() as { type: string; error: { type: string; message: string } }
    expect(body.type).toBe('error')
    expect(body.error.type).toBe('permission_error')
    // The refusal is a proper error body, never a truncated provider payload.
    expect(JSON.stringify(body)).not.toContain('4111 1111 1111 1111')
  })

  it('rewrites the revised text of a non-streamed response body', async () => {
    const gateway = await startGateway({
      overrides: {
        anthropic: jsonPassthrough(JSON.stringify({
          type: 'message',
          content: [
            { type: 'text', text: 'card 4111 1111 1111 1111' },
            { type: 'thinking', thinking: 'internal reasoning' },
          ],
          usage: { input_tokens: 4, output_tokens: 2 },
        })),
      },
      plugins: _registry => [testIdentity(), guardrailPlugin({ mode: 'revise' })].filter(Boolean) as GatewayPlugin[],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('4111 1111 1111 1111')
    const body = JSON.parse(text) as { content: Array<{ type: string; text?: string; thinking?: string }> }
    expect(body.content[0]?.text).toContain('[REDACTED:')
    // A block that carries no model text is relayed as the provider wrote it.
    expect(body.content[1]).toEqual({ type: 'thinking', thinking: 'internal reasoning' })
  })

  it('ends a relayed SSE response once when the upstream body faults after the head', async () => {
    const first = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n'
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: (async function* () {
            yield Buffer.from(first)
            throw new Error('the provider socket reset')
          })(),
        }),
      },
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    // The head is already out: the honest ending is to stop, not to write a
    // second response head or a JSON envelope into an SSE body.
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(await res.text()).toBe(first)
  })

  it('relays a content_block_delta whose payload is not JSON', async () => {
    const wire = [
      'event: content_block_delta\ndata: {not json\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: (async function* () { yield Buffer.from(wire) })(),
        }),
      },
      plugins: _registry => [testIdentity(), guardrailPlugin({ mode: 'revise' })].filter(Boolean) as GatewayPlugin[],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(await res.text()).toBe(wire)
    expect(gateway.usage).toHaveLength(0)
  })

  it('keeps usage accounting across an event that carries no data line', async () => {
    const wire = [
      'event: ping\n\n',
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: (async function* () { yield Buffer.from(wire) })(),
        }),
      },
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(await res.text()).toBe(wire)
    expect(gateway.usage).toHaveLength(1)
    expect(gateway.usage[0]?.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 })
  })

  it('reads the Anthropic cache-creation TTLs and thinking tokens into the usage row', async () => {
    const wire = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":0,"cache_creation_input_tokens":18,"cache_creation":{"ephemeral_5m_input_tokens":7,"ephemeral_1h_input_tokens":11},"output_tokens_details":{"thinking_tokens":4}}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: (async function* () { yield Buffer.from(wire) })(),
        }),
      },
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(res.status).toBe(200)
    expect(gateway.usage[0]?.usage).toMatchObject({
      outputTokens: 5,
      cacheWriteTokens: 18,
      reasoningTokens: 4,
      cacheWriteTtls: [{ ttl: '5m', tokens: 7 }, { ttl: '1h', tokens: 11 }],
    })
  })

  it('bounds the governance side channel without dropping the relayed stream', async () => {
    // Two shapes that exceed the shared scanner's bounds: one line over
    // 1 MiB, one frame over 4 MiB made of in-bound lines. In both cases the
    // bytes still reach the client, and no usage is invented from a stream
    // whose governance stopped reading.
    const tail = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    const oversizedLine = 'x'.repeat(1_500_000)
    const oversizedFrame = `${'data: '}${'y'.repeat(800_000)}\n`.repeat(6)
    const payloads: readonly (readonly string[])[] = [
      [oversizedLine, `\n\n${tail}`],
      [`${oversizedFrame}\n${tail}`],
    ]
    for (const chunks of payloads) {
      const gateway = await startGateway({
        overrides: {
          anthropic: async () => ({
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            body: (async function* () {
              for (const chunk of chunks) yield Buffer.from(chunk)
            })(),
          }),
        },
      })
      const res = await fetch(`${gateway.base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: messagesBody,
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('event: message_stop')
      expect(text.length).toBeGreaterThan(1_000_000)
      expect(gateway.usage).toHaveLength(0)
    }
  })

  it('refuses a Messages request for a model the key entitlement does not cover', async () => {
    let called = false
    const registry = entitledRegistry([
      { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      { id: 'mock-vision', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
    ])
    // The key holds a VM ref that names only the other model, so its `M` is
    // `mock/mock-vision`. Asking for `grp_vision/mock-chat` is not an address
    // at all: a model inside a VM is backend selection, not a second
    // namespace, so it is the one 404 body regardless of entitlement.
    registry.applyBundle(registry.all, {
      providers: registry.allProviders,
      virtualModels: [{ id: 'grp_vision', models: [{ model: 'mock-vision' }] }],
    })
    const gateway = await startGateway({
      registry,
      overrides: {
        anthropic: async () => {
          called = true
          return { status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () { yield Buffer.from('{}') })() }
        },
      },
      plugins: registryValue => firstPartyPlugins({
        identity: [testIdentity({ models: [], groups: ['grp_vision'] })],
        registry: registryValue,
      }),
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grp_vision/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({ type: 'error', error: { type: 'not_found_error' } })
    expect(called).toBe(false)
  })
})

describe('the Messages codec write-back', () => {
  it('forwards the revised Messages body the guardrail approved', async () => {
    // The route re-serialises the codec's body after
    // `writeBack()`, so the provider receives the revision rather than a
    // second parse of the client's original bytes.
    let forwarded = ''
    const gateway = await startGateway({
      overrides: {
        anthropic: async (body) => {
          forwarded = body
          return { status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () { yield Buffer.from('{}') })() }
        },
      },
      plugins: _registry => [testIdentity(), guardrailPlugin({ mode: 'revise' })].filter(Boolean) as GatewayPlugin[],
    })
    const card = 'card 4111 1111 1111 1111'
    const body = JSON.stringify({
      model: 'mock/mock-chat',
      system: `be brief. ${card}`,
      messages: [
        { role: 'user', content: `first ${card}` },
        { role: 'assistant', content: [{ type: 'text', text: `second ${card}` }] },
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(res.status).toBe(200)
    const sent = JSON.parse(forwarded) as {
      system: string
      messages: Array<{ content: string | Array<{ text: string }> }>
    }
    // The provider must receive what the guardrail approved, in the client's
    // own wire shape: a string stays a string, an array stays an array.
    expect(sent.system).toContain('[REDACTED:')
    expect(sent.messages[0]?.content).toContain('[REDACTED:')
    const blocks = sent.messages[1]?.content as Array<{ text: string }>
    expect(blocks[0]?.text).toContain('[REDACTED:')
  })

  it('carries tool_use and tool_result blocks into the canonical request', async () => {
    let seen: GatewayRequest | undefined
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () { yield Buffer.from('{}') })() }),
      },
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        definePlugin({
          name: 'capture.request',
          phase: 'request',
          onError: 'fail-open',
          apply(_ctx, hooks) {
            hooks.on('request', (_scope, request) => { seen = request })
          },
        }),
      ],
    })
    const body = JSON.stringify({
      model: 'mock/mock-chat',
      messages: [
        { role: 'user', content: 'look it up' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'the result' }] },
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(res.status).toBe(200)
    expect(seen?.messages[1]?.toolCalls).toEqual([{ id: 'toolu_1', name: 'lookup', arguments: '{"q":"x"}' }])
    expect(seen?.messages[2]).toMatchObject({ role: 'user', content: 'the result' })
  })

  it('reports a write-back exactly when a canonical value differs from the wire body', () => {
    const raw = JSON.stringify({
      model: 'mock/mock-chat',
      system: [{ type: 'text', text: 'sys' }, { type: 'image', source: {} }],
      messages: [
        { role: 'user', content: 'plain' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'block' },
            { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' },
          ],
        },
      ],
    })
    const codec = messagesCodec(raw, 'req-1', 'mock/mock-chat', undefined)
    // An untouched conversation has nothing to write back.
    expect(codec.writeBack()).toBe(false)

    const messages = codec.request.messages
    messages[0]!.content = 'sys revised'
    messages[1]!.content = 'plain revised'
    messages[2]!.content = 'block revised'
    messages[3]!.content = 'result revised'
    const call = messages[3]!.toolCalls?.[0]
    expect(call).toBeDefined()
    call!.arguments = '{"redacted":true}'
    // Every applier — a system block, a string message, a text block, a tool
    // result and a tool input — reports its change.
    expect(codec.writeBack()).toBe(true)
  })

  it('does not write back a tool argument that is not valid JSON', () => {
    const raw = JSON.stringify({
      model: 'mock/mock-chat',
      system: 'be brief',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
      ],
    })
    const codec = messagesCodec(raw, 'req-1', 'mock/mock-chat', undefined)
    const call = codec.request.messages[1]?.toolCalls?.[0]
    expect(call).toBeDefined()
    call!.arguments = 'not json'
    // A revision the codec cannot parse is dropped, not forwarded.
    expect(codec.writeBack()).toBe(false)
  })
})

describe('the admin cache surface', () => {
  /** A lint/economics stub that records what it received. */
  function cacheApi(): {
    readonly calls: { lint: string[]; economics: Array<{ model: string; prefixTokens: number; calls: number }> }
    readonly api: NonNullable<NonNullable<GatewayServerOptions['cache']>['api']>
  } {
    const calls = { lint: [] as string[], economics: [] as Array<{ model: string; prefixTokens: number; calls: number }> }
    return {
      calls,
      api: {
        lint(text) {
          calls.lint.push(text)
          return { findings: [{ rule: 'breakpoint-unstable', text }] }
        },
        economics(query) {
          calls.economics.push(query)
          if (query.model === 'unpriced') throw new Error('the model has no rate card')
          // A pricing backend may reject with a non-Error; the route must still
          // answer with a reason rather than crash the handler.
          if (query.model === 'unpriced-string') throw 'no rate card for that model'
          return { monthlyMicros: query.prefixTokens * query.calls }
        },
      },
    }
  }

  const lint = (base: string, body: string, headers: Record<string, string> = {}): Promise<Response> =>
    globalThis.fetch(`${base}/admin/api/cache/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    })

  it('answers 501 when no cache API is injected', async () => {
    const gateway = await startGateway()
    const lintRes = await lint(gateway.base, JSON.stringify({ text: 'x' }))
    expect(lintRes.status).toBe(501)
    const economics = await globalThis.fetch(`${gateway.base}/admin/api/cache/economics?model=mock-chat`)
    expect(economics.status).toBe(501)
    await expect(economics.json()).resolves.toMatchObject({ error: { code: 'unavailable' } })
  })

  it('refuses the cache surface without the console key', async () => {
    const cache = cacheApi()
    const gateway = await startGateway({ overrides: { cache: { api: cache.api }, console: { key: 'admin-secret' } } })
    expect((await lint(gateway.base, JSON.stringify({ text: 'x' }))).status).toBe(401)
    expect((await globalThis.fetch(`${gateway.base}/admin/api/cache/economics?model=mock-chat`)).status).toBe(401)
    expect((await globalThis.fetch(`${gateway.base}/admin/api/events`)).status).toBe(401)
    expect(cache.calls.lint).toHaveLength(0)
    expect(cache.calls.economics).toHaveLength(0)
  })

  it('refuses a lint body that is not JSON or carries no text', async () => {
    const cache = cacheApi()
    const gateway = await startGateway({ overrides: { cache: { api: cache.api } } })
    const malformed = await lint(gateway.base, '{')
    expect(malformed.status).toBe(400)
    await expect(malformed.json()).resolves.toMatchObject({
      error: { code: 'invalid_request', message: 'the body must be {"text": "..."}' },
    })

    const empty = await lint(gateway.base, JSON.stringify({ text: '' }))
    expect(empty.status).toBe(400)
    await expect(empty.json()).resolves.toMatchObject({
      error: { code: 'invalid_request', message: 'the body carries no text to lint' },
    })

    // A `text` field that is not a string is not text to lint either.
    const wrongType = await lint(gateway.base, JSON.stringify({ text: 42 }))
    expect(wrongType.status).toBe(400)
    await expect(wrongType.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } })
    expect(cache.calls.lint).toHaveLength(0)
  })

  it('lints the text through the injected API', async () => {
    const cache = cacheApi()
    const gateway = await startGateway({ overrides: { cache: { api: cache.api } } })
    const res = await lint(gateway.base, JSON.stringify({ text: 'the stable prefix' }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ findings: [{ rule: 'breakpoint-unstable', text: 'the stable prefix' }] })
    expect(cache.calls.lint).toEqual(['the stable prefix'])
  })

  it('refuses an economics query that is incomplete or negative', async () => {
    const cache = cacheApi()
    const gateway = await startGateway({ overrides: { cache: { api: cache.api } } })
    // No query string at all: every parameter falls back to its default and
    // the missing model is the refusal.
    const bare = await globalThis.fetch(`${gateway.base}/admin/api/cache/economics`)
    expect(bare.status).toBe(400)
    const invalid = [
      'prefixTokens=10',
      'model=mock-chat&prefixTokens=-1',
      'model=mock-chat&calls=0',
      'model=mock-chat&prefixTokens=1.5',
    ]
    for (const query of invalid) {
      const res = await globalThis.fetch(`${gateway.base}/admin/api/cache/economics?${query}`)
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } })
    }
    expect(cache.calls.economics).toHaveLength(0)
  })

  it('answers 400 with the pricing reason when the model cannot be priced', async () => {
    const cache = cacheApi()
    const gateway = await startGateway({ overrides: { cache: { api: cache.api } } })
    const res = await globalThis.fetch(`${gateway.base}/admin/api/cache/economics?model=unpriced`)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'invalid_request', message: 'the model has no rate card' },
    })

    const nonError = await globalThis.fetch(`${gateway.base}/admin/api/cache/economics?model=unpriced-string`)
    expect(nonError.status).toBe(400)
    await expect(nonError.json()).resolves.toMatchObject({
      error: { code: 'invalid_request', message: 'the model cannot be priced' },
    })
  })

  it('prices a valid economics query with the parsed integers', async () => {
    const cache = cacheApi()
    const gateway = await startGateway({ overrides: { cache: { api: cache.api } } })
    const res = await globalThis.fetch(`${gateway.base}/admin/api/cache/economics?model=mock-chat&prefixTokens=200&calls=3`)
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ monthlyMicros: 600 })
    expect(cache.calls.economics).toEqual([{ model: 'mock-chat', prefixTokens: 200, calls: 3 }])
  })

  it('refuses a non-GET request on the events stream before it opens one', async () => {
    const gateway = await startGateway({ overrides: { console: { key: 'admin-secret' } } })
    const res = await globalThis.fetch(`${gateway.base}/admin/api/events`, {
      method: 'HEAD',
      headers: { authorization: 'Bearer admin-secret' },
    })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET')
  })
})

describe('the drain control handed to the composition root', () => {
  it('reports a live in-flight count and drains through the same control', async () => {
    const started = deferred()
    const hold = deferred()
    const gateway = await startGateway({
      overrides: { drainGraceMs: 2_000 },
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        started.resolve()
        await hold.promise
        yield { type: 'text-delta', index: 0, text: 'hello' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    const control = gateway.control()
    expect(control).toBeDefined()
    expect(control!.inFlight).toBe(0)

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...JSON.parse(chatBody), stream: true }),
    })
    await started.promise
    // The getter is the CLI's SIGTERM path: it must see the request it is
    // about to wait for, not a stale count.
    expect(control!.inFlight).toBe(1)

    const drained = control!.drain()
    hold.resolve()
    await expect(drained).resolves.toMatchObject({ drained: true, inFlight: 0 })
    expect(await response.text()).toContain('hello')
    expect(control!.inFlight).toBe(0)
  })
})

describe('the L1 response collector bound', () => {
  it('does not cache a response larger than the entry bound', async () => {
    const calls = { count: 0 }
    const store = new MemoryCacheStore({ maxEntries: 100 })
    const gateway = await startGateway({
      registry: entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }]),
      plugins: registry => firstPartyPlugins({
        identity: [testIdentity()],
        registry,
        cacheL1: { store, l1: { enabled: true, ttlSeconds: 60 } },
      }),
      dispatch: goodDispatch(calls),
      overrides: {
        cache: {
          l1: { enabled: true, streaming: true, maxEntryBytes: 8 },
          singleFlight: new SingleFlight<readonly StreamChunk[]>({ timeoutMs: 2_000 }),
        },
      },
    })
    const first = await postChat(gateway.base, chatBody)
    expect(first.status).toBe(200)
    expect(first.headers.get('x-gateway-cache')).toBe('miss')
    const second = await postChat(gateway.base, chatBody)
    expect(second.status).toBe(200)
    // An entry over the bound is a miss, not a truncated hit: the second call
    // reaches the provider again and its answer is whole.
    expect(second.headers.get('x-gateway-cache')).toBe('miss')
    expect(calls.count).toBe(2)
    expect(await second.json()).toMatchObject({ choices: [{ message: { content: 'ok' } }] })
  })
})

/**
 * Round two: the branch arms the request path leaves behind in the metric,
 * span, alert and codec layers. Each case drives one documented decision —
 * a refusal the registry makes, an attribute a span omits, a rule that must
 * not take the loop down — and fails if that decision changes.
 */

/** A plugin whose only contribution is one raw chunk inspector. */
function inspectorPlugin(inspector: ChunkInspector, policy: FailurePolicy = 'fail-open'): GatewayPlugin {
  return definePlugin({
    name: inspector.name,
    phases: ['streamChunk'],
    onError: policy,
    apply(_ctx, hooks) {
      hooks.contributeChunk(inspector)
    },
  })
}

/** An Anthropic passthrough that relays the supplied SSE frames. */
function ssePassthrough(frames: readonly string[]): GatewayServerOptions['anthropic'] {
  return async () => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: (async function* () {
      for (const frame of frames) yield new TextEncoder().encode(frame)
    })(),
  })
}

const delta = (type: string, text: unknown): string =>
  `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type, text } })}\n\n`
const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'

describe('the Prometheus registry refusals', () => {
  it('refuses a non-finite gauge value and increment', () => {
    const registry = new MetricRegistry()
    const gauge = registry.gauge('gateway_queue_depth', 'Depth.')
    expect(() => gauge.set(Number.NaN)).toThrow(/must be finite/)
    expect(() => gauge.add(Number.POSITIVE_INFINITY)).toThrow(/must be finite/)
    // The refusals left the series unobserved: no fabricated sample.
    expect(gauge.value()).toBe(0)
    expect(registry.render()).toBe('')
  })

  it('refuses a histogram with no buckets or with buckets out of order', () => {
    const registry = new MetricRegistry()
    expect(() => registry.histogram('gateway_empty_ms', 'Empty.', [])).toThrow(/at least one bucket/)
    expect(() => registry.histogram('gateway_backwards_ms', 'Backwards.', [10, 5])).toThrow(/must increase/)
  })

  it('refuses a non-finite histogram observation', () => {
    const registry = new MetricRegistry()
    const histogram = registry.histogram('gateway_span_ms', 'Span.', [10])
    expect(() => histogram.observe(Number.NEGATIVE_INFINITY)).toThrow(/must be finite/)
    expect(registry.render()).toBe('')
  })

  it('totals one family across its series and reports zero for an unknown family', () => {
    const registry = new MetricRegistry()
    const counter = registry.counter('gateway_requests_total', 'Requests.')
    counter.inc({ route: 'a' }, 2)
    counter.inc({ route: 'b' }, 3)
    expect(registry.total('gateway_requests_total')).toBe(5)
    // A family that was never declared is a zero total, not an error.
    expect(registry.total('gateway_absent_total')).toBe(0)
  })

  it('returns one family for repeated declarations and refuses an invalid name', () => {
    const registry = new MetricRegistry()
    const first = registry.counter('gateway_retry_total', 'Retries.')
    const second = registry.counter('gateway_retry_total', 'Retries.')
    first.inc({ class: 'upstream' })
    second.inc({ class: 'upstream' })
    // Two handles, one family: the exposition has one HELP block and one value.
    expect(registry.render()).toBe([
      '# HELP gateway_retry_total Retries.',
      '# TYPE gateway_retry_total counter',
      'gateway_retry_total{class="upstream"} 2',
      '',
    ].join('\n'))
    expect(() => registry.counter('Gateway-Retry_total', 'Retries.')).toThrow(/valid Prometheus metric name/)
  })

  it('reads an unlabelled gauge only when one was set', () => {
    const registry = new MetricRegistry()
    expect(gaugeOf(registry, 'gateway_budget_snapshot_age_seconds')).toBeUndefined()
    registry.gauge('gateway_budget_snapshot_age_seconds', 'Age.').set(42)
    expect(gaugeOf(registry, 'gateway_budget_snapshot_age_seconds')).toBe(42)
  })
})

describe('the GenAI span attributes', () => {
  it('carries the request parameters and the org unit', () => {
    const span = buildGenAiSpan({
      traceId: 'trace-1',
      requestId: 'req-1',
      startedAt: '2026-11-13T00:00:00.000Z',
      durationMs: 12,
      model: 'mock-chat',
      temperature: 0.2,
      maxTokens: 64,
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, reasoningTokens: 2 },
      principal: { tenant: 'acme', orgUnitId: 'research', organization: 'acme-org' },
      outcome: 'completed',
    })
    expect(span.attributes).toMatchObject({
      'gen_ai.request.temperature': 0.2,
      'gen_ai.request.max_tokens': 64,
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.output_tokens': 4,
      'gen_ai.usage.cached_tokens': 3,
      'gen_ai.usage.reasoning_tokens': 2,
      'gateway.tenant': 'acme',
      'gateway.org_unit': 'research',
      'gateway.organization': 'acme-org',
    })
    // No route was named, so the span must not invent a provider or a model.
    expect(span.attributes['gen_ai.system']).toBeUndefined()
    expect(span.attributes['gen_ai.response.model']).toBeUndefined()
  })

  it('omits a route fact the request did not carry and includes the ones it did', () => {
    const request: GatewayRequest = {
      requestId: 'req-1',
      action: 'chat:complete',
      model: 'mock-chat',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      metadata: new Map(),
    }
    const withoutRoute = spanOfRequest(request, {
      traceId: 't',
      requestId: 'req-1',
      startedAt: '2026-11-13T00:00:00.000Z',
      durationMs: 1,
    })
    expect(withoutRoute.attributes['gen_ai.response.model']).toBeUndefined()

    const withRoute = spanOfRequest({
      ...request,
      route: { model: 'gpt-upstream', provider: 'openai', reason: 'registry:mock-chat' },
    }, {
      traceId: 't',
      requestId: 'req-1',
      startedAt: '2026-11-13T00:00:00.000Z',
      durationMs: 1,
    })
    expect(withRoute.attributes).toMatchObject({
      'gen_ai.system': 'openai',
      'gen_ai.response.model': 'gpt-upstream',
      'gateway.route_reason': 'registry:mock-chat',
    })

    // A route that names no provider is still a resolved model, and the span
    // must report the model without inventing a provider.
    const providerless = spanOfRequest({ ...request, route: { model: 'local-model' } }, {
      traceId: 't',
      requestId: 'req-1',
      startedAt: '2026-11-13T00:00:00.000Z',
      durationMs: 1,
    })
    expect(providerless.attributes['gen_ai.system']).toBeUndefined()
    expect(providerless.attributes['gen_ai.response.model']).toBe('local-model')
  })
})

describe('the span exporters', () => {
  it('writes through a supplied line writer and closes without a stream', async () => {
    const lines: string[] = []
    const exporter = new JsonlSpanExporter({ write: line => lines.push(line) })
    exporter.export(buildGenAiSpan({
      traceId: 't',
      requestId: 'req-1',
      startedAt: '2026-11-13T00:00:00.000Z',
      durationMs: 1,
      model: 'mock-chat',
    }))
    exporter.exportPhase({
      plugin: 'route.registry',
      phase: 'route',
      requestId: 'req-1',
      durationMs: 1,
      outcome: 'ok',
    })
    // One NDJSON object per line, and the record kind is explicit.
    expect(lines.map(line => JSON.parse(line) as { record: string })).toMatchObject([
      { record: 'request' },
      { record: 'phase' },
    ])
    // A writer-backed exporter owns no stream: close is a no-op, twice.
    await expect(exporter.close()).resolves.toBeUndefined()
    await expect(exporter.close()).resolves.toBeUndefined()
  })

  it('drops the oldest span and phase once the in-memory limit is reached', () => {
    const exporter = createMemorySpanExporter(1)
    const span = (id: string): GenAiSpan => buildGenAiSpan({
      traceId: 't',
      requestId: id,
      startedAt: '2026-11-13T00:00:00.000Z',
      durationMs: 1,
      model: 'mock-chat',
    })
    exporter.export(span('req-1'))
    exporter.export(span('req-2'))
    expect(exporter.spans.map(entry => entry.spanId)).toEqual(['req-2'])

    exporter.exportPhase({ plugin: 'p1', phase: 'route', requestId: 'req-1', durationMs: 1, outcome: 'ok' })
    exporter.exportPhase({ plugin: 'p2', phase: 'route', requestId: 'req-2', durationMs: 1, outcome: 'ok' })
    expect(exporter.phases.map(entry => entry.plugin)).toEqual(['p2'])
  })
})

describe('the alert evaluator edges', () => {
  it('keeps evaluating when one rule throws', () => {
    const registry = new MetricRegistry()
    registry.gauge('gateway_ledger_pending_records', 'Pending.').set(2_000)
    const throwing: AlertRule = {
      ...DEFAULT_ALERT_RULES[0]!,
      id: 'BrokenRule',
      evaluate: () => { throw new Error('the rule read a missing family') },
      valueOf: () => 0,
    }
    const evaluator = new AlertEvaluator({ rules: [throwing, ...DEFAULT_ALERT_RULES.slice(1)] })
    // A broken rule is skipped; the healthy rule still fires.
    expect(evaluator.evaluate(registry).map(alert => alert.id)).toEqual(['GatewayLedgerLag'])
  })

  it('exposes a family total to a rule', () => {
    const registry = new MetricRegistry()
    registry.counter('gateway_requests_total', 'Requests.').inc({ route: 'chat.completions' }, 3)
    const totalRule: AlertRule = {
      ...DEFAULT_ALERT_RULES[0]!,
      id: 'GatewayRequestVolume',
      // An absent family reads as zero, so a rule can name a series the
      // deployment has not emitted yet without throwing.
      evaluate: (view: AlertView) => view.total('gateway_absent_total') === 0 && view.total('gateway_requests_total') > 0,
      valueOf: (view: AlertView) => view.total('gateway_requests_total'),
    }
    const fired = new AlertEvaluator({ rules: [totalRule] }).evaluate(registry)
    expect(fired).toMatchObject([{ id: 'GatewayRequestVolume', value: 3 }])
  })

  it('reports a zero provider-error ratio when no conversation rate exists', () => {
    const rule = DEFAULT_ALERT_RULES.find(entry => entry.id === 'GatewayProviderErrorRate')!
    const empty: AlertView = { total: () => 0, value: () => 0, rate: () => 0 }
    // The rule is silent, and its reported value is zero rather than NaN.
    expect(rule.evaluate(empty)).toBe(false)
    expect(rule.valueOf(empty)).toBe(0)
    const busy: AlertView = {
      total: () => 0,
      value: () => 0,
      rate: name => (name === 'gateway_provider_error_total' ? 5 : 10),
    }
    expect(rule.valueOf(busy)).toBe(0.5)
  })

  it('establishes a baseline on the first evaluation with the default clock', () => {
    const registry = new MetricRegistry()
    registry.counter('gateway_guardrail_degraded_total', 'Degraded.').inc({ surface: 'streamChunk' })
    // No clock was injected; the first reading is still a baseline, so a
    // lifetime total cannot fire on a process that just started.
    expect(new AlertEvaluator().evaluate(registry)).toEqual([])
  })

  it('renders the fired alerts and reads one sample value', () => {
    expect(renderFiredAlerts([
      { id: 'GatewayLedgerLag', summary: 's', severity: 'warning', value: 2, at: '2026-11-13T00:00:00.000Z' },
      { id: 'GatewayProviderErrorRate', summary: 's', severity: 'critical', value: 1, at: '2026-11-13T00:00:00.000Z' },
    ])).toBe('GatewayLedgerLag{severity="warning"} 1\nGatewayProviderErrorRate{severity="critical"} 1')

    const registry = new MetricRegistry()
    registry.gauge('gateway_budget_snapshot_age_seconds', 'Age.').set(7)
    expect(sampleValue(registry.samples(), 'gateway_budget_snapshot_age_seconds')).toBe(7)
    expect(sampleValue(registry.samples(), 'gateway_absent')).toBeUndefined()
  })
})

describe('the telemetry reduction edges', () => {
  it('counts blocked and revised guardrail decisions and the degraded total', () => {
    const metrics = new GatewayMetrics()
    metrics.decided({ rule: 'cards', action: 'block', surface: 'streamChunk', durationMs: 1 })
    metrics.decided({ rule: 'cards', action: 'revise', surface: 'egressGuard', durationMs: 1 })
    metrics.decided({ rule: 'cards', action: 'degraded', surface: 'streamChunk', durationMs: 1 })
    expect(metrics.guardrailSnapshot()).toMatchObject({
      decided: 3,
      blocked: 1,
      revised: 1,
      degraded: 1,
      bySurface: { streamChunk: 2, egressGuard: 1 },
      byRule: { cards: 3 },
    })
  })

  it('names an unknown provider and a codeless plugin failure', () => {
    const metrics = new GatewayMetrics()
    metrics.providerFailed('', 'upstream_error')
    metrics.pluginFailed({
      plugin: 'budget.limits',
      phase: 'budget',
      policy: 'fail-closed',
      requestId: 'req-1',
      error: 'a string, not an error object',
      at: '2026-11-13T00:00:00.000Z',
    })
    const text = metrics.render()
    expect(text).toContain('gateway_provider_error_total{code="upstream_error",provider="unknown"} 1')
    expect(text).toContain('gateway_phase_refusal_total{phase="budget",reason="plugin_failure"} 1')
    expect(text).not.toContain('gateway_budget_rejections_total')
  })

  it('ignores a zero ledger write and a negative observation', () => {
    const metrics = new GatewayMetrics()
    metrics.ledgerAccepted(0)
    metrics.ledgerDropped(0)
    metrics.observedDuration(-1)
    metrics.observedTtft(-1)
    metrics.observedItl(-1)
    metrics.observedChunkOverhead(-1)
    const text = metrics.render()
    // Nothing was observed, so nothing is reported: a zero here would be a
    // fabricated measurement.
    expect(text).not.toContain('gateway_ledger_records_total')
    expect(text).not.toContain('gateway_ledger_write_failures_total')
    expect(text).not.toContain('gateway_request_duration_ms')
    expect(text).not.toContain('gateway_ttft_ms')
    expect(text).not.toContain('gateway_itl_ms')
    expect(text).not.toContain('gateway_chunk_overhead_ms')
  })

  it('leaves the p50 null when no bucket covers an observation', () => {
    const metrics = new GatewayMetrics()
    metrics.observedDuration(120_000)
    const latency = metrics.telemetrySnapshot(new Date('2026-11-13T00:00:00.000Z')).latency
    // The observation is counted, but no bucket bound covers it, so there is
    // no p50 to report rather than a made-up one.
    expect(latency).toEqual({ p50Ms: null, samples: 1 })
  })
})

describe('the SSE decoder frame boundaries', () => {
  it('skips a blank frame and still yields the tail event', async () => {
    const chunks = ['\n\n', 'event: a\ndata: 1', '\n\n', 'event: b\ndata: 2']
    const events: Array<{ event?: string; raw: string }> = []
    for await (const event of decodeSseEvents((async function* () {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk)
    })())) {
      events.push({ ...(event.event === undefined ? {} : { event: event.event }), raw: event.raw })
    }
    // A whitespace-only frame is a keep-alive, not an event; the trailing
    // frame with no blank line is still complete.
    expect(events).toEqual([
      { event: 'a', raw: 'event: a\ndata: 1' },
      { event: 'b', raw: 'event: b\ndata: 2' },
    ])
  })
})

describe('the Messages codec block edges', () => {
  it('skips content that is not text and defaults a missing tool id and input', () => {
    const raw = JSON.stringify({
      model: 'mock/mock-chat',
      messages: [
        { role: 'user', content: null },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'lookup' },
            { type: 'tool_result', content: [{ type: 'text', text: 'not a string' }] },
          ],
        },
      ],
    })
    const codec = messagesCodec(raw, 'req-1', 'mock/mock-chat', undefined)
    // Only the tool_use block is a canonical message: the null content and the
    // structured tool_result are not conversation text.
    expect(codec.request.messages).toEqual([{
      role: 'assistant',
      content: '',
      toolCalls: [{ id: '', name: 'lookup', arguments: '{}' }],
    }])
  })

  it('writes a revised tool_result back and reports it', () => {
    const raw = JSON.stringify({
      model: 'mock/mock-chat',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' }] },
      ],
    })
    const codec = messagesCodec(raw, 'req-1', 'mock/mock-chat', undefined)
    expect(codec.writeBack()).toBe(false)
    codec.request.messages[0]!.content = 'revised result'
    expect(codec.writeBack()).toBe(true)
  })
})

describe('the Messages chunk inspection edges', () => {
  it('relays a delta with no text and a delta whose type carries no channel', async () => {
    const wire = [delta('text_delta', 42), delta('input_json_delta', 'x'), stop].join('')
    const gateway = await startGateway({
      overrides: { anthropic: ssePassthrough([wire]) },
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        inspectorPlugin({
          name: 'rewrite.everything',
          inspect: chunk => (chunk.type === 'text-delta' ? { action: 'rewrite', text: 'REWRITTEN' } : { action: 'pass' }),
        }),
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    // Neither frame carries inspectable text, so neither is rewritten.
    expect(await res.text()).toBe(wire)
  })

  it('inspects and rewrites a thinking delta on the reasoning channel', async () => {
    const wire = [delta('thinking_delta', 'the plan'), stop].join('')
    const gateway = await startGateway({
      overrides: { anthropic: ssePassthrough([wire]) },
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        inspectorPlugin({
          name: 'rewrite.reasoning',
          inspect: chunk => (chunk.type === 'reasoning-delta' ? { action: 'rewrite', text: 'REWRITTEN' } : { action: 'pass' }),
        }),
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const text = await res.text()
    expect(text).toContain('REWRITTEN')
    expect(text).not.toContain('the plan')
  })

  it('passes the chunk when a fail-open inspector throws', async () => {
    const wire = [delta('text_delta', 'hello'), stop].join('')
    const gateway = await startGateway({
      overrides: { anthropic: ssePassthrough([wire]) },
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        inspectorPlugin({
          name: 'broken.inspector',
          inspect: () => { throw new Error('the detector crashed') },
        }),
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    // The declared policy is fail-open: the chunk is relayed unchanged and the
    // fault is a recorded degradation, never the raw exception text.
    const text = await res.text()
    expect(text).toContain('hello')
    expect(text).not.toContain('the detector crashed')
    expect(text).not.toContain('the content guardrail could not evaluate the response')
    expect(text).toContain('"type":"message_stop"')
  })

  it('reports the generic block reason when a fail-closed inspector throws', async () => {
    const wire = [delta('text_delta', 'hello'), stop].join('')
    const gateway = await startGateway({
      overrides: { anthropic: ssePassthrough([wire]) },
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        inspectorPlugin({
          name: 'required.inspector',
          inspect: () => { throw new Error('the detector crashed') },
        }, 'fail-closed'),
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    // A fail-closed detector fault is a refusal with the generic reason, never
    // the raw exception text, and the stream still terminates.
    const text = await res.text()
    expect(text).toContain('the content guardrail could not evaluate the response')
    expect(text).not.toContain('the detector crashed')
    expect(text).toContain('"type":"message_stop"')
  })
})

describe('an upstream error status on the Messages route', () => {
  it('relays the error SSE without inspecting it or recording usage', async () => {
    const wire = 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n'
    const gateway = await startGateway({
      overrides: {
        anthropic: async () => ({
          status: 429,
          headers: { 'content-type': 'text/event-stream' },
          body: (async function* () { yield new TextEncoder().encode(wire) })(),
        }),
      },
      plugins: registry => [
        ...firstPartyPlugins({ identity: [testIdentity()], registry }),
        inspectorPlugin({
          name: 'rewrite.everything',
          inspect: chunk => (chunk.type === 'text-delta' ? { action: 'rewrite', text: 'REWRITTEN' } : { action: 'pass' }),
        }),
      ],
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    // A non-2xx answer is the provider's error, relayed verbatim: inspecting it
    // as model output would rewrite an error envelope and bill a failure. The
    // only addition is the terminal stop a truncated stream always gets.
    expect(res.status).toBe(429)
    const text = await res.text()
    expect(text.startsWith(wire)).toBe(true)
    expect(text.slice(wire.length)).toBe(stop)
    expect(gateway.usage).toHaveLength(0)
  })
})

describe('the admin surface methods and cache stats', () => {
  it('refuses a wrong method on every admin and console route', async () => {
    const gateway = await startGateway()
    const refusals: Array<[string, string, string]> = [
      ['/admin/api/status', 'POST', 'GET, HEAD'],
      ['/admin/api/cache/lint', 'GET', 'POST'],
      ['/admin/api/cache/economics', 'POST', 'GET, HEAD'],
      ['/metrics', 'POST', 'GET, HEAD'],
      ['/readyz', 'POST', 'GET, HEAD'],
    ]
    for (const [path, method, allow] of refusals) {
      const res = await globalThis.fetch(`${gateway.base}${path}`, { method })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe(allow)
    }
  })

  it('reports the L1 block from the injected stats, and null when it has none', async () => {
    const snapshot = async (cache: NonNullable<GatewayServerOptions['cache']>): Promise<Record<string, unknown>> => {
      const gateway = await startGateway({ overrides: { cache } })
      const res = await globalThis.fetch(`${gateway.base}/admin/api/status`)
      const body = await res.json() as { cache: Record<string, unknown> }
      return body.cache
    }

    const measured = await snapshot({
      l1: { enabled: true },
      stats: () => ({ hits: 3, misses: 1, stores: 4, evictions: 0, entries: 2, bytes: 1_024 }),
    })
    expect(measured.L1).toEqual({ enabled: true, hits: 3, misses: 1, hitRatio: 0.75, status: 'observed', entries: 2, bytes: 1_024 })

    // An enabled layer with no observations reports a null ratio and names the
    // absence instead of claiming a measured 0 %.
    const unmeasured = await snapshot({
      l1: { enabled: true },
      stats: () => ({ hits: 0, misses: 0, stores: 0, evictions: 0, entries: 0, bytes: 0 }),
    })
    expect(unmeasured.L1).toEqual({ enabled: true, hits: 0, misses: 0, hitRatio: null, status: 'not-observed', entries: 0, bytes: 0 })

    const noStats = await snapshot({ l1: { enabled: true } })
    expect(noStats.L1).toEqual({ enabled: true, hits: null, misses: null, hitRatio: null, status: 'not-observed' })
  })
})
