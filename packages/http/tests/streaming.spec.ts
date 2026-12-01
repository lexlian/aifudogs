import { EventEmitter } from 'node:events'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import {
  Context,
  abortRequest,
  createMemoryErrorSink,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, RequestUsage, RouteDecision, StreamChunk } from '@aifudogs/gateway-core'
import { FAILOVER_ATTEMPTS, GatewayError, hopsOf, renderChunkFrames, terminalChunk } from '@aifudogs/gateway-core'
import { failoverDispatch } from '@aifudogs/gateway-routing'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions, UpstreamDispatch } from '@aifudogs/gateway-http'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { attributeTerminal } from '../src/streaming.ts'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/**
 * On the wire: backpressure, disconnect detection and the usage
 * record, and the synthetic terminal frames.
 *
 * The suite drives a real listener with `fetch` (or a raw paused socket for
 * the backpressure case), so it asserts the properties a client can actually
 * observe, not the internals of a helper.
 */

interface RunningGateway {
  readonly base: string
  readonly usage: RequestUsage[]
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)


async function startGateway(options: {
  dispatch: UpstreamDispatch
  configure?: (runtime: GatewayRuntime) => void
  overrides?: Partial<GatewayServerOptions>
}): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of firstPartyPlugins({ identity: [testIdentity()], registry })) runtime.use(plugin)
  options.configure?.(runtime)
  await runtime.ready()
  const usage: RequestUsage[] = []
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: options.dispatch,
    heartbeatMs: 10,
    onUsage: record => usage.push(record),
    ...options.overrides,
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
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

/** Poll until a predicate holds or the timeout expires. */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const chatBody = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: true })

/** The parsed data frames of an SSE response body. */
function frames(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n\n')
    .filter(frame => frame.startsWith('data: ') && frame !== 'data: [DONE]')
    .map(frame => JSON.parse(frame.slice(6)) as Record<string, unknown>)
}

describe('backpressure', () => {
  it('awaits drain when res.write() returns false', async () => {
    const { writeSSE } = await import('../src/sse.ts')
    let released = false
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      write: () => false,
    })
    const pending = writeSSE(res as never, 'data: x\n\n').then(() => {
      released = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(released).toBe(false)
    res.emit('drain')
    await pending
    expect(released).toBe(true)
  })

  it('stops pulling from a slow client instead of buffering without bound', async () => {
    let produced = 0
    const dispatch: UpstreamDispatch = async function* () {
      for (let index = 0; index < 20_000; index++) {
        produced++
        yield { type: 'text-delta', index: 0, text: `chunk-${index} ` }
      }
      yield { type: 'finish', reason: 'stop' }
    }
    const gateway = await startGateway({ dispatch })

    const paused = new Promise<{ destroy: () => void }>((resolve) => {
      const req = httpRequest(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, (response) => {
        response.pause()
        resolve({ destroy: () => { req.destroy(); response.destroy() } })
      })
      req.end(chatBody)
    })
    const client = await paused
    await new Promise(resolve => setTimeout(resolve, 300))
    const atPause = produced
    client.destroy()
    await new Promise(resolve => setTimeout(resolve, 50))

    // The socket's buffers absorb some frames, but a pipeline that ignored
    // backpressure would have produced all 20,000 in 300 ms.
    expect(atPause).toBeLessThan(5_000)
  })
})

