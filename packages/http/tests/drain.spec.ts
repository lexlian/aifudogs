// SPDX-License-Identifier: Apache-2.0
/**
 * Graceful drain.
 *
 * The bug this suite exists for: `/drain` reported `inFlight: 0` whatever the
 * server was serving, so a drain could not wait for the streams it was about
 * to kill. The tests hold a real chat request open on a real listener and
 * assert what an operator can observe — the status snapshot, the metric, and
 * the drain response.
 */

import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { InFlightGate, defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions, UpstreamDispatch } from '@aifudogs/gateway-http'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

interface RunningGateway {
  readonly base: string
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

/** A promise with an exposed resolver. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** A dispatch that signals when it starts and blocks until released. */
function heldDispatch(): { dispatch: UpstreamDispatch; started: Promise<void>; release: () => void } {
  const started = deferred()
  const hold = deferred()
  const dispatch: UpstreamDispatch = async function* (_request: GatewayRequest): AsyncIterable<StreamChunk> {
    started.resolve()
    await hold.promise
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield { type: 'finish', reason: 'stop' }
  }
  return { dispatch, started: started.promise, release: hold.resolve }
}

async function startGateway(
  dispatch: UpstreamDispatch,
  overrides: Partial<GatewayServerOptions> = {},
): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of firstPartyPlugins({ identity: [testIdentity()], registry })) runtime.use(plugin)
  await runtime.ready()
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch,
    heartbeatMs: 10,
    ...overrides,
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

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

const streamBody = JSON.stringify({
  // The provider form: a drain test holds one request open on one pair.
  model: 'mock/mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
})

/** The in-flight count the console's status snapshot reports. */
async function snapshotInFlight(base: string): Promise<number> {
  const res = await globalThis.fetch(`${base}/admin/api/status`)
  const body = await res.json() as { fleet: { inFlight: number } }
  return body.fleet.inFlight
}

/** The in-flight count the Prometheus exposition reports. */
async function metricInFlight(base: string): Promise<number> {
  const res = await globalThis.fetch(`${base}/metrics`)
  const text = await res.text()
  const line = text.split('\n').find(entry => entry.startsWith('gateway_requests_in_flight '))
  if (line === undefined) throw new Error('the metric is missing')
  return Number(line.split(' ')[1])
}

describe('the in-flight gate', () => {
  it('counts admitted requests and releases the waiters at zero', async () => {
    const gate = new InFlightGate()
    gate.enter()
    gate.enter()
    expect(gate.inFlight).toBe(2)

    const wait = gate.waitForIdle(1_000)
    gate.leave()
    expect(gate.inFlight).toBe(1)
    gate.leave()
    await expect(wait).resolves.toMatchObject({ drained: true, inFlight: 0 })
  })

  it('reports the requests still running when the grace window expires', async () => {
    const gate = new InFlightGate()
    gate.enter()
    const result = await gate.waitForIdle(10)
    expect(result.drained).toBe(false)
    expect(result.inFlight).toBe(1)
  })

  it('does not drive the count negative on a stray leave()', () => {
    const gate = new InFlightGate()
    gate.leave()
    expect(gate.inFlight).toBe(0)
  })
})

describe('/drain waits for what it is serving', () => {
  it('reports the real in-flight count and answers once the request settles', async () => {
    const held = heldDispatch()
    const gateway = await startGateway(held.dispatch, { drainGraceMs: 5_000 })

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
    })
    await held.started
    expect(await snapshotInFlight(gateway.base)).toBe(1)
    expect(await metricInFlight(gateway.base)).toBe(1)

    let drained = false
    const drainRequest = fetch(`${gateway.base}/drain`, { method: 'POST' })
      .then(async (res) => {
        drained = true
        return res
      })
    // The drain holds while the stream is open.
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(drained).toBe(false)
    // Readiness flips before the wait, so the balancer stops routing here.
    expect((await globalThis.fetch(`${gateway.base}/readyz`)).status).toBe(503)

    held.release()
    const drainedResponse = await drainRequest
    expect(drainedResponse.status).toBe(200)
    expect(await drainedResponse.json()).toMatchObject({ status: 'drained', inFlight: 0 })
    expect(await response.text()).toContain('hello')
    expect(await snapshotInFlight(gateway.base)).toBe(0)
  })

  it('answers 503 and names the survivors when the grace window expires', async () => {
    const held = heldDispatch()
    const gateway = await startGateway(held.dispatch, { drainGraceMs: 20 })

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
    })
    await held.started

    const drained = await fetch(`${gateway.base}/drain`, { method: 'POST' })
    expect(drained.status).toBe(503)
    expect(await drained.json()).toMatchObject({ status: 'draining', inFlight: 1, graceMs: 20 })

    held.release()
    expect(await response.text()).toContain('hello')
  })

  it('refuses a new data-plane request while draining', async () => {
    const held = heldDispatch()
    const gateway = await startGateway(held.dispatch, { drainGraceMs: 20 })

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
    })
    await held.started
    await fetch(`${gateway.base}/drain`, { method: 'POST' })

    const refused = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
    })
    expect(refused.status).toBe(503)
    const body = await refused.json() as { error: { code: string } }
    expect(body.error.code).toBe('unavailable')

    held.release()
    await response.text()
  })

  it('answers immediately when nothing is in flight', async () => {
    const gateway = await startGateway(async function* () {
      yield { type: 'finish', reason: 'stop' }
    })
    const startedAt = Date.now()
    const res = await fetch(`${gateway.base}/drain`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'drained', inFlight: 0 })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })
})
