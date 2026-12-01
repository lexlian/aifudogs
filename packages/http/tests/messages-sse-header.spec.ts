// SPDX-License-Identifier: Apache-2.0
/**
 * `/v1/messages` claims a relayed stream to intermediaries.
 *
 * The route relays the upstream's response headers verbatim. An upstream that
 * omits `X-Accel-Buffering` used to produce an SSE response the edge could
 * buffer into one lump — the exact failure AP2 forbids. The gateway must inject
 * its own `x-accel-buffering: no` on the `text/event-stream` path (the chat
 * route already does this) while leaving non-SSE responses untouched.
 */

import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions } from '@aifudogs/gateway-http'
/** Every `/v1/*` call carries the test key through `dataPlaneFetch`. */
import { dataPlaneFetch as fetch, entitledRegistry, testIdentity } from './helpers.ts'

const SSE_WIRE = [
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('')

const JSON_WIRE = '{"type":"message","content":[{"type":"text","text":"hello"}]}'

interface RunningGateway {
  readonly base: string
  dispose(): Promise<void>
}

const running: RunningGateway[] = []

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

/** Boot a gateway whose upstream response is supplied by `passthrough`. */
async function startGateway(passthrough: GatewayServerOptions['anthropic']): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of [testIdentity()]) runtime.use(plugin)
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: 'stop' }
    },
    anthropic: passthrough,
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

const messagesBody = JSON.stringify({
  model: 'mock/mock-chat',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }],
})

function post(base: string): Promise<Response> {
  return fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: messagesBody,
  })
}

describe('the Messages route claims its SSE stream (AP2/R11)', () => {
  it('injects x-accel-buffering: no even when the upstream omits it', async () => {
    const gateway = await startGateway(async () => ({
      status: 200,
      // Deliberately no `x-accel-buffering`: the gateway must supply it.
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      body: (async function* () { yield Buffer.from(SSE_WIRE) })(),
    }))

    const res = await post(gateway.base)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(await res.text()).toContain('data: {"type":"message_stop"}')
  })

  it('does not inject the header on a non-SSE upstream response', async () => {
    const gateway = await startGateway(async () => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'x-upstream-id': 'req_1' },
      body: (async function* () { yield Buffer.from(JSON_WIRE) })(),
    }))

    const res = await post(gateway.base)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('x-upstream-id')).toBe('req_1')
    expect(res.headers.get('x-accel-buffering')).toBeNull()
    expect(await res.text()).toBe(JSON_WIRE)
  })
})
