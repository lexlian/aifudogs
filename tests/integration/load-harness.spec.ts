// SPDX-License-Identifier: Apache-2.0
/**
 * The load harness's self-test.
 *
 * This suite needs **no model and no network**: it boots the gateway in-process
 * over a synthetic dispatch, so it runs in CI. It proves two things the real
 * load suite depends on:
 *
 * 1. The aggregator's percentile, reservoir, and summary arithmetic are
 *    correct and deterministic, and its memory stays bounded.
 * 2. `runLoad` observes per-plugin phase latency end to end — a plugin that
 *    awaits 25 ms on `route` shows up as a p90 at or above 20 ms while a
 *    no-op plugin on the same phase stays under 10 ms.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import {
  Context,
  createMemoryErrorSink,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions } from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { apiKeyIdentity } from '@aifudogs/gateway-first-party-plugins'
import type { StreamChunk } from '@aifudogs/gateway-core'
import {
  PhaseAggregator,
  compareToBaseline,
  percentile,
  runLoad,
  writeReport,
} from './load/harness.ts'
import type { LoadConfig, LoadSummary, PhaseStat } from './load/harness.ts'

/** The key the synthetic gateway admits. */
const LOAD_KEY = 'sk-gw-load-test'

/** Wait a little, in milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** A `route` plugin that injects 25 ms of latency. */
function slowRoutePlugin(): ReturnType<typeof definePlugin> {
  return definePlugin({
    name: 'slow',
    phase: 'route',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('route', async () => {
        await sleep(25)
      })
    },
  })
}

/** A `route` plugin that does nothing, as the control. */
function fastRoutePlugin(): ReturnType<typeof definePlugin> {
  return definePlugin({
    name: 'fast',
    phase: 'route',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('route', () => {
        // Intentionally empty: the control arm of the injected-delay proof.
      })
    },
  })
}

/** A dispatch that answers from memory: two deltas, usage, and a finish. */
function syntheticDispatch(): GatewayServerOptions['dispatch'] {
  return async function* dispatch(): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'pong' }
    yield { type: 'text-delta', index: 0, text: '!' }
    // The provider block must be authoritative and positive (AP3).
    yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

interface SyntheticGateway {
  readonly base: string
  readonly aggregator: PhaseAggregator
  dispose(): Promise<void>
}

const running: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

/**
 * Boot the same composition the real load suite uses — identity, the runtime
 * with a `spanSink`, and the HTTP server — over a synthetic dispatch.
 */
