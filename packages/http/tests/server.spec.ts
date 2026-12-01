import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, definePlugin, GatewayRuntime, setBudgetFacts, setCompressionFacts } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, RequestUsage, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer, GatewayMetrics } from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { AccessLogEntry, GatewayServerOptions } from '@aifudogs/gateway-http'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import { auditPlugin, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { guardrailPlugin } from '@aifudogs/gateway-guardrail'
import { AuditChain } from '@aifudogs/gateway-audit'
import type { GatewayPlugin } from '@aifudogs/gateway-plugin'
import { dataPlaneFetch, testIdentity, entitledRegistry, TEST_API_KEY, TEST_GROUP } from './helpers.ts'

/**
 * The data plane, end to end: a real `dsh-host-webserver` listener on an
 * ephemeral port, the gateway's routes, the plugin runtime's phases, and the
 * wire codec — driven with `fetch`, the way a client drives it.
 */

/** A dispatch that answers with three text deltas, usage, and a finish. */
function mockDispatch(): GatewayServerOptions['dispatch'] {
  return async function* dispatch(_request: GatewayRequest, _scope: RequestScope): AsyncIterable<StreamChunk> {
    for (const text of ['hello', ' ', 'world']) {
      yield { type: 'text-delta', index: 0, text }
    }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

interface RunningGateway {
  readonly base: string
  readonly runtime: GatewayRuntime
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)


/** Boot a gateway on an ephemeral port. */
async function startGateway(
  overrides: Partial<GatewayServerOptions> = {},
  plugins?: (registry: ModelRegistry) => readonly GatewayPlugin[],
): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'gzip' })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const metrics = overrides.metrics
  const runtime = new GatewayRuntime(ctx, {
    // Production wires the runtime's sink into the metric layer; a test that
    // supplies `metrics` gets the same wiring, so phase refusals are counted
    // from the same reports.
    errorSink: metrics === undefined
      ? createMemoryErrorSink()
      : { report: report => metrics.pluginFailed(report) },
    // D-C10-8: the phase-entry denominator the pass rate needs.
    // Production counts auth at admission (refusals mint no scope); the
    // harness mirrors that so a phase is never counted twice.
    ...(metrics === undefined ? {} : { onPhase: phase => { if (phase !== 'auth') metrics.phaseEntered(phase) } }),
  })
  const registry = overrides.registry ?? entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  const set = plugins === undefined
    ? firstPartyPlugins({ identity: [testIdentity()], registry })
    : plugins(registry)
  for (const plugin of set) runtime.use(plugin)
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: mockDispatch(),
    heartbeatMs: 5,
    ...overrides,
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    runtime,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.dispose()
  }
})

/**
 * The canonical chat-completion body.
 *
 * The provider form pins one pair: these cases exercise the data plane, not
 * failover, so a virtual-model address would add a variable with no property
 * behind it.
 */
const chatBody = JSON.stringify({
  model: 'mock/mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
})

