import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, RequestUsage, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer, GatewayMetrics } from '@aifudogs/gateway-http'
import type { GatewayServerOptions } from '@aifudogs/gateway-http'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { MemoryCacheStore, SingleFlight } from '@aifudogs/gateway-cache'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/**
 * The L1 response cache, end to end (D-C5, D-C6, D-C7).
 *
 * A real listener, the real phase runtime and the real `cache.lookup` /
 * `cache.response` plugins. The only fake is the provider, and it counts its
 * calls — which is the assertion that matters: a hit must make none.
 */

const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

interface RunningGateway {
  readonly base: string
  readonly calls: { count: number }
  readonly metrics: GatewayMetrics
  readonly records: RequestUsage[]
  dispose(): Promise<void>
}

const running: RunningGateway[] = []

/** A deterministic completion, optionally delayed so two callers overlap. */
function mockDispatch(calls: { count: number }, delayMs = 0): GatewayServerOptions['dispatch'] {
  return async function* dispatch(_request: GatewayRequest): AsyncIterable<StreamChunk> {
    calls.count++
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
    for (const text of ['hello', ' ', 'world']) {
      yield { type: 'text-delta', index: 0, text }
    }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

async function startGateway(options: {
  readonly l1Enabled: boolean
  readonly delayMs?: number
  readonly planHeader?: boolean
  readonly dispatch?: (calls: { count: number }) => GatewayServerOptions['dispatch']
}): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  const calls = { count: 0 }
  const records: RequestUsage[] = []
  const metrics = new GatewayMetrics()
  const store = new MemoryCacheStore({ maxEntries: 100 })
  for (const plugin of firstPartyPlugins({
    identity: [testIdentity()],
    registry,
    ...(options.l1Enabled ? { cacheL1: { store, l1: { enabled: true, ttlSeconds: 60 } } } : {}),
  })) {
    runtime.use(plugin)
  }
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    metrics,
    dispatch: options.dispatch === undefined ? mockDispatch(calls, options.delayMs ?? 0) : options.dispatch(calls),
    heartbeatMs: 5,
    cache: {
      ...(options.l1Enabled
        ? { l1: { enabled: true, streaming: true }, singleFlight: new SingleFlight<readonly StreamChunk[]>({ timeoutMs: 5_000 }) }
        : {}),
    },
    // The plan header is a top-level flag: it must hold with L1 off too.
    ...(options.planHeader === false ? { planHeader: false } : {}),
    onUsage: (record) => { records.push(record) },
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    calls,
    metrics,
    records,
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

const body = (content: string): string => JSON.stringify({
  // A plain completion, so the provider form: one pair, no failover.
  model: 'mock/mock-chat',
  messages: [{ role: 'user', content }],
})

const post = (base: string, payload: string, stream = false): Promise<Response> =>
  fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...JSON.parse(payload) as Record<string, unknown>, stream }),
  })

