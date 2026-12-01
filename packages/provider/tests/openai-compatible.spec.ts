import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createStaticCredentialResolver, GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { createOpenAICompatibleDispatch, listProviderModels, mapUsage } from '@aifudogs/gateway-provider'
import type { SSEEvent } from '@aifudogs/gateway-provider'

/**
 * The OpenAI-compatible adapter, against a stand-in provider that speaks the
 * wire shape a real one does. The local-LLM integration suite proves the
 * adapter against a real model server; this suite proves the mapping rules
 * deterministically.
 */

const gateways: Server[] = []

/** Boot a stand-in provider whose response the test supplies. */
async function provider(
  respond: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => respond(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  gateways.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}/v1`
}

afterEach(async () => {
  while (gateways.length > 0) {
    const server = gateways.pop()!
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

/** Emit one SSE frame. */
function frame(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

/** The canonical request the adapter is given. */
const request: GatewayRequest = {
  requestId: 'req_1',
  model: 'local-model',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  metadata: new Map(),
}

/** Collect a canonical stream. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('the OpenAI-compatible adapter', () => {
  it('maps text deltas, usage, and the finish', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] })
      frame(res, { choices: [{ index: 0, delta: { content: ' world' }, finish_reason: null }] })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      frame(res, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    const chunks = await collect(dispatch(request, { requestId: 'req_1' }))

    expect(chunks).toEqual([
      { type: 'text-delta', index: 0, text: 'hello' },
      { type: 'text-delta', index: 0, text: ' world' },
      { type: 'finish', reason: 'stop' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
    ])
  })

  it('requests stream_options.include_usage by default (T053c)', async () => {
    let seen: Record<string, unknown> = {}
    const baseUrl = await provider((_req, res, body) => {
      seen = JSON.parse(body) as Record<string, unknown>
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    await collect(dispatch(request, { requestId: 'req_1' }))

    expect(seen.stream).toBe(true)
    expect(seen.stream_options).toEqual({ include_usage: true })
  })

  it('sends no authorization header on a local route with an empty credential (T053b)', async () => {
    let authorization: string | undefined = 'unset'
    const baseUrl = await provider((req, res) => {
      authorization = req.headers.authorization
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    await collect(dispatch(request, { requestId: 'req_1' }))

    expect(authorization).toBeUndefined()
  })

  it('sends no authorization header when the credential has no reference', async () => {
    let authorization: string | undefined = 'unset'
    const baseUrl = await provider((req, res) => {
      authorization = req.headers.authorization
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    // A resolver is present, but the route has no reference: the adapter must
    // not ask it for anything or invent an empty authorization header.
    const resolver = createStaticCredentialResolver({ UNUSED: 'sk-never-sent' })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl, credential: { resolver } })
    await collect(dispatch(request, { requestId: 'req_1' }))

    expect(authorization).toBeUndefined()
  })

  it('sends the credential when one is configured', async () => {
    let authorization: string | undefined
    const baseUrl = await provider((req, res) => {
      authorization = req.headers.authorization
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl,
      credential: {
        credentialRef: 'TEST_KEY',
        resolver: createStaticCredentialResolver({ TEST_KEY: 'sk-test' }),
      },
    })
    await collect(dispatch(request, { requestId: 'req_1' }))

    expect(authorization).toBe('Bearer sk-test')
  })

  it('honours the credential header and prefix', async () => {
    let apiKey: string | undefined
    const baseUrl = await provider((req, res) => {
      apiKey = req.headers['api-key']
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl,
      credential: {
        credentialRef: 'AZURE_KEY',
        resolver: createStaticCredentialResolver({ AZURE_KEY: 'azure-secret' }),
        header: 'api-key',
        prefix: 'Key ',
      },
    })

    await collect(dispatch(request, { requestId: 'req_1' }))
    expect(apiKey).toBe('Key azure-secret')
  })

  it('resolves the credential again on every dispatch', async () => {
    let credential = 'sk-first'
    let authorization: string | undefined
    const baseUrl = await provider((req, res) => {
      authorization = req.headers.authorization
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl,
      credential: {
        credentialRef: 'ROTATING',
        resolver: { async resolve() { return credential } },
      },
    })

    await collect(dispatch(request, { requestId: 'req_1' }))
    expect(authorization).toBe('Bearer sk-first')
    credential = 'sk-rotated'
    await collect(dispatch(request, { requestId: 'req_2' }))
    expect(authorization).toBe('Bearer sk-rotated')
  })

  it('maps tool-call deltas', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q":' } }] } }] })
      frame(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    const chunks = await collect(dispatch(request, { requestId: 'req_1' }))

    expect(chunks[0]).toEqual({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'search', argumentsDelta: '{"q":' })
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '"x"}' })
    expect(chunks[2]).toEqual({ type: 'finish', reason: 'tool-calls' })
  })

  it('synthesizes a terminal frame for a truncated stream', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: { content: 'partial' } }] })
      res.end() // no finish, no [DONE]
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    const chunks = await collect(dispatch(request, { requestId: 'req_1' }))

    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
  })

  it('surfaces an upstream error as the structured taxonomy', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"error":"boom"}')
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })

    await expect(collect(dispatch(request, { requestId: 'req_1' }))).rejects.toThrow(GatewayError)
  })

  it('surfaces an unreachable upstream as upstream_error', async () => {
    const dispatch = createOpenAICompatibleDispatch({ baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 500 })
    await expect(collect(dispatch(request, { requestId: 'req_1' }))).rejects.toThrow(/unreachable/)
  })

  it('refuses an egress target before calling fetch', async () => {
    let fetched = false
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'http://127.0.0.1:8000/v1',
      fetch: async () => {
        fetched = true
        throw new Error('fetch should not be called')
      },
      egress: {
        async assertAllowed(url) {
          expect(url).toBe('http://127.0.0.1:8000/v1/chat/completions')
          throw new GatewayError('forbidden', 'private upstream refused')
        },
      },
    })

    await expect(collect(dispatch(request, { requestId: 'req_1' }))).rejects.toMatchObject({ code: 'forbidden' })
    expect(fetched).toBe(false)
  })

  it('checks and then dials an allowed public egress target', async () => {
    let checked: string | undefined
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      egress: { async assertAllowed(url) { checked = url } },
      fetch: async () => new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    })

    await collect(dispatch(request, { requestId: 'req_1' }))
    expect(checked).toBe('https://api.example.test/v1/chat/completions')
  })

  it('maps cache and reasoning token details', () => {
    expect(mapUsage({
      prompt_tokens: 10,
      completion_tokens: 4,
      total_tokens: 14,
      prompt_tokens_details: { cached_tokens: 6 },
      completion_tokens_details: { reasoning_tokens: 2 },
    })).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      cacheReadTokens: 6,
      reasoningTokens: 2,
    })
  })

  it('accepts the extra usage fields a local server adds', () => {
    // oMLX reports `input_tokens`/`output_tokens` alongside the OpenAI names.
    expect(mapUsage({
      prompt_tokens: 13,
      completion_tokens: 6,
      total_tokens: 19,
      input_tokens: 13,
      output_tokens: 6,
      time_to_first_token: 0.62,
    })).toEqual({ inputTokens: 13, outputTokens: 6, totalTokens: 19 })
  })

  it('ends a truncated stream with a structured error terminal', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      frame(res, { choices: [{ index: 0, delta: { content: 'partial' } }] })
      setTimeout(() => res.destroy(), 20)
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    const chunks = await collect(dispatch(request, { requestId: 'req_1' }))
    const terminal = chunks.at(-1)
    expect(terminal).toMatchObject({ type: 'finish', reason: 'error' })
  })

  it('classifies a hosted rate limit as rate_limited', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' })
      res.end('{"error":"slow down"}')
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    await expect(collect(dispatch(request, { requestId: 'req_1' }))).rejects.toMatchObject({
      code: 'rate_limited',
      details: { class: 'rate-limited', status: 429 },
    })
  })

  it('classifies a local warm-up as local_model_loading, not a provider 429', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end('{"error":"model gemma is loading, please wait"}')
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    await expect(collect(dispatch(request, { requestId: 'req_1' }))).rejects.toMatchObject({
      code: 'local_model_loading',
      status: 503,
      details: { class: 'local-loading' },
    })
  })

  it('never puts the credential in the request body or headers it logs', async () => {
    let body = ''
    let authorization: string | undefined
    const baseUrl = await provider((req, res, raw) => {
      body = raw
      authorization = req.headers.authorization
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl,
      credential: {
        credentialRef: 'SECRET_KEY',
        resolver: createStaticCredentialResolver({ SECRET_KEY: 'sk-super-secret' }),
      },
    })
    await collect(dispatch(request, { requestId: 'req_1' }))

    expect(authorization).toBe('Bearer sk-super-secret')
    expect(body).not.toContain('sk-super-secret')
  })

  it('resolves a credential reference at dispatch, header only', async () => {
    let authorization: string | undefined
    let body = ''
    let calls = 0
    const baseUrl = await provider((req, res, raw) => {
      authorization = req.headers.authorization
      body = raw
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl,
      credential: {
        credentialRef: 'RESOLVED',
        resolver: {
          async resolve(ref) {
            calls += 1
            return ref === 'RESOLVED' ? 'sk-resolved' : undefined
          },
        },
      },
    })
    await collect(dispatch(request, { requestId: 'req_1' }))
    expect(authorization).toBe('Bearer sk-resolved')
    expect(body).not.toContain('sk-resolved')
    expect(calls).toBe(1)
  })

  it('reports an unresolved reference without sending the request', async () => {
    let reached = false
    const baseUrl = await provider((_req, res) => {
      reached = true
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end()
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl,
      credential: { credentialRef: 'MISSING', resolver: createStaticCredentialResolver({}) },
    })
    await expect(collect(dispatch(request, { requestId: 'req_1' }))).rejects.toMatchObject({
      code: 'upstream_error',
      details: { credentialRef: 'MISSING' },
    })
    expect(reached).toBe(false)
  })

  it('lists models with the endpoint credential', async () => {
    let authorization: string | undefined
    const models = await listProviderModels({
      baseUrl: 'https://api.example.test/v1',
      credential: { credentialRef: 'LIST_KEY', resolver: createStaticCredentialResolver({ LIST_KEY: 'sk-list' }) },
      fetch: async (_url, init) => {
        authorization = (init?.headers as Record<string, string>).authorization
        return new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 })
      },
    })
    expect(authorization).toBe('Bearer sk-list')
    expect(models).toEqual([{ id: 'm' }])
  })

  it('carries a provider Retry-After into the error details', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' })
      res.end('{"error":"slow down"}')
    })
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    try {
      await collect(dispatch(request, { requestId: 'req_1' }))
    } catch (error) {
      expect((error as GatewayError).details).toMatchObject({ class: 'rate-limited', retryAfterMs: 7_000 })
      return
    }
    throw new Error('expected the dispatch to throw')
  })

  it('aborts the upstream socket when the caller cancels', async () => {
    let closed = false
    const baseUrl = await provider((req, res) => {
      req.on('close', () => {
        closed = true
      })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      frame(res, { choices: [{ index: 0, delta: { content: 'one' } }] })
      // Never ends on its own: only the abort can release it.
    })
    const controller = new AbortController()
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    const iterator = dispatch(request, { requestId: 'req_1' }, controller.signal)[Symbol.asyncIterator]()

    const first = await iterator.next()
    expect(first.value).toEqual({ type: 'text-delta', index: 0, text: 'one' })
    controller.abort('client')
    await Promise.resolve(iterator.return?.(undefined)).catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(closed).toBe(true)
  })
})

// Keep the type import meaningful for the event shape the scanner yields.
export type { SSEEvent }