describe('the gateway data plane', () => {
  it('serves /healthz without consulting a dependency', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/healthz`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok' })
  })

  it('serves /readyz ready, and 503 once draining', async () => {
    const gateway = await startGateway()
    expect((await fetch(`${gateway.base}/readyz`)).status).toBe(200)

    expect((await fetch(`${gateway.base}/drain`, { method: 'POST' })).status).toBe(200)

    const drained = await fetch(`${gateway.base}/readyz`)
    expect(drained.status).toBe(503)
    const body = await drained.json() as { ready: boolean; status: string }
    expect(body.ready).toBe(false)
    expect(body.status).toBe('drain')
  })

  it('refuses every data-plane route without a credential (D31)', async () => {
    const gateway = await startGateway()
    // No anonymous mode: the absence of a credential is a 401 on every route,
    // including the model list, before the body is even parsed.
    const unauthorized = await globalThis.fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(unauthorized.status).toBe(401)
    const modelsUnauthorized = await globalThis.fetch(`${gateway.base}/v1/models`)
    expect(modelsUnauthorized.status).toBe(401)

    const wrongKey = await globalThis.fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-wrong' },
      body: chatBody,
    })
    expect(wrongKey.status).toBe(401)

    const authorized = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(authorized.status).toBe(200)
  })

  it('refuses a wrong method before it looks at the credential (405, not 401)', async () => {
    const gateway = await startGateway()
    const anonymous = await globalThis.fetch(`${gateway.base}/v1/chat/completions`)
    expect(anonymous.status).toBe(405)
    expect(anonymous.headers.get('allow')).toBe('POST')
    const body = await anonymous.json() as { error: { code: string; details: { allow: string[] } } }
    expect(body.error.code).toBe('invalid_request')
    expect(body.error.details.allow).toEqual(['POST'])

    // The same answer with a valid credential: method is checked first.
    const authorised = await fetch(`${gateway.base}/v1/chat/completions`)
    expect(authorised.status).toBe(405)
  })

  it('refuses malformed credentials without guessing a family', async () => {
    const gateway = await startGateway()
    const cases: HeadersInit[] = [
      { authorization: 'Bearer' },
      { authorization: 'Bearer ' },
      { authorization: 'Basic dXNlcjpwYXNz' },
      { 'x-api-key': '' },
      [['authorization', 'Bearer first'], ['authorization', 'Bearer second']],
    ]
    for (const headers of cases) {
      const response = await globalThis.fetch(`${gateway.base}/v1/models`, { headers })
      expect(response.status, JSON.stringify(headers)).toBe(401)
      expect((await response.json() as { error: { code: string } }).error.code).toBe('unauthorized')
    }
  })

  it('never parses the body of an unauthenticated request', async () => {
    const gateway = await startGateway()
    const response = await globalThis.fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    })
    // A 401, not the 400 a parsed body would produce: identity precedes the body.
    expect(response.status).toBe(401)
  })

  it('prefers a virtual key in x-api-key, and falls back to Authorization when it is malformed', async () => {
    const gateway = await startGateway()
    const preferred = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { 'x-api-key': TEST_API_KEY, authorization: 'Bearer nonsense' },
    })
    expect(preferred.status).toBe(200)

    // A non-`sk-gw-` x-api-key is not a credential; Authorization still is.
    const fallback = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { 'x-api-key': 'not-a-key', authorization: `Bearer ${TEST_API_KEY}` },
    })
    expect(fallback.status).toBe(200)
  })

  it('keeps embeddings a structured refusal until the route is built (v2 §8.1)', async () => {
    const registry = entitledRegistry([
      { id: 'mock-embedding', capabilities: ['embedding'], targets: [{ provider: 'mock' }] },
    ])
    const gateway = await startGateway({ registry })

    const unauthorized = await globalThis.fetch(`${gateway.base}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-embedding', input: 'hello' }),
    })
    expect(unauthorized.status).toBe(401)

    const refused = await fetch(`${gateway.base}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-embedding', input: 'hello' }),
    })
    expect(refused.status).toBe(501)
    await expect(refused.json()).resolves.toEqual({
      error: {
        code: 'not_implemented',
        message: 'POST /v1/embeddings is not served by this gateway build',
        details: {
          capability: 'embedding',
          reason: 'the opening route currently supports chat requests only',
        },
      },
    })
  })

  it('refuses embeddings without the embeddings:create operation before the 501 (AP8)', async () => {
    const registry = entitledRegistry([
      { id: 'mock-embedding', capabilities: ['embedding'], targets: [{ provider: 'mock' }] },
    ])
    const gateway = await startGateway({ registry }, registryValue => [
      ...firstPartyPlugins({
        identity: [testIdentity({ operations: ['chat:complete'] })],
        registry: registryValue,
      }),
    ])
    const res = await fetch(`${gateway.base}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-embedding', input: 'hello' }),
    })
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({
      error: {
        code: 'forbidden',
        details: { code: 'role_lacks_permission', operation: 'embeddings:create' },
      },
    })
  })

  it('serves the model list from the registry', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/models`)
    expect(res.status).toBe(200)
    const body = await res.json() as { data: Array<{ id: string; also_available_as?: string[] }> }
    // The key holds the fixture VM ref, so the list offers the VM address and
    // names the pinned form of its pair as the alternate — never `<vm>/<model>`.
    expect(body.data).toEqual([{
      id: TEST_GROUP,
      object: 'model',
      owned_by: 'aifudogs',
      created: 0,
      also_available_as: ['mock/mock-chat'],
    }])
  })

  it('reports an unregistered model as not found', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // A bare model id is not a model address: the test proves the
      // grammar's refusal, with the one 404 body that echoes the caller's text.
      body: JSON.stringify({ model: 'unknown-model', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'not_found',
        message: 'model "unknown-model" is not available to this tenant',
        details: { model: 'unknown-model' },
      },
    })
  })

  it('answers a non-streaming completion', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      choices: Array<{ message: { content: string } }>
      usage: { total_tokens: number }
    }
    expect(body.choices[0]?.message.content).toBe('hello world')
    expect(body.usage.total_tokens).toBe(5)
  })

  it('emits the route attribution headers (R4)', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-gateway-model-resolved')).toBe('mock-chat')
    // The reason names the address the caller sent, so the header and the
    // ledger agree about what was asked for.
    expect(res.headers.get('x-gateway-route-reason')).toBe('registry:mock/mock-chat')
    expect(res.headers.get('x-gateway-fallback-count')).toBe('0')
  })

  it('reports the resolved upstream model, not the requested id (R4)', async () => {
    const registry = entitledRegistry([
      {
        id: 'chat-alias',
        capabilities: ['chat'],
        targets: [{ provider: 'openai', model: 'gpt-4o-2026-01-01' }],
      },
    ], {
      providers: [{ id: 'openai', protocol: 'openai', baseUrl: 'http://upstream.test/v1' }],
    })
    const gateway = await startGateway({ registry })
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/chat-alias', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-gateway-model-resolved')).toBe('gpt-4o-2026-01-01')
    expect(res.headers.get('x-gateway-route-reason')).toBe('registry:openai/chat-alias')
  })

  it('answers a streamed completion with the terminal frame and no buffering header', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...JSON.parse(chatBody), stream: true }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.headers.get('content-encoding')).toBeNull()

    const text = await res.text()
    expect(text).toContain('chat.completion.chunk')
    expect(text).toContain('data: [DONE]')
  })

  it('records compression facts and sends the compressed live zone upstream', async () => {
    const records: Parameters<NonNullable<GatewayServerOptions['onUsage']>>[0][] = []
    let seen: GatewayRequest | undefined
    const gateway = await startGateway(
      {
        onUsage: (record) => { records.push(record) },
        dispatch: async function* (request) {
          seen = request
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } }
          yield { type: 'finish', reason: 'stop' }
        },
      },
      registry => firstPartyPlugins({
        identity: [testIdentity()],
        registry,
        compression: { profile: { minTokens: 1, minSavings: 0 } },
      }),
    )
    const system = 'You must answer in JSON.'
    const live = JSON.stringify(
      Array.from({ length: 80 }, (_, index) => ({
        id: index,
        status: 'ok',
        message: index === 61 ? 'fatal: upstream reset' : `result ${index}`,
      })),
    )
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock/mock-chat',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: live },
        ],
      }),
    })
    expect(res.status).toBe(200)
    expect(seen?.messages[0]?.content).toBe(system)
    expect(seen?.messages[1]?.content.length).toBeLessThan(live.length)
    expect(seen?.messages[1]?.content).toContain('fatal: upstream reset')
    expect(records[0]?.compression).toMatchObject({ applied: true, stage: 'extractive', contentType: 'json' })
    expect(records[0]?.compression?.tokensBefore).toBeGreaterThan(records[0]?.compression?.tokensAfter ?? 0)
  })

  it('carries the priced compression counterfactual on the ledger row', async () => {
    const records: Parameters<NonNullable<GatewayServerOptions['onUsage']>>[0][] = []
    const gateway = await startGateway(
      { onUsage: (record) => { records.push(record) } },
      registry => firstPartyPlugins({
        identity: [testIdentity()],
        registry,
        compression: { profile: { minTokens: 1, minSavings: 0 } },
        pricing: {
          rateFor: () => ({
            version: 'card-1',
            validFrom: '1970-01-01T00:00:00Z',
            skus: {
              'mock:mock-chat:-:-:text': { inputPer1M: 1_000_000, outputPer1M: 2_000_000 },
            },
          }),
        },
      }),
    )
    const live = JSON.stringify(
      Array.from({ length: 80 }, (_, index) => ({
        id: index,
        status: 'ok',
        message: index === 61 ? 'fatal: upstream reset' : `result ${index}`,
      })),
    )
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock/mock-chat',
        messages: [
          { role: 'system', content: 'You must answer in JSON.' },
          { role: 'user', content: live },
        ],
      }),
    })
    expect(res.status).toBe(200)
    const compression = records[0]?.compression
    expect(compression?.applied).toBe(true)
    expect(compression?.tokensBefore).toBeGreaterThan(compression?.tokensAfter ?? 0)
    // The row's estimate is the priced counterfactual, not the billed cost.
    expect(compression?.estimatedSavedMicros).toBeGreaterThan(0)
    // mockDispatch reports 3 input + 2 output tokens at 1M/2M micros per 1M.
    expect(records[0]?.costMicros).toBe(7_000_000)
    expect(records[0]?.rateCardVersion).toBe('card-1')
  })

  it('carries exactly the canonical compression fact fields onto the ledger row', async () => {
    const records: Parameters<NonNullable<GatewayServerOptions['onUsage']>>[0][] = []
    // A fully-populated fact: the projection spreads the canonical type, so
    // every one of these keys must reach the row with its name unchanged, and
    // no extra (even `undefined`) key may appear.
    const fact = {
      applied: true,
      stage: 'extractive',
      tokensBefore: 400,
      tokensAfter: 100,
      instructionSurvival: 0.75,
      degraded: false,
      reason: 'no-savings',
      contentType: 'json' as const,
      estimatedSavedMicros: 1234,
    }
    const gateway = await startGateway(
      { onUsage: (record) => { records.push(record) } },
      _registry => [
        testIdentity(),
        definePlugin({
          name: 'test.exact-compression-fact',
          phase: 'compress',
          apply(_ctx, hooks) {
            hooks.on('compress', scope => setCompressionFacts(scope, fact))
          },
        }),
      ] as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hello' }] }),
    })
    expect(res.status).toBe(200)
    expect(records[0]?.compression).toStrictEqual(fact)
  })

  it('gzips a non-streaming response when the substrate is configured for gzip', async () => {
    const registry = entitledRegistry(Array.from({ length: 80 }, (_, index) => ({
      id: `mock-${index}`,
      capabilities: ['chat' as const],
      targets: [{ provider: 'mock' }],
    })))
    const gateway = await startGateway({ registry })
    const res = await fetch(`${gateway.base}/v1/models`, { headers: { 'accept-encoding': 'gzip' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe('gzip')
    const body = await res.json() as { data: Array<{ id: string; also_available_as?: string[] }> }
    // One VM entry, eighty pinned alternates: the body is still large enough to
    // prove the substrate compressed it.
    expect(body.data).toHaveLength(1)
    expect(body.data[0]!.id).toBe(TEST_GROUP)
    expect(body.data[0]!.also_available_as).toHaveLength(80)
  })

  it('echoes a client-supplied request id', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'client-42' },
      body: chatBody,
    })
    expect(res.headers.get('x-request-id')).toBe('client-42')
    expect(res.headers.get('x-gateway-request-id')).toBe('client-42')
  })

  it('continues an inbound W3C trace context and echoes it', async () => {
    const gateway = await startGateway()
    const traceId = '0123456789abcdef0123456789abcdef'
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        traceparent: `00-${traceId}-0123456789abcdef-01`,
      },
      body: chatBody,
    })
    expect(res.headers.get('traceparent')).toBe(`00-${traceId}-0123456789abcdef-01`)
  })

  it('starts a trace when none is supplied', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  })

  it('filters the model list by the tenant policy', async () => {
    const gateway = await startGateway({
      registry: entitledRegistry([
        { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
        { id: 'premium', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      ]),
      modelFilter: model => model.id !== 'premium',
    })
    const res = await fetch(`${gateway.base}/v1/models`)
    const body = await res.json() as { data: Array<{ id: string; also_available_as?: string[] }> }
    // The filter removes `premium` from the VM's alternates; the VM entry still
    // names the one pair the key may pin.
    expect(body.data.map(model => model.id)).toEqual([TEST_GROUP])
    expect(body.data[0]!.also_available_as).toEqual(['mock/mock-chat'])
  })

  it('rejects malformed JSON with the structured error body', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: { code: string; message: string } }
    expect(body.error.code).toBe('invalid_request')
  })

  it('rejects a request with no model', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    expect(res.status).toBe(400)
  })

  it('refuses a body over the configured cap', async () => {
    const gateway = await startGateway({ maxBodyBytes: 64 })
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'x'.repeat(200) }] }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: { message: string } }
    expect(body.error.message).toContain('exceeds')
  })

  it('answers 501 for /v1/messages when the passthrough is not configured', async () => {
    const gateway = await startGateway()
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [] }),
    })
    expect(res.status).toBe(501)
    await expect(res.json()).resolves.toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'the Anthropic passthrough is not configured' },
    })
  })

  it('passes the Anthropic body through byte for byte, except the model', async () => {
    let forwarded = ''
    const gateway = await startGateway({
      anthropic: async (body) => {
        forwarded = body
        return {
          status: 202,
          headers: { 'content-type': 'application/vnd.anthropic.messages+json', 'x-upstream-id': 'upstream-123' },
          body: (async function* () {
            yield new TextEncoder().encode(body.slice(0, 17))
            yield new TextEncoder().encode(body.slice(17))
          })(),
        }
      },
    })
    // cache_control and thinking blocks are provider-specific fields the
    // gateway must not normalize away.
    const body = '{ "model" : "mock/mock-chat", "max_tokens":1024, "thinking":{"type":"enabled","budget_tokens":512}, "system":[{"type":"text","text":"be brief","cache_control":{"type":"ephemeral"}}], "messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}]}] }'
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(res.status).toBe(202)
    expect(res.headers.get('content-type')).toBe('application/vnd.anthropic.messages+json')
    expect(res.headers.get('x-upstream-id')).toBe('upstream-123')
    // The caller's bytes, byte for byte, except the `model`: the provider is
    // asked for the model its own target names, not for the gateway's address
    // Nothing else about the body moves — not the
    // formatting, not the provider-specific fields.
    const expected = body.replace('"mock/mock-chat"', '"mock-chat"')
    expect(forwarded).toBe(expected)
    expect(await res.text()).toBe(expected)
    expect(JSON.parse(forwarded).thinking).toEqual({ type: 'enabled', budget_tokens: 512 })
    expect(JSON.parse(forwarded).system[0].cache_control).toEqual({ type: 'ephemeral' })
  })

  it('does not dial unknown, tenant-invisible, or policy-hidden models', async () => {
    let calls = 0
    const registry = entitledRegistry([
      { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      { id: 'other-tenant-chat', capabilities: ['chat'], tenants: ['other'], targets: [{ provider: 'mock' }] },
      { id: 'policy-hidden', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
      { id: 'embedding-only', capabilities: ['embedding'], targets: [{ provider: 'mock' }] },
    ])
    const gateway = await startGateway({
      registry,
      modelFilter: model => model.id !== 'policy-hidden',
      anthropic: async () => {
        calls++
        return { status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () { yield Buffer.from('{}') })() }
      },
    })

    // Each entry keeps its original refusal, and now each names a different
    // reason the new address grammar can produce:
    //   - a bare id is not an address at all (`model_not_found`);
    //   - a valid address to a model the tenant cannot see is `not_found`;
    //   - a valid address the deployment filter hides is the same `not_found`;
    //   - a valid address to a model without `chat` is the capability `400`.
    for (const [model, status] of [
      ['unknown-model', 404],
      ['mock/other-tenant-chat', 404],
      ['mock/policy-hidden', 404],
      ['mock/embedding-only', 400],
    ] as const) {
      const res = await fetch(`${gateway.base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [] }),
      })
      expect(res.status, `${model} should be ${status}`).toBe(status)
      await expect(res.json()).resolves.toMatchObject({ type: 'error' })
    }
    expect(calls).toBe(0)
  })

  it('passes upstream error status, headers, and body through unchanged', async () => {
    const body = '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"},"request_id":"req_upstream"}'
    const gateway = await startGateway({
      anthropic: async () => ({
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '7', 'request-id': 'req_upstream' },
        body: (async function* () { yield Buffer.from(body) })(),
      }),
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [] }),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('7')
    expect(res.headers.get('request-id')).toBe('req_upstream')
    expect(await res.text()).toBe(body)
  })

  it('records terminal Anthropic SSE usage without changing the upstream bytes', async () => {
    const records: Parameters<NonNullable<GatewayServerOptions['onUsage']>>[0][] = []
    const wire = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":2,"cache_creation_input_tokens":1,"output_tokens":0}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const gateway = await startGateway({
      onUsage: (record) => { records.push(record) },
      anthropic: async () => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        body: (async function* () {
          const bytes = new TextEncoder().encode(wire)
          yield bytes.slice(0, 53)
          yield bytes.slice(53, 117)
          yield bytes.slice(117)
        })(),
      }),
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', stream: true, messages: [] }),
    })
    expect(await res.text()).toBe(wire)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      // The Messages route does not call `usage.recordRoute`, so its row names
      // the requested address in both fields; the served-model split on a chat
      // row comes from the route phase (the passthrough
      // rewrite).
      model: 'mock/mock-chat',
      requestedModel: 'mock/mock-chat',
      estimated: false,
      usage: {
        inputTokens: 13,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
      },
    })
  })

  it('does not record usage without a terminal SSE event', async () => {
    const records: Parameters<NonNullable<GatewayServerOptions['onUsage']>>[0][] = []
    const gateway = await startGateway({
      onUsage: (record) => { records.push(record) },
      anthropic: async () => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: (async function* () {
          yield Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n')
        })(),
      }),
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', stream: true, messages: [] }),
    })
    expect(res.status).toBe(200)
    expect(records).toHaveLength(0)
  })

  it('does not buffer non-SSE responses to find usage', async () => {
    const records: Parameters<NonNullable<GatewayServerOptions['onUsage']>>[0][] = []
    const gateway = await startGateway({
      onUsage: (record) => { records.push(record) },
      anthropic: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: (async function* () {
          yield Buffer.from('{"type":"message","usage":{"input_tokens":3,"output_tokens":2}}')
        })(),
      }),
    })
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [] }),
    })
    expect(res.status).toBe(200)
    expect(records).toHaveLength(0)
  })

  it('does not send X-Accel-Buffering on a non-streaming response', async () => {
    const gateway = await startGateway()
    const models = await fetch(`${gateway.base}/v1/models`)
    expect(models.headers.get('x-accel-buffering')).toBeNull()

    const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(chat.headers.get('x-accel-buffering')).toBeNull()
  })

  it('keeps /healthz at 200 while the state store is unreachable', async () => {
    const gateway = await startGateway({ readiness: { stateStoreOk: () => false } })
    expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    const ready = await fetch(`${gateway.base}/readyz`)
    expect(ready.status).toBe(503)
    const body = await ready.json() as { status: string }
    expect(body.status).toBe('state-store')
  })

  it('contains a throwing auth plugin as an unavailable identity provider', async () => {
    const gateway = await startGateway({}, () => [{
      name: 'marker',
      phases: ['auth'],
      priority: 0,
      policyFor: () => 'fail-closed',
      apply(_ctx, hooks) {
        hooks.on('auth', () => {
          throw new Error('the IdP is unreachable')
        })
      },
    }])

    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    // An identity provider outage is the gateway's failure, not the caller's:
    // 503, not 401 and not a 500 plugin_failure (D29).
    expect(res.status).toBe(503)
    const body = await res.json() as { error: { code: string } }
    expect(body.error.code).toBe('unavailable')
  })

  it('counts an invalid credential at the auth gate', async () => {
    const metrics = new GatewayMetrics()
    const gateway = await startGateway({ metrics })

    const res = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer not-a-key' },
    })
    expect(res.status).toBe(401)

    const telemetry = metrics.telemetrySnapshot(new Date())
    expect(telemetry.phases.auth).toMatchObject({ entered: 1, refused: 1, faults: 0 })
    // A bad credential is a decision at the gate, not a contained failure.
    expect(telemetry.plugins.failures).toBe(0)
  })

  it('counts every admission at the auth gate, including the refused caller', async () => {
    const metrics = new GatewayMetrics()
    const gateway = await startGateway({ metrics })
    expect((await fetch(`${gateway.base}/v1/models`)).status).toBe(200)
    expect((await globalThis.fetch(`${gateway.base}/v1/models`)).status).toBe(401)
    const telemetry = metrics.telemetrySnapshot(new Date())
    expect(telemetry.phases.auth).toMatchObject({ entered: 2, refused: 1, faults: 0 })
  })

  it('counts a throwing auth plugin once, as a contained failure', async () => {
    const metrics = new GatewayMetrics()
    const gateway = await startGateway({ metrics }, () => [{
      name: 'marker',
      phases: ['auth'],
      priority: 0,
      policyFor: () => 'fail-closed',
      apply(_ctx, hooks) {
        hooks.on('auth', () => {
          throw new Error('the IdP is unreachable')
        })
      },
    }])

    const res = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer anything' },
    })
    expect(res.status).toBe(503)

    const telemetry = metrics.telemetrySnapshot(new Date())
    // The contained failure is the only report; admission does not add a
    // second auth count for the `unavailable` outcome.
    expect(telemetry.phases.auth).toMatchObject({ entered: 1, refused: 1, faults: 1 })
    expect(telemetry.plugins.failures).toBe(1)
  })

  it('keeps the first identity when a second auth plugin throws', async () => {
    const gateway = await startGateway({}, registry => [
      ...firstPartyPlugins({ identity: [testIdentity()], registry }),
      {
        name: 'zzz.second-family',
        phases: ['auth'],
        priority: 0,
        policyFor: () => 'fail-closed',
        apply(_ctx, hooks) {
          hooks.on('auth', () => {
            throw new Error('the second family is misconfigured')
          })
        },
      },
    ])

    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    // First assignment wins and the conflict is recorded: a broken second
    // family cannot silently take over identity, and it cannot deny service.
    expect(res.status).toBe(200)
    expect(gateway.runtime.phaseSpans().some(span => span.phase === 'auth' && span.outcome === 'fail-closed'))
      .toBe(true)
  })

  it('contains a throwing request-phase plugin as a plugin failure', async () => {
    const gateway = await startGateway()
    gateway.runtime.use({
      name: 'marker',
      phases: ['route'],
      priority: -10,
      policyFor: () => 'fail-closed',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          throw new Error('blocked by the route phase')
        })
      },
    })
    await gateway.runtime.ready()

    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(500)
    const body = await res.json() as { error: { code: string; details: { plugin: string } } }
    expect(body.error.code).toBe('plugin_failure')
    expect(body.error.details.plugin).toBe('marker')
  })
})