async function startSyntheticGateway(): Promise<SyntheticGateway> {
  const aggregator = new PhaseAggregator()
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, {
    errorSink: createMemoryErrorSink(),
    spanSink: span => aggregator.recordSpan(span),
  })
  runtime.use(apiKeyIdentity({
    keys: [{ key: LOAD_KEY, tenant: 'acme', principalId: 'load', roles: ['admin'] }],
  }))
  runtime.use(slowRoutePlugin())
  runtime.use(fastRoutePlugin())
  await runtime.ready()
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry: new ModelRegistry([{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock' }],
    }]),
    dispatch: syntheticDispatch(),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the load self-test server did not bind a port')
  const gateway: SyntheticGateway = {
    base: `http://127.0.0.1:${port}`,
    aggregator,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

describe('the load harness aggregator', () => {
  it('takes the nearest-rank percentile of a sorted copy', () => {
    expect(percentile([], 90)).toBe(0)
    expect(percentile([7], 50)).toBe(7)
    const sample = [10, 1, 5, 2, 8, 3, 9, 4, 7, 6]
    expect(percentile(sample, 0)).toBe(1)
    expect(percentile(sample, 50)).toBe(5)
    expect(percentile(sample, 75)).toBe(8)
    expect(percentile(sample, 90)).toBe(9)
    expect(percentile(sample, 99)).toBe(10)
    expect(percentile(sample, 100)).toBe(10)
    // The input is not reordered by the call.
    expect(sample).toEqual([10, 1, 5, 2, 8, 3, 9, 4, 7, 6])
  })

  it('bounds retained samples after 50k spans', () => {
    const aggregator = new PhaseAggregator(64)
    for (let index = 0; index < 50_000; index += 1) {
      aggregator.recordSpan({
        plugin: `p${index % 3}`,
        phase: 'route',
        durationMs: (index % 17) + 0.5,
        outcome: 'ok',
        at: new Date(0).toISOString(),
      })
    }
    expect(aggregator.rowCount).toBe(3)
    expect(aggregator.retainedSamples).toBeLessThanOrEqual(3 * 64)
    const summary = aggregator.summary()
    expect(summary.phases).toHaveLength(3)
    expect(summary.phases.reduce((total, row) => total + row.count, 0)).toBe(50_000)
    for (const row of summary.phases) expect(row.max).toBeLessThanOrEqual(16.5)
  })

  it('summarizes the same observations deterministically', () => {
    const feed = (aggregator: PhaseAggregator): void => {
      for (let index = 0; index < 500; index += 1) {
        aggregator.recordSpan({
          plugin: `p${index % 5}`,
          phase: 'route',
          durationMs: ((index * 13) % 37) + 0.5,
          outcome: index % 7 === 0 ? 'fail-open' : 'ok',
          at: new Date(0).toISOString(),
        })
        aggregator.recordRequest(((index * 7) % 53) + 1, index % 11 === 0 ? 'validation' : 'completed')
        if (index % 3 === 0) aggregator.recordUsage({ totalTokens: 10 })
      }
    }
    const left = new PhaseAggregator(32)
    const right = new PhaseAggregator(32)
    feed(left)
    feed(right)
    const leftSummary = left.summary()
    const rightSummary = right.summary()
    expect(leftSummary.phases).toEqual(rightSummary.phases)
    expect(leftSummary.requestLatency).toEqual(rightSummary.requestLatency)
    expect(leftSummary.usage).toEqual(rightSummary.usage)
    expect(leftSummary.requests).toBe(500)
    expect(leftSummary.validationFailures).toBe(46)
  })

  it('flags only a proportional and absolute p90 regression', () => {
    const aggregator = new PhaseAggregator(16)
    for (let index = 0; index < 20; index += 1) {
      aggregator.recordSpan({
        plugin: 'slow',
        phase: 'route',
        durationMs: 16,
        outcome: 'ok',
        at: new Date(0).toISOString(),
      })
    }
    const summary = aggregator.summary()
    expect(compareToBaseline(summary, null)).toEqual([])
    expect(compareToBaseline(summary, {})).toEqual([])
    expect(compareToBaseline(summary, { phases: 'nope' })).toEqual([])
    expect(compareToBaseline(summary, { phases: [null, { plugin: 'slow' }] })).toEqual([])
    expect(compareToBaseline(summary, {
      phases: [{ plugin: 'slow', phase: 'route', p90: 10 }],
    })).toHaveLength(1)
    expect(compareToBaseline(summary, {
      phases: [{ plugin: 'slow', phase: 'route', p90: 16 }],
    })).toEqual([])
    expect(compareToBaseline(summary, {
      phases: [{ plugin: 'absent', phase: 'route', p90: 1 }],
    })).toEqual([])
  })

  it('writes the JSON gate and the Markdown table', async () => {
    const aggregator = new PhaseAggregator(16)
    aggregator.recordSpan({
      plugin: 'slow',
      phase: 'route',
      durationMs: 25,
      outcome: 'ok',
      at: new Date(0).toISOString(),
    })
    aggregator.recordRequest(30)
    const summary = aggregator.summary()
    const config: LoadConfig = {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: LOAD_KEY,
      model: 'mock-chat',
      durationMs: 1_000,
      concurrency: 1,
      minRequests: 1,
    }
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-load-'))
    try {
      const paths = await writeReport(summary, config, join(directory, 'nested/load'))
      const parsed = JSON.parse(await readFile(paths.json, 'utf8')) as LoadSummary & { run: { model: string; concurrency: number; requestedDurationMs: number } }
      expect(parsed.phases).toEqual(summary.phases)
      expect(parsed.requestLatency).toEqual(summary.requestLatency)
      expect(parsed.run.model).toBe('mock-chat')
      expect(parsed.run.concurrency).toBe(1)
      expect(parsed.run.requestedDurationMs).toBe(1_000)
      const markdown = await readFile(paths.markdown, 'utf8')
      expect(markdown).toContain('## Totals')
      expect(markdown).toContain('## Request latency')
      expect(markdown).toContain('## Phase timings')
      expect(markdown).toContain('| slow | route | ok | 1 | 0 |')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('the load harness end to end', () => {
  it(
    'detects an injected route-phase regression without a model',
    async () => {
      const gateway = await startSyntheticGateway()
      const config: LoadConfig = {
        baseUrl: gateway.base,
        apiKey: LOAD_KEY,
        model: 'mock-chat',
        durationMs: 30_000,
        concurrency: 4,
        minRequests: 40,
        maxRequests: 40,
        prompt: 'Reply with exactly the word: pong',
      }

      const result = await runLoad(config, gateway.aggregator)
      const summary = gateway.aggregator.summary()
      const row = (plugin: string): PhaseStat | undefined =>
        summary.phases.find(entry => entry.plugin === plugin && entry.phase === 'route' && entry.outcome === 'ok')

      expect(result.requests).toBe(40)
      expect(result.completed).toBe(40)
      expect(result.failed).toBe(0)
      expect(result.validationFailures).toBe(0)
      expect(result.errors).toEqual([])
      expect(summary.completed).toBe(40)
      expect(summary.requests).toBe(40)

      const slow = row('slow')
      const fast = row('fast')
      expect(slow).toBeDefined()
      expect(fast).toBeDefined()
      expect(slow!.p90).toBeGreaterThanOrEqual(20)
      expect(fast!.p90).toBeLessThan(10)
      expect(slow!.p90).toBeGreaterThan(fast!.p90)
      // Both plugins ran on every request, so neither row can be truncated.
      expect(slow!.count).toBe(40)
      expect(fast!.count).toBe(40)
      expect(summary.usage.records).toBe(40)
      expect(summary.usage.totalTokens).toBe(400)
      expect(summary.heapDeltaBytes).toBeLessThan(512 * 1024 * 1024)
    },
    30_000,
  )
})
