// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { RequestUsage, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions } from '@aifudogs/gateway-http'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { MemoryCacheStore } from '@aifudogs/gateway-cache'
import type { ChunkInspector } from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import { CHUNK_BLOCKED_CODE, countedChunkInspectors } from '../src/chunk-surface.ts'
import { GatewayMetrics } from '../src/observability.ts'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/**
 * The `streamChunk` surface's accounting (D-C10-8).
 *
 * `streamChunk` never runs through `GatewayRuntime.run()`, so the runtime's
 * `onPhase` observer cannot count it. Before the wrapper the console's node had
 * a lifetime `entered` of zero and could only ever read "not reported". These
 * tests pin the two facts the node needs — a request reached the surface, and
 * a block refused it — and the two ways a count could be fabricated: a request
 * with no inspector, and a per-delta double count.
 */

const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

const chunk: StreamChunk = { type: 'text-delta', index: 0, text: 'hello' }
const scope = {} as RequestScope

describe('countedChunkInspectors', () => {
  it('counts the request as entered when the route commits to the waterfall', async () => {
    const metrics = new GatewayMetrics()
    const inspector: ChunkInspector = { name: 'pass', inspect: () => ({ action: 'pass' }) }
    const wrapped = countedChunkInspectors(metrics, [inspector])
    // Entered is the phase path's semantics: the request reached the gate, so
    // it counts even before the first verdict comes back.
    expect(metrics.render()).toContain('gateway_phase_entered_total{phase="streamChunk"} 1')
    await wrapped[0]!.inspect(chunk, scope)
    await wrapped[0]!.inspect(chunk, scope)
    expect(metrics.render()).toContain('gateway_phase_entered_total{phase="streamChunk"} 1')
  })

  it('keeps the contributed name and failure policy', () => {
    const metrics = new GatewayMetrics()
    const wrapped = countedChunkInspectors(metrics, [
      { name: 'lenient', policy: 'fail-open', inspect: () => ({ action: 'pass' }) },
    ])
    expect(wrapped[0]!.name).toBe('lenient')
    // Rebuilding `{ name, inspect }` used to drop this, so a `fail-open`
    // inspector ran `fail-closed` on the chat route.
    expect(wrapped[0]!.policy).toBe('fail-open')
  })

  it('counts a block as the surface refusal, exactly once', async () => {
    const metrics = new GatewayMetrics()
    const wrapped = countedChunkInspectors(metrics, [
      { name: 'guard', inspect: () => ({ action: 'block', reason: 'not allowed' }) },
    ])
    // The waterfall stops at the first block; the wrapper must not add one
    // refusal per inspector or per delta.
    await wrapped[0]!.inspect(chunk, scope)
    await wrapped[0]!.inspect(chunk, scope)
    expect(metrics.render()).toContain(
      `gateway_phase_refusal_total{phase="streamChunk",reason="${CHUNK_BLOCKED_CODE}"} 1`,
    )
    expect(metrics.render()).toContain('gateway_phase_entered_total{phase="streamChunk"} 1')
  })

  it('never invents a denominator when nothing is contributed', () => {
    const metrics = new GatewayMetrics()
    expect(countedChunkInspectors(metrics, [])).toEqual([])
    expect(metrics.render()).not.toContain('phase="streamChunk"')
  })

  it('reports the same counts to the catalog telemetry and to /metrics', async () => {
    const metrics = new GatewayMetrics()
    const wrapped = countedChunkInspectors(metrics, [
      { name: 'guard', inspect: () => ({ action: 'block', reason: 'no' }) },
    ])
    await wrapped[0]!.inspect(chunk, scope)
    const snapshot = metrics.telemetrySnapshot(new Date())
    expect(snapshot.phases.streamChunk).toMatchObject({
      entered: 1,
      refused: 1,
      window: { entered: 1, refused: 1 },
    })
  })
})

interface RunningGateway {
  readonly base: string
  readonly calls: { count: number }
  readonly metrics: GatewayMetrics
  readonly usage: RequestUsage[]
  dispose(): Promise<void>
}

const running: RunningGateway[] = []