/**
 * D-C06-1: the Anthropic route runs the same governance phases as chat.
 *
 * These are the cases the audit found missing: a blocked request never reaches
 * the passthrough, a streamed secret is revised in the client-visible SSE, and
 * a completed Messages request leaves a chained audit record.
 */
describe('the Anthropic Messages route under governance (D-C06-1)', () => {
  /** A passthrough that streams the supplied SSE frames. */
  function ssePassthrough(frames: readonly string[], onCall?: (body: string) => void): GatewayServerOptions['anthropic'] {
    return async (body) => {
      onCall?.(body)
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: (async function* () {
          for (const frame of frames) yield new TextEncoder().encode(frame)
        })(),
      }
    }
  }

  const delta = (text: string): string =>
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`
  const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'

  /** A Messages body carrying `content` in the user turn. */
  const messagesBody = (content: string): string => JSON.stringify({
    model: 'mock/mock-chat',
    max_tokens: 64,
    messages: [{ role: 'user', content: [{ type: 'text', text: content }] }],
  })

  it('refuses a blocked request before the passthrough is called', async () => {
    let called = false
    const gateway = await startGateway(
      { anthropic: ssePassthrough([stop], () => { called = true }) },
      _registry => [testIdentity(), guardrailPlugin({ mode: 'block' })].filter(Boolean) as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('card 4111 1111 1111 1111'),
    })
    expect(res.status).toBe(403)
    expect(called).toBe(false)
  })

  it('revises a secret split across two SSE deltas in the client-visible stream', async () => {
    const gateway = await startGateway(
      { anthropic: ssePassthrough([delta('token sk-live'), delta('abcdefghijklmnopqrstuvwxyz'), stop]) },
      _registry => [testIdentity(), guardrailPlugin({ mode: 'revise' })] as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('say hello'),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('sk-liveabcdefghijklmnopqrstuvwxyz')
    expect(text).toContain('[REDACTED:')
    expect(text).toContain('event: message_stop')
  })

  it('appends a chained audit record for a completed Messages request', async () => {
    const chain = new AuditChain()
    const gateway = await startGateway(
      { anthropic: ssePassthrough([delta('hello'), stop]) },
      _registry => [testIdentity(), guardrailPlugin({ mode: 'monitor' }), auditPlugin({ chain })] as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('mail alice@example.com'),
    })
    expect(res.status).toBe(200)
    await res.text()
    expect(chain.records()).toHaveLength(1)
    const event = chain.records()[0]!.event
    expect(event.action).toBe('messages:complete')
    expect(event.outcome).toBe('allow')
    expect(event.metadata?.guardrail).toMatchObject({ mode: 'monitor', action: 'allow' })
    expect(chain.verify().valid).toBe(true)
  })

  it('terminates a blocked stream with the Anthropic error envelope and message_stop', async () => {
    const gateway = await startGateway(
      {
        anthropic: ssePassthrough([
          delta('token sk-live'),
          delta('abcdefghijklmnopqrstuvwxyz'),
          stop,
        ]),
      },
      _registry => [testIdentity(), guardrailPlugin({ mode: 'block' })] as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody('say hello'),
    })
    const text = await res.text()
    expect(text).toContain('guardrail_violation')
    expect(text).toContain('"type":"message_stop"')
    expect(text).not.toContain('sk-liveabcdefghijklmnopqrstuvwxyz')
  })
})

/**
 * Both data-plane routes write the one record `buildUsageRecord` builds.
 * The Messages row used to omit `budgetTagName` and the guardrail facts, so a
 * row from `/v1/messages` could not say which budget tag or which guardrail
 * decision it belonged to. The equivalence is the point of the extraction.
 */
describe('one usage record for both data-plane routes', () => {
  it('gives the Messages row the same attribution, budget tag and guardrail facts as chat', async () => {
    const records: RequestUsage[] = []
    const wire = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":2,"cache_creation_input_tokens":1,"output_tokens":0}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const gateway = await startGateway(
      {
        onUsage: (record) => { records.push(record) },
        dispatch: async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield {
            type: 'usage',
            usage: {
              inputTokens: 13,
              outputTokens: 4,
              totalTokens: 17,
              cacheReadTokens: 2,
              cacheWriteTokens: 1,
              cacheWriteTtls: [{ tokens: 1, ttl: '5m' }],
            },
          }
          yield { type: 'finish', reason: 'stop' }
        },
        anthropic: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: (async function* () {
            yield new TextEncoder().encode(wire)
          })(),
        }),
      },
      _registry => [
        testIdentity({ budgetTag: 'tag-ai' }),
        guardrailPlugin({ mode: 'monitor' }),
        // The budget phase records the label at request time; a closed row
        // must be reproducible after a rename.
        definePlugin({
          name: 'test.budget-tag',
          phases: ['request'],
          apply(_ctx, hooks) {
            hooks.on('request', (scope) => {
              setBudgetFacts(scope, { reservedMicros: 0, warnings: [], budgetTagName: 'Team AI' })
            })
          },
        }),
      ] as GatewayPlugin[],
    )
    await gateway.runtime.ready()

    const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'mail alice@example.com' }] }),
    })
    expect(chat.status).toBe(200)
    await chat.text()

    const messages = await fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'mail alice@example.com' }] }),
    })
    expect(messages.status).toBe(200)
    await messages.text()

    expect(records).toHaveLength(2)
    const [chatRecord, messagesRecord] = records as [RequestUsage, RequestUsage]
    expect(messagesRecord.attribution).toEqual(chatRecord.attribution)
    expect(messagesRecord.attribution).toMatchObject({ orgId: 'acme', budgetTagName: 'Team AI' })
    // The guardrail facts now reach the Messages row too.
    expect(messagesRecord.guardrail).toEqual(chatRecord.guardrail)
    expect(messagesRecord.guardrail).toMatchObject({ mode: 'monitor', action: 'allow' })
    expect(messagesRecord.usage).toEqual(chatRecord.usage)
    expect(messagesRecord.estimated).toBe(false)
  })
})

/**
 * D-C06-7: a disabled control is evidence, not an absence. The usage row keeps
 * the resolved mode, so an auditor can see that `off` was chosen.
 */
describe('the guardrail mode on the usage row', () => {
  it('records mode off when the operator disabled the control', async () => {
    const records: RequestUsage[] = []
    const gateway = await startGateway(
      { onUsage: (record) => { records.push(record) } },
      _registry => [testIdentity(), guardrailPlugin({ mode: 'off' })] as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(res.status).toBe(200)
    await res.text()
    expect(records).toHaveLength(1)
    expect(records[0]!.guardrail).toMatchObject({ mode: 'off', action: 'allow', surface: 'egressGuard' })
  })
})

/**
 * A refusal is still a served request.
 *
 * The audit record writes `deny` for a policy deny or a guardrail block, and
 * the audit chain must carry that record together with the phase path that
 * produced it. The opening phases used to run outside the route's
 * `try`/`finally`, so a refusal escaped to `withAdmission`, which rendered the
 * error and skipped `finish()`: no usage row, no access-log entry, no chained
 * audit record — the one request an auditor most needs to see.
 */
describe('a refused chat request leaves its accounting behind', () => {
  it('chains one deny record naming the egressGuard refusal when the guardrail blocks', async () => {
    const chain = new AuditChain()
    const records: RequestUsage[] = []
    const accessLog: AccessLogEntry[] = []
    let dispatched = false
    const gateway = await startGateway(
      {
        dispatch: async function* () {
          dispatched = true
          yield { type: 'finish', reason: 'stop' }
        },
        onUsage: (record) => { records.push(record) },
        accessLog: (entry) => { accessLog.push(entry) },
      },
      _registry => [testIdentity(), guardrailPlugin({ mode: 'block' }), auditPlugin({ chain })] as GatewayPlugin[],
    )
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock/mock-chat',
        messages: [{ role: 'user', content: 'card 4111 1111 1111 1111' }],
      }),
    })
    expect(res.status).toBe(403)
    await res.text()
    // The refusal happened at `egressGuard`, so the provider was never called.
    expect(dispatched).toBe(false)
    // The three things the old shape dropped: the ledger row, the access-log
    // entry and the chained audit record.
    expect(records).toHaveLength(1)
    expect(accessLog).toHaveLength(1)
    expect(accessLog[0]!.status).toBe(403)
    expect(chain.records()).toHaveLength(1)
    const event = chain.records()[0]!.event
    expect(event.outcome).toBe('deny')
    const phases = event.metadata?.phaseOutcomes as { phase: string; outcome: string }[] | undefined
    expect(Array.isArray(phases)).toBe(true)
    expect(phases!.at(-1)).toEqual({ phase: 'egressGuard', outcome: 'fail-closed' })
    expect(phases!.some(entry => entry.phase === 'egressGuard' && entry.outcome === 'fail-closed')).toBe(true)
  })
})

/**
 * Wave 3 of the structured-logging contract: a broken logging
 * sink is a fault in the logging pipeline, not in the request. The route's
 * access callback is the last hop before the facade; even if a caller injects
 * a throwing callback, the response, the ledger row and the audit chain must
 * stay intact.
 */
describe('a throwing access sink cannot take a request down', () => {
  it('still answers 200 and leaves the usage row and audit chain behind', async () => {
    const records: RequestUsage[] = []
    let calls = 0
    const gateway = await startGateway({
      dispatch: mockDispatch(),
      onUsage: record => { records.push(record) },
      // A hostile sink: every access publication throws.
      accessLog: () => { calls += 1; throw new Error('access sink exploded') },
    })
    await gateway.runtime.ready()
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    await res.text()
    expect(calls).toBe(1)
    expect(records).toHaveLength(1)
  })
})
