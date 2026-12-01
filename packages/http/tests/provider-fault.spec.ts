// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, RequestUsage, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer, GatewayMetrics } from '@aifudogs/gateway-http'
import type { UpstreamDispatch } from '@aifudogs/gateway-http'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/**
 * A converted mid-stream upstream fault is counted.
 *
 * The OpenAI-compatible adapter turns a fault after the first chunk into a
 * terminal `error` chunk and returns normally, so the handler's catch blocks
 * never see it. This suite drives that exact shape: the client must still get
 * the structured terminal frame, the usage record must say `error`, and
 * `gateway_provider_error_total{provider,code}` must move — once.
 */

interface RunningGateway {
  readonly base: string
  readonly metrics: GatewayMetrics
  readonly usage: RequestUsage[]
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

async function start(dispatch: UpstreamDispatch): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of firstPartyPlugins({ identity: [testIdentity()], registry })) runtime.use(plugin)
  const metrics = new GatewayMetrics()
  const usage: RequestUsage[] = []
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    metrics,
    dispatch,
    onUsage: record => usage.push(record),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the fault test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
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

const streamBody = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: true })
const bufferedBody = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] })

/** Poll until a predicate holds or the timeout expires. */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The parsed data frames of an SSE body. */
function frames(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n\n')
    .filter(frame => frame.startsWith('data: ') && frame !== 'data: [DONE]')
    .map(frame => JSON.parse(frame.slice(6)) as Record<string, unknown>)
}

/** The converted-fault dispatch: one chunk, then a terminal error chunk. */
function faultAfterFirstChunk(): UpstreamDispatch {
  return async function* (_request: GatewayRequest, _scope: RequestScope): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'partial' }
    yield {
      type: 'finish',
      reason: 'error',
      error: { code: 'upstream_error', message: 'the upstream stream failed' },
    }
  }
}

describe('a converted mid-stream fault', () => {
  it('increments the provider-error counter once and still ends the stream', async () => {
    const gateway = await start(faultAfterFirstChunk())
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true)
    const terminal = frames(text).at(-1) as { error?: { code: string; message: string } }
    expect(terminal.error?.code).toBe('upstream_error')
    expect(terminal.error?.message).toContain('the upstream stream failed')

    // The counter is the surface the bug report said stayed silent.
    expect(gateway.metrics.render()).toContain(
      'gateway_provider_error_total{code="upstream_error",provider="mock"} 1',
    )

    await waitFor(() => gateway.usage.length > 0)
    // The record and the counter now agree about the same request.
    expect(gateway.usage[0]?.outcome).toBe('error')
  })

  it('counts once when the terminal chunk is followed by a throw', async () => {
    const gateway = await start(async function* () {
      yield { type: 'text-delta', index: 0, text: 'partial' } as StreamChunk
      yield {
        type: 'finish',
        reason: 'error',
        error: { code: 'upstream_error', message: 'the upstream stream failed' },
      } as StreamChunk
      throw new Error('the socket died after the terminal frame')
    })
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
    })
    const text = await res.text()
    // The catch path writes its own terminal frame; it must not double-count.
    expect(frames(text).at(-1)).toMatchObject({ error: { code: 'upstream_error' } })
    expect(gateway.metrics.render()).toContain(
      'gateway_provider_error_total{code="upstream_error",provider="mock"} 1',
    )
    expect(gateway.metrics.render()).not.toContain('gateway_provider_error_total{code="upstream_error",provider="mock"} 2')
  })

  it('counts a converted fault on the buffered path too', async () => {
    const gateway = await start(faultAfterFirstChunk())
    const res = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bufferedBody,
    })
    // The buffered path already reports the failure as a 502; it must also
    // count it, so the metric does not depend on `stream: true`.
    expect(res.status).toBe(502)
    expect(gateway.metrics.render()).toContain(
      'gateway_provider_error_total{code="upstream_error",provider="mock"} 1',
    )
  })
})
