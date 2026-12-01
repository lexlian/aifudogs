// SPDX-License-Identifier: Apache-2.0
/**
 * T-PROV-01 / T-PROV-04 — the outbound request contract.
 *
 * The gateway's request to a provider is part of its correctness surface: a
 * missing `stream_options.include_usage` silently turns every billable row into
 * an estimate, and forwarding a client credential upstream would leak it.
 * The existing adapter suite covers the response mapping; this suite pins the
 * request bytes, the credential boundary, and the two terminal shapes a failed
 * stream must produce.
 */

import { describe, expect, it, vi } from 'vitest'
import { createStaticCredentialResolver, GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { createOpenAICompatibleDispatch } from '@aifudogs/gateway-provider'

const request: GatewayRequest = {
  requestId: 'req-request-contract',
  model: 'local-model',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  metadata: new Map(),
}

/** One captured outbound call. */
interface Captured {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** A dispatch whose fetch captures the request and returns a terminal stream. */
function capturing(): { dispatch: ReturnType<typeof createOpenAICompatibleDispatch>; captured: () => Captured } {
  let seen: Captured | undefined
  const dispatch = createOpenAICompatibleDispatch({
    baseUrl: 'https://provider.example.test/v1',
    fetch: async (input, init) => {
      seen = {
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      }
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  return {
    dispatch,
    captured: () => {
      if (seen === undefined) throw new Error('the adapter did not call fetch')
      return seen
    },
  }
}

/** Collect a canonical stream. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('the outbound request contract', () => {
  it('requests stream_options.include_usage by default', async () => {
    const { dispatch, captured } = capturing()
    await collect(dispatch(request, { requestId: request.requestId }))
    const body = captured().body
    expect(body['stream']).toBe(true)
    expect(body['stream_options']).toEqual({ include_usage: true })
  })

  it('omits the usage option only when includeUsage is false', async () => {
    let body: Record<string, unknown> | undefined
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      includeUsage: false,
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response('data: [DONE]\n\n', { status: 200 })
      },
    })
    await collect(dispatch(request, { requestId: request.requestId }))
    expect(body).not.toHaveProperty('stream_options')
  })

  it('never forwards a client credential it was not given', async () => {
    let sent: Record<string, string> | undefined
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      headers: { 'x-request-id': 'r-1' },
      credential: {
        credentialRef: 'PROVIDER_KEY',
        resolver: createStaticCredentialResolver({ PROVIDER_KEY: 'provider-secret' }),
      },
      fetch: async (_input, init) => {
        sent = (init?.headers ?? {}) as Record<string, string>
        return new Response('data: [DONE]\n\n', { status: 200 })
      },
    })
    await collect(dispatch(request, { requestId: request.requestId }))
    expect(sent).toEqual({
      'content-type': 'application/json',
      'x-request-id': 'r-1',
      'authorization': 'Bearer provider-secret',
    })
    expect(sent).not.toHaveProperty('cookie')
    expect(sent).not.toHaveProperty('x-api-key')
  })

  it('forwards every accepted parameter under its wire name', async () => {
    const { dispatch, captured } = capturing()
    await collect(dispatch({
      ...request,
      parameters: {
        temperature: 0.2,
        topP: 0.9,
        maxTokens: 256,
        maxTokensField: 'max_completion_tokens',
        stop: ['END'],
        presencePenalty: 0.1,
        frequencyPenalty: 0.3,
        seed: 42,
        user: 'tester',
        n: 2,
        parallelToolCalls: false,
      },
    }, { requestId: request.requestId }))

    const body = captured().body
    expect(body).toMatchObject({
      temperature: 0.2,
      top_p: 0.9,
      max_completion_tokens: 256,
      stop: ['END'],
      presence_penalty: 0.1,
      frequency_penalty: 0.3,
      seed: 42,
      user: 'tester',
      n: 2,
      parallel_tool_calls: false,
    })
    expect(body).not.toHaveProperty('max_tokens')
  })

  it('refuses egress before dialing the upstream', async () => {
    const fetch = vi.fn(async () => new Response('data: [DONE]\n\n', { status: 200 }))
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      fetch,
      egress: {
        async assertAllowed() {
          throw new GatewayError('forbidden', 'egress refused')
        },
      },
    })
    await expect(collect(dispatch(request, { requestId: request.requestId })))
      .rejects.toMatchObject({ code: 'forbidden' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('classifies a 429 and preserves Retry-After', async () => {
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      fetch: async () => new Response('slow down', {
        status: 429,
        headers: { 'retry-after': '3' },
      }),
    })
    await expect(collect(dispatch(request, { requestId: request.requestId }))).rejects.toMatchObject({
      code: 'rate_limited',
      details: { class: 'rate-limited', providerStatus: 429, retryAfterMs: 3000 },
    })
  })

  it('ends a truncated stream with a stop terminal', async () => {
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      fetch: async () => new Response(
        'data: {"choices":[{"delta":{"content":"a"},"finish_reason":null}]}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    })
    const chunks = await collect(dispatch(request, { requestId: request.requestId }))
    expect(chunks).toEqual([
      { type: 'text-delta', index: 0, text: 'a' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('ends a mid-stream fault with an error terminal, not a silent truncation', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
        controller.error(new Error('upstream reset'))
      },
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      fetch: async () => new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    })
    const chunks = await collect(dispatch(request, { requestId: request.requestId }))
    // A queued chunk may or may not be delivered before the stream errors;
    // the obligation is that the client always receives exactly one terminal
    // frame and that it is an error, not a silent truncation.
    const terminals = chunks.filter(chunk => chunk.type === 'finish')
    expect(terminals).toHaveLength(1)
    expect(terminals[0]).toMatchObject({
      type: 'finish',
      reason: 'error',
      error: { code: 'upstream_error', message: 'upstream reset', failureClass: 'transport' },
    })
  })

  it('honours the failure class a mid-stream error declares', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
        controller.error(new GatewayError('upstream_error', 'the provider gave up', { class: 'server' }))
      },
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://provider.example.test/v1',
      fetch: async () => new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    })
    const chunks = await collect(dispatch(request, { requestId: request.requestId }))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: 'error',
      error: { code: 'upstream_error', failureClass: 'server' },
    })
  })
})