/** A deterministic completion; the provider call is counted. */
function mockDispatch(calls: { count: number }): GatewayServerOptions['dispatch'] {
  return async function* dispatch(): AsyncIterable<StreamChunk> {
    calls.count++
    for (const text of ['hello', ' ', 'world']) {
      yield { type: 'text-delta', index: 0, text }
    }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

async function startGateway(options: {
  readonly l1?: boolean
  readonly inspectors?: 'default' | 'none' | 'block' | 'throw'
}): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  const calls = { count: 0 }
  const usage: RequestUsage[] = []
  const metrics = new GatewayMetrics()
  const none = options.inspectors === 'none'
  for (const plugin of firstPartyPlugins({
    identity: [testIdentity()],
    registry,
    guardrail: none ? false : undefined,
    toolCalls: none ? false : undefined,
    ...(options.l1 === true
      ? { cacheL1: { store: new MemoryCacheStore({ maxEntries: 20 }), l1: { enabled: true, ttlSeconds: 60 } } }
      : {}),
  })) {
    runtime.use(plugin)
  }
  if (options.inspectors === 'block') {
    runtime.use(definePlugin({
      name: 'blocking-inspector',
      phases: ['streamChunk'],
      onError: 'fail-closed',
      apply(_ctx, hooks) {
        hooks.contributeChunk({ name: 'blocking-inspector', inspect: () => ({ action: 'block', reason: 'blocked by the test' }) })
      },
    }))
  }
  if (options.inspectors === 'throw') {
    runtime.use(definePlugin({
      name: 'throwing-inspector',
      phases: ['streamChunk'],
      onError: 'fail-closed',
      apply(_ctx, hooks) {
        hooks.contributeChunk({
          name: 'throwing-inspector',
          inspect: () => { throw new Error('the inspector exploded') },
        })
      },
    }))
  }
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    metrics,
    dispatch: mockDispatch(calls),
    ...(options.l1 === true ? { cache: { l1: { enabled: true, streaming: true } } } : {}),
    onUsage: record => usage.push(record),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the chunk-surface test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    calls,
    metrics,
    usage,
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

/** One streamed completion. */
function ask(base: string, content: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content }], stream: true }),
  })
}

describe('the streamChunk surface on the request path', () => {
  it('counts a request that ran the waterfall', async () => {
    const gateway = await startGateway({})
    const response = await ask(gateway.base, 'count me')
    expect(response.status).toBe(200)
    await response.text()
    expect(gateway.metrics.render()).toContain('gateway_phase_entered_total{phase="streamChunk"} 1')
    expect(gateway.metrics.render()).not.toContain('gateway_phase_refusal_total{phase="streamChunk"')
  })

  it('counts a block as the surface refusal', async () => {
    const gateway = await startGateway({ inspectors: 'block' })
    const response = await ask(gateway.base, 'block me')
    expect(response.status).toBe(200)
    const body = await response.text()
    // The client still gets the terminal frame; the count names the same code.
    expect(body).toContain(CHUNK_BLOCKED_CODE)
    expect(gateway.metrics.render()).toContain(
      `gateway_phase_refusal_total{phase="streamChunk",reason="${CHUNK_BLOCKED_CODE}"} 1`,
    )
  })

  it('counts a fail-closed throw once, through the policy that contained it', async () => {
    // The wrapper leaves a throw alone: the route's `onFailure` reports it to
    // `pluginFailed()`, which is the one writer of the surface's fault and
    // `fail-closed` refusal. A second count here would double one incident.
    const gateway = await startGateway({ inspectors: 'throw' })
    const response = await ask(gateway.base, 'explode')
    expect(response.status).toBe(200)
    const text = gateway.metrics.render()
    expect(text).toContain('gateway_phase_entered_total{phase="streamChunk"} 1')
    expect(text).toContain('gateway_phase_refusal_total{phase="streamChunk",reason="plugin_failure"} 1')
    expect(text).toContain('gateway_plugin_error_total{phase="streamChunk",plugin="throwing-inspector",policy="fail-closed"} 1')
    // Exactly one refusal total: the block path did not also fire.
    expect(text.match(/gateway_phase_refusal_total\{phase="streamChunk"/g)).toHaveLength(1)
  })

  it('counts a cache replay as a request that reached the surface', async () => {
    // A hit replays the stored chunks and still passes the waterfall, so the
    // guardrail cannot be bypassed — and the node's denominator must say so.
    const gateway = await startGateway({ l1: true })
    await (await ask(gateway.base, 'same prompt')).text()
    await (await ask(gateway.base, 'same prompt')).text()
    expect(gateway.calls.count).toBe(1)
    expect(gateway.metrics.render()).toContain('gateway_phase_entered_total{phase="streamChunk"} 2')
  })

  it('reports nothing when no inspector is contributed', async () => {
    const gateway = await startGateway({ inspectors: 'none' })
    await (await ask(gateway.base, 'unguarded')).text()
    expect(gateway.metrics.render()).not.toContain('phase="streamChunk"')
  })
})
