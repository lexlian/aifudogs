// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, definePlugin, GatewayRuntime, setCompressionFacts } from '@aifudogs/gateway-plugin'
import { defineGatewayServer, GatewayMetrics } from '@aifudogs/gateway-http'
import type { AccessLogEntry } from '@aifudogs/gateway-http'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/**
 * Observability: the access log carries per-phase
 * latency, and `/metrics` exposes the runtime counters.
 */

const running: Array<{ dispose(): Promise<void> }> = []
/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)


afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

async function start(options: { compress?: boolean } = {}): Promise<{ base: string; entries: AccessLogEntry[]; phases: string[] }> {
  const entries: AccessLogEntry[] = []
  const phases: string[] = []
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const metrics = new GatewayMetrics()
  const runtime = new GatewayRuntime(ctx, {
    errorSink: createMemoryErrorSink(),
    // D-C10-8: the phase-entry denominator is injected by the composition root.
    onPhase: (phase) => {
      // The composition root counts auth at admission so refusals are
      // included; mirror that here rather than counting the phase twice.
      if (phase !== 'auth') metrics.phaseEntered(phase)
      phases.push(phase)
    },
    // The production composition
    // root wires the phase span to both the exporter and the histogram; this
    // helper mirrors that seam.
    spanSink: span => metrics.observedPhase(span.phase, span.outcome, span.durationMs, span.requestId),
  })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of firstPartyPlugins({ identity: [testIdentity()], registry })) runtime.use(plugin)
  runtime.use(definePlugin({
    name: 'obs',
    phase: 'route',
    apply(_ctx, hooks) {
      hooks.on('route', () => { /* a phase contribution to measure */ })
    },
  }))
  if (options.compress === true) {
    // A minimal prober on the `compress` seam: it writes the same scope fact
    // the real `compression.extractive` producer writes, so the settled row —
    // and therefore the metrics — see a real producer on this request.
    runtime.use(definePlugin({
      name: 'test-compress',
      phase: 'compress',
      apply(_ctx, hooks) {
        hooks.on('compress', (scope) => {
          setCompressionFacts(scope, {
            applied: true,
            stage: 'extractive',
            tokensBefore: 100,
            tokensAfter: 60,
          })
        })
      },
    }))
  }
  await runtime.ready()
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    metrics,
    dispatch: async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: 'stop' }
    },
    accessLog: entry => entries.push(entry),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the server did not bind a port')
  running.push({
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  })
  return { base: `http://127.0.0.1:${port}`, entries, phases }
}

describe('observability', () => {
  it('emits one access-log entry with per-phase latency', async () => {
    const { base, entries } = await start()
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'obs-1' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      requestId: 'obs-1',
      tenant: 'acme',
      route: 'chat.completions',
      // The access log names what the caller asked for — the address, not the
      // served model.
      model: 'mock/mock-chat',
      status: 200,
      aborted: false,
    })
    expect(entries[0]!.phases).toContainEqual(expect.objectContaining({ plugin: 'obs', phase: 'route', outcome: 'ok' }))
  })

  it('runs auth, request and authorize in order, and never classifies the model list', async () => {
    const { base, phases } = await start()
    // The model list runs `authorize` only: it has no body to classify, so it
    // must not enter the `request` gate.
    const list = await fetch(`${base}/v1/models`)
    expect(list.status).toBe(200)
    await list.text()
    const listPhases = [...phases]
    expect(listPhases).toEqual(['auth', 'authorize'])

    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    expect(chat.status).toBe(200)
    await chat.text()
    // Admission first, then the scope-bound order the invariants derive. This
    // fixture composes no upstream plugin (the real `serve` adds
    // `upstream.registry`), so the opening run ends at `route`. The egress
    // guard now runs between `authorize` and `budget`, so it precedes
    // `cacheLookup` and `route`.
    expect(phases.slice(listPhases.length)).toEqual([
      'auth', 'request', 'authorize', 'egressGuard', 'cacheLookup', 'route',
    ])

    const text = await (await fetch(`${base}/metrics`)).text()
    expect(text).toContain('gateway_phase_entered_total{phase="auth"} 2')
    expect(text).toContain('gateway_phase_entered_total{phase="request"} 1')
    expect(text).toContain('gateway_phase_entered_total{phase="authorize"} 2')
  })

  it('exposes the counters at /metrics', async () => {
    const { base } = await start()
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    // Consume the body so the response is settled before the counters are read.
    await chat.text()
    const metrics = await fetch(`${base}/metrics`)
    expect(metrics.status).toBe(200)
    expect(metrics.headers.get('content-type')).toContain('text/plain')
    const text = await metrics.text()
    // The design's names, not the earlier counters.
    expect(text).toContain('gateway_requests_in_flight 0')
    expect(text).toContain('gateway_conversations_total{outcome="completed",route="chat.completions"} 1')
    // The settled request leaves a
    // per-phase latency series keyed by phase and outcome.
    expect(text).toContain('gateway_phase_latency_ms_count{phase="route"')
    expect(text).toContain('gateway_phase_latency_ms_count{phase="authorize"')
    // A plugin that never failed has no series to report — a zero would claim
    // it was measured.
    expect(text).not.toContain('gateway_plugin_error_total')
    expect(text).not.toContain('gateway_plugin_degraded_allowed_total')
  })

  it('does not fabricate a compression series when no compressor ran', async () => {
    const { base } = await start()
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    await chat.text()
    const text = await (await fetch(`${base}/metrics`)).text()
    // No producer on the request path: the families stay unobserved.
    expect(text).not.toContain('gateway_compression_total{')
    expect(text).not.toContain('gateway_compression_tokens_total{')
  })

  it('exposes the compression counters from the settled record at /metrics', async () => {
    const { base } = await start({ compress: true })
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    await chat.text()
    const text = await (await fetch(`${base}/metrics`)).text()
    // The compressor's scope fact reaches the settled row, and the row feeds
    // both counters: one outcome and the two token sides are real observations.
    expect(text).toContain('gateway_compression_total{outcome="applied"} 1')
    expect(text).toContain('gateway_compression_tokens_total{side="before"} 100')
    expect(text).toContain('gateway_compression_tokens_total{side="after"} 60')
  })
})