describe('client disconnect and usage', () => {
  it('marks a disconnect aborted, runs the closing phases, and is not guardrail-terminated', async () => {
    let aborted = false
    const closing: string[] = []
    const dispatch: UpstreamDispatch = async function* (_request, _scope, signal) {
      yield { type: 'text-delta', index: 0, text: 'first' }
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('client gone'))
        }, { once: true })
      })
    }
    const gateway = await startGateway({
      dispatch,
      configure: (runtime) => {
        runtime.use(definePlugin({
          name: 'closing-probe',
          phases: ['complete', 'audit'],
          apply(_ctx, hooks) {
            hooks.on('complete', () => { closing.push('complete') })
            hooks.on('audit', () => { closing.push('audit') })
          },
        }))
      },
    })

    const controller = new AbortController()
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
      signal: controller.signal,
    })
    const reader = response.body!.getReader()
    await reader.read()
    controller.abort()
    await reader.cancel().catch(() => {})

    await waitFor(() => gateway.usage.length > 0)
    const record = gateway.usage[0]!
    expect(aborted).toBe(true)
    // The route's finally is what settles the reservation and writes the
    // audit row; the shipped path, not a library helper, is what proves it.
    expect(closing).toEqual(['complete', 'audit'])
    expect(record.aborted).toBe(true)
    expect(record.terminatedByGuardrail).toBe(false)
    expect(record.outcome).toBe('aborted')
  })

  it('runs the closing phases when a guardrail aborts the stream', async () => {
    const closing: string[] = []
    const gateway = await startGateway({
      dispatch: async function* () {
        yield { type: 'text-delta', index: 0, text: 'blocked text' }
        yield { type: 'finish', reason: 'stop' }
      },
      configure: (runtime) => {
        runtime.use(definePlugin({
          name: 'closing-probe',
          phases: ['complete', 'audit'],
          apply(_ctx, hooks) {
            hooks.on('complete', () => { closing.push('complete') })
            hooks.on('audit', () => { closing.push('audit') })
          },
        }))
        runtime.use(definePlugin({
          name: 'blocking-inspector',
          phases: ['streamChunk'],
          onError: 'fail-closed',
          apply(_ctx, hooks) {
            hooks.contributeChunk({
              name: 'blocking-inspector',
              inspect: () => ({ action: 'block', reason: 'blocked by the test' }),
            })
          },
        }))
      },
    })

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    await response.text()

    await waitFor(() => gateway.usage.length > 0)
    expect(closing).toEqual(['complete', 'audit'])
    expect(gateway.usage[0]?.terminatedByGuardrail).toBe(true)
  })

  it('records the provider usage block, not a re-count (AP3)', async () => {
    const gateway = await startGateway({
      dispatch: async function* () {
        yield { type: 'text-delta', index: 0, text: 'hello' }
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    await waitFor(() => gateway.usage.length > 0)
    expect(gateway.usage[0]).toMatchObject({
      requestId: expect.any(String),
      tenant: 'acme',
      // The served model, not the address the caller sent.
      model: 'mock-chat',
      usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
      estimated: false,
      aborted: false,
      terminatedByGuardrail: false,
    })
  })

  it('records usage that arrives after the finish frame without flagging it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const gateway = await startGateway({
        dispatch: async function* () {
          yield { type: 'text-delta', index: 0, text: 'hello' }
          // The OpenAI wire order: finish_reason first, the usage-only chunk
          // after it. The gateway must deliver and bill it, not log a
          // violation on every request.
          yield { type: 'finish', reason: 'stop' }
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }
        },
      })
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chatBody,
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toContain('"total_tokens":6')
      expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true)

      await waitFor(() => gateway.usage.length > 0)
      expect(gateway.usage[0]).toMatchObject({
        usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
        estimated: false,
      })

      const flagged = error.mock.calls.filter(call => String(call[0]).includes('usage_after_finish'))
      expect(flagged).toEqual([])
    } finally {
      error.mockRestore()
    }
  })

  it('marks a missing provider usage block estimated', async () => {
    const gateway = await startGateway({
      dispatch: async function* () {
        yield { type: 'text-delta', index: 0, text: 'hello' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    await waitFor(() => gateway.usage.length > 0)
    expect(gateway.usage[0]).toMatchObject({ estimated: true, aborted: false })
  })
})

describe('synthetic terminal frames', () => {
  it('ends a guardrail abort with a structured frame', async () => {
    const dispatch: UpstreamDispatch = async function* (_request, _scope, signal) {
      yield { type: 'text-delta', index: 0, text: 'unsafe' }
      if (signal?.aborted === true) throw new Error('aborted')
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    const gateway = await startGateway({
      dispatch,
      configure: (runtime) => {
        runtime.use(definePlugin({
          name: 'guardrail',
          phase: 'streamChunk',
          apply(_ctx, hooks) {
            hooks.contributeChunk({
              name: 'guardrail',
              inspect(chunk, scope) {
                if (chunk.type === 'text-delta') abortRequest(scope, 'guardrail')
                return { action: 'pass' }
              },
            })
          },
        }))
      },
    })

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    const text = await response.text()
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true)
    const body = frames(text).at(-1) as { error?: unknown }
    // A guardrail ending keeps the frame it always had: it is not an upstream
    // failure, so it names no attempted pairs.
    expect(body.error).toEqual({
      code: 'guardrail_terminated',
      message: 'the request was terminated by a guardrail',
    })

    await waitFor(() => gateway.usage.length > 0)
    expect(gateway.usage[0]).toMatchObject({
      aborted: true,
      terminatedByGuardrail: true,
      outcome: 'guardrail',
    })
  })

  it('ends a mid-stream upstream failure with an error frame', async () => {
    const gateway = await startGateway({
      dispatch: async function* () {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        throw new Error('upstream exploded')
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    const text = await response.text()
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true)
    const body = frames(text).at(-1) as { error?: { code: string; message: string } }
    expect(body.error?.code).toBe('upstream_error')
    expect(body.error?.message).toContain('upstream exploded')
    await waitFor(() => gateway.usage.length > 0)
    expect(gateway.usage[0]?.outcome).toBe('error')
  })

  it('ends a blocked chunk with a content_blocked frame', async () => {
    const gateway = await startGateway({
      dispatch: async function* () {
        yield { type: 'text-delta', index: 0, text: 'secret' }
        yield { type: 'finish', reason: 'stop' }
      },
      configure: (runtime) => {
        runtime.use(definePlugin({
          name: 'moderator',
          phase: 'streamChunk',
          apply(_ctx, hooks) {
            hooks.contributeChunk({
              name: 'moderator',
              inspect(chunk) {
                return chunk.type === 'text-delta'
                  ? { action: 'block', reason: 'policy violation' }
                  : { action: 'pass' }
              },
            })
          },
        }))
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    const text = await response.text()
    const body = frames(text).at(-1) as { error?: { code: string } }
    expect(body.error?.code).toBe('content_blocked')
    await waitFor(() => gateway.usage.length > 0)
    expect(gateway.usage[0]?.terminatedByGuardrail).toBe(true)
  })
})

// Keep the scope type meaningful for the plugin's inspector signature.
export type { RequestScope }
export type { StreamChunk, GatewayRequest }

describe('terminal-frame attribution and the fallback header (virtual models v3 §5.3/§5.6)', () => {
  it('names the requested address, the attempted pairs and the failure class', async () => {
    const attempts: unknown[] = []
    const gateway = await startGateway({
      dispatch: async function* (request) {
        // The composition root installs the walk's array; this test plays the
        // walk and records the candidate it gives up on before throwing.
        request.metadata.set(FAILOVER_ATTEMPTS, attempts)
        yield { type: 'text-delta', index: 0, text: 'partial' }
        attempts.push({ provider: 'mock', model: 'mock-chat', outcome: 'error', errorCode: 'server' })
        throw new GatewayError('upstream_error', 'the upstream exploded', { class: 'server' })
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    const text = await response.text()
    const body = frames(text).at(-1) as { model?: string; error?: Record<string, unknown> }
    // The served model stays exactly where it was; the request's own facts are
    // additive keys inside `error`.
    expect(body.model).toBe('mock-chat')
    expect(body.error).toEqual({
      code: 'upstream_error',
      message: 'the upstream exploded',
      requested_model: 'mock/mock-chat',
      attempts: [{ provider: 'mock', model: 'mock-chat' }],
      failure_class: 'server',
    })
  })

  it('completes a provider-converted terminal chunk with the request facts', async () => {
    // The adapter yields the terminal itself (it knows the class, not the
    // requested address) and the walk has not recorded the attempt yet.
    const gateway = await startGateway({
      dispatch: async function* () {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield {
          type: 'finish',
          reason: 'error',
          error: { code: 'upstream_error', message: 'the upstream reset the connection', failureClass: 'transport' },
        }
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    const body = frames(await response.text()).at(-1) as { error?: Record<string, unknown> }
    expect(body.error).toEqual({
      code: 'upstream_error',
      message: 'the upstream reset the connection',
      requested_model: 'mock/mock-chat',
      // The pair now streaming is the attempt that failed: the walk records it
      // after the stream ends, which is after this frame was written.
      attempts: [{ provider: 'mock', model: 'mock-chat' }],
      failure_class: 'transport',
    })
  })

  it('counts one hop for one failed candidate and a served one', async () => {
    const attempts: unknown[] = []
    const gateway = await startGateway({
      dispatch: async function* (request) {
        request.metadata.set(FAILOVER_ATTEMPTS, attempts)
        // Two attempts were made; one failed before this one began serving.
        attempts.push({ provider: 'other', model: 'mock-chat', outcome: 'error', errorCode: 'server' })
        yield { type: 'text-delta', index: 0, text: 'second' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    await response.text()
    // Hops taken: attempts made (2) minus the one that served (1). A candidate
    // index would have said the same here, which is why the next case pins the
    // definition rather than the number.
    expect(response.headers.get('x-gateway-fallback-count')).toBe('1')
    expect(response.headers.get('x-gateway-model-resolved')).toBe('mock-chat')
  })

  it('counts no hops when the first candidate serves', async () => {
    const attempts: unknown[] = []
    const gateway = await startGateway({
      dispatch: async function* (request) {
        request.metadata.set(FAILOVER_ATTEMPTS, attempts)
        attempts.push({ provider: 'mock', model: 'mock-chat', outcome: 'ok' })
        yield { type: 'text-delta', index: 0, text: 'first' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    await response.text()
    expect(response.headers.get('x-gateway-fallback-count')).toBe('0')
  })

  it('defines the header as attempts made minus the attempt that served', () => {
    // The rule is core's `hopsOf`, shared with the ledger. The header
    // measures hops, not attempts, and 0 is clamped for the empty walk.
    const attempt = (outcome: 'error' | 'ok' | 'cancelled') => ({ model: 'm', provider: 'p', outcome })
    expect(hopsOf([attempt('error'), attempt('ok')])).toBe(1)
    expect(hopsOf([attempt('error'), attempt('error'), attempt('ok')])).toBe(2)
    expect(hopsOf([attempt('ok')])).toBe(0)
    expect(hopsOf([])).toBe(0)
    expect(hopsOf(undefined)).toBe(0)
  })

  it('byte-compares a terminal frame built from real failoverDispatch attempts (byte-parity gate)', async () => {
    // The attempts come from the real walk, not hand-written fixtures. This
    // pins every other field of the terminal frame while the hop rule moves.
    const candidates: RouteDecision[] = [
      { model: 'first', provider: 'one' },
      { model: 'second', provider: 'two' },
    ]
    type Collected = { model: string; provider: string; outcome: 'ok' | 'error' | 'cancelled'; errorCode?: string }
    const attempts: Collected[] = []
    for await (const _chunk of failoverDispatch(candidates, candidate => (async function* () {
      if (candidate.model === 'first') throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
      yield { type: 'finish', reason: 'stop' } as const
    })(), { onAttempt: attempt => attempts.push(attempt) })) { /* drain the walk */ }

    expect(attempts.map(attempt => attempt.outcome)).toEqual(['error', 'ok'])
    const request: GatewayRequest = {
      requestId: 'req_1',
      model: 'mock/mock-chat',
      messages: [],
      stream: true,
      metadata: new Map([[FAILOVER_ATTEMPTS, attempts]]),
      route: { model: 'second', provider: 'two', reason: 'failover' },
    }
    const terminal = terminalChunk('error', {
      error: { code: 'upstream_error', message: 'the upstream stream failed' },
    })
    const { frames: rendered } = renderChunkFrames(attributeTerminal(terminal, request), request, 0)
    // Fixed `created` (0) makes the byte comparison exact. The requested
    // address, attempted pairs, failure class and hop count are all present.
    expect(rendered.map(frame => frame.text).join('')).toBe(
      'data: {"id":"chatcmpl-req_1","object":"chat.completion.chunk","created":0,"model":"second",'
      + '"error":{"code":"upstream_error","message":"the upstream stream failed",'
      + '"requested_model":"mock/mock-chat","attempts":[{"provider":"one","model":"first"},'
      + '{"provider":"two","model":"second"}],"failure_class":"server"},"choices":[]}\n\n',
    )
  })

  it('leaves a cancelled ending exactly as it was', () => {
    const cancelled: StreamChunk = {
      type: 'finish',
      reason: 'cancelled',
      error: { code: 'request_aborted', message: 'the client disconnected' },
    }
    // A client abort and a guardrail termination are not upstream failures, so
    // the attribution never touches them.
    expect(attributeTerminal(cancelled, { requestId: 'req_1', model: 'mock/mock-chat', messages: [], stream: true, metadata: new Map() })).toBe(cancelled)
  })
})