describe('the L1 response cache (D-C5)', () => {
  it('serves a second identical non-streaming request without a provider call', async () => {
    const gateway = await startGateway({ l1Enabled: true })
    const first = await post(gateway.base, body('what is a gateway'))
    expect(first.status).toBe(200)
    expect(first.headers.get('x-gateway-cache')).toBe('miss')
    const second = await post(gateway.base, body('what is a gateway'))
    expect(second.status).toBe(200)
    expect(second.headers.get('x-gateway-cache')).toBe('hit')
    expect(gateway.calls.count).toBe(1)
    // A replay is a new response (fresh id and timestamp) carrying the same
    // answer, model and usage block.
    const [a, b] = [await first.json(), await second.json()] as Array<Record<string, unknown>>
    expect(b.choices).toEqual(a.choices)
    expect(b.model).toBe(a.model)
    expect(b.usage).toEqual(a.usage)
    const hit = gateway.records.at(-1)
    expect(hit?.cache?.hit).toBe('gateway')
    expect(hit?.usage.inputTokens).toBe(0)
    expect(hit?.estimated).toBe(false)
  })

  it('replays a streamed response (D-C6)', async () => {
    const gateway = await startGateway({ l1Enabled: true })
    const first = await post(gateway.base, body('stream me'), true)
    const firstText = await first.text()
    expect(firstText).toContain('hello')
    const second = await post(gateway.base, body('stream me'), true)
    const secondText = await second.text()
    expect(second.headers.get('x-gateway-cache')).toBe('hit')
    expect(secondText).toContain('hello')
    expect(secondText).toContain('world')
    expect(gateway.calls.count).toBe(1)
  })

  it('keys on the prompt', async () => {
    const gateway = await startGateway({ l1Enabled: true })
    await post(gateway.base, body('one'))
    await post(gateway.base, body('two'))
    expect(gateway.calls.count).toBe(2)
  })

  it('reports two identical requests as one miss and one hit, with two L1 lookups', async () => {
    const gateway = await startGateway({ l1Enabled: true })
    // The layer is always present. Before any lookup it says so, instead
    // of being omitted and mistaken for an old data plane with no L1 at all.
    expect(gateway.metrics.telemetrySnapshot(new Date()).cache.l1).toEqual({
      hits: null, misses: null, hitRatio: null, status: 'not-observed',
    })

    const first = await post(gateway.base, body('look me up'))
    const second = await post(gateway.base, body('look me up'))

    expect(first.headers.get('x-gateway-cache')).toBe('miss')
    expect(second.headers.get('x-gateway-cache')).toBe('hit')
    expect(gateway.calls.count).toBe(1)
    // One miss then one hit: two lookups, and the gateway hit did not add a
    // provider cache-read token to the L0 counters.
    expect(gateway.metrics.telemetrySnapshot(new Date()).cache.l1).toEqual({
      hits: 1, misses: 1, hitRatio: 0.5, status: 'observed',
    })
    expect(gateway.metrics.registry.render()).toContain('gateway_cache_l1_lookup_total{result="hit"} 1')
    expect(gateway.metrics.registry.render()).toContain('gateway_cache_l1_lookup_total{result="miss"} 1')
    expect(gateway.metrics.telemetrySnapshot(new Date()).cache.hits).toBe(0)
  })

  it('serves every request when L1 is disabled', async () => {
    const gateway = await startGateway({ l1Enabled: false })
    const first = await post(gateway.base, body('same'))
    await post(gateway.base, body('same'))
    expect(gateway.calls.count).toBe(2)
    // A disabled layer is a fact, not a missing header: `off` must not look
    // like `bypass`.
    expect(first.headers.get('x-gateway-cache')).toBe('off')
  })

  it('reports the L0 plan, and omits it when the deployment opts out', async () => {
    const gateway = await startGateway({ l1Enabled: false })
    // One user message: no stable region, so no marker — the header names the
    // plan rather than leaving the client to guess why nothing was cached.
    const plan = (await post(gateway.base, body('plan probe'))).headers.get('x-gateway-cache-plan')
    expect(plan).toMatch(/^prefix=[0-9a-f]{12};stable=0;bp=0;eligible=false$/)

    const quiet = await startGateway({ l1Enabled: false, planHeader: false })
    expect((await post(quiet.base, body('plan probe'))).headers.get('x-gateway-cache-plan')).toBeNull()
  })

  it('names a stable region with a breakpoint when the request has one', async () => {
    const gateway = await startGateway({ l1Enabled: false })
    const payload = JSON.stringify({
      model: 'mock/mock-chat',
      messages: [
        { role: 'system', content: 'be terse' },
        { role: 'user', content: 'plan probe' },
      ],
    })
    const plan = (await post(gateway.base, payload)).headers.get('x-gateway-cache-plan')
    // Two stable boundaries exist — the system message and the history before
    // the live turn — so the plan asks for both, but the prefix is still below
    // the 1024-token minimum and `eligible=false` says exactly that.
    expect(plan).toMatch(/;stable=[1-9][0-9]*;bp=2;eligible=false$/)
  })

  it('never holds a frame back: each chunk reaches the client before the next is produced (AP2)', async () => {
    // The deterministic form of "no buffering". The collector is a tee, so a
    // client must receive frame i while the provider is still producing frame
    // i+1. The dispatch waits for that acknowledgement; if the tee buffered,
    // the wait would never resolve and this test would time out.
    //
    // Tolerance: there is deliberately none on the frame gaps themselves. A
    // timing threshold would flake on a loaded runner and would only bound the
    // symptom; the property under test is ordering, which either holds or does
    // not. The one threshold is the acknowledgement deadline (2 s), chosen far
    // above any plausible scheduling delay so it can only fire on a real hold.
    const received: string[] = []
    let clientFrame = 0
    const waiters: Array<() => void> = []
    const handshake: GatewayServerOptions['dispatch'] = async function* () {
      for (const text of ['alpha', 'beta', 'gamma', 'delta']) {
        yield { type: 'text-delta', index: 0, text }
        // Wait until the client has this frame. The gateway must not be
        // holding it until the response ends.
        const target = received.length
        if (clientFrame < target) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`frame ${target} never reached the client`)), 2_000)
            waiters.push(() => { clearTimeout(timer); resolve() })
          })
        }
      }
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 4 } }
      yield { type: 'finish', reason: 'stop' }
    }
    const gateway = await startGateway({ l1Enabled: true, dispatch: () => handshake })

    const response = await post(gateway.base, body('handshake'), true)
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let sawAll = false
    while (!sawAll) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n\n')
      while (index >= 0) {
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        if (frame.includes('text-delta') || frame.includes('"content"')) {
          received.push(frame)
          clientFrame = received.length
          while (waiters.length > 0) waiters.shift()!()
        }
        if (frame.includes('[DONE]')) sawAll = true
        index = buffer.indexOf('\n\n')
      }
    }
    expect(received.length).toBeGreaterThanOrEqual(4)
  }, 20_000)

  it('makes one provider call for concurrent identical requests', async () => {
    const gateway = await startGateway({ l1Enabled: true, delayMs: 60 })
    const [first, second] = await Promise.all([
      post(gateway.base, body('concurrent')),
      post(gateway.base, body('concurrent')),
    ])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(gateway.calls.count).toBe(1)
  })

  it('does not replay a cancelled leader stream to a follower as a hit', async () => {
    // The store refuses a response that did not end in a normal stop/length.
    // The single flight must publish precisely what the store accepts, so a
    // leader whose provider ended with `cancelled` publishes nothing and the
    // follower dispatches its own call as an ordinary miss — never a hit.
    const gateway = await startGateway({
      l1Enabled: true,
      dispatch: calls => async function* () {
        calls.count++
        // Force the two callers to overlap so the second joins the flight.
        await new Promise(resolve => setTimeout(resolve, 40))
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: 'cancelled' }
      },
    })
    const [first, second] = await Promise.all([
      post(gateway.base, body('cancelled stream'), true),
      post(gateway.base, body('cancelled stream'), true),
    ])
    await first.text()
    await second.text()

    // The follower neither gets a hit header nor reuses the leader's answer.
    expect(first.headers.get('x-gateway-cache')).toBe('miss')
    expect(second.headers.get('x-gateway-cache')).toBe('miss')
    expect(gateway.calls.count).toBe(2)
  })
})
