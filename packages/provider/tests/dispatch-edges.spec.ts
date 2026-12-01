// SPDX-License-Identifier: Apache-2.0
/**
 * The dispatch edge cases the happy-path suites do not reach.
 *
 * The conversation shape (assistant tool calls, tool results), a malformed
 * frame that must be skipped rather than fatal, a bodiless 200, a caller abort
 * during the dial, and the `/v1/models` projection. Each case names one wire
 * fact the adapter must preserve or refuse.
 */

import { describe, expect, it } from 'vitest'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { createOpenAICompatibleDispatch, listProviderModels } from '@aifudogs/gateway-provider'

const request: GatewayRequest = {
  requestId: 'req_edge',
  model: 'mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  metadata: new Map(),
}

/** Collect a canonical stream. */
async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

/** A successful SSE response carrying the supplied text. */
function stream(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('the OpenAI-compatible dispatch edge cases', () => {
  it('rebuilds an assistant tool call and the tool result it answers', async () => {
    let sent: Record<string, unknown> = {}
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      fetch: async (_url, init) => {
        sent = JSON.parse(String(init?.body)) as Record<string, unknown>
        return stream('data: [DONE]\n\n')
      },
    })

    await collect(dispatch({
      ...request,
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' }],
        },
        { role: 'tool', content: '18C', toolCallId: 'call_1' },
      ],
    }, { requestId: 'req_edge' }))

    expect(sent.messages).toEqual([
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'weather', arguments: '{"city":"Paris"}' },
        }],
      },
      { role: 'tool', content: '18C', tool_call_id: 'call_1' },
    ])
  })

  it('skips one malformed frame and still finishes the stream', async () => {
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      fetch: async () => stream([
        'data: {not json',
        '',
        'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}',
        '',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
        '',
      ].join('\n')),
    })

    expect(await collect(dispatch(request, { requestId: 'req_edge' }))).toEqual([
      { type: 'text-delta', index: 0, text: 'ok' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('refuses a successful response that carries no body', async () => {
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      fetch: async () => new Response(null, { status: 200 }),
    })

    await expect(collect(dispatch(request, { requestId: 'req_edge' }))).rejects.toMatchObject({
      code: 'upstream_error',
      message: expect.stringContaining('no response body'),
      details: { requestId: 'req_edge' },
    })
  })

  it('maps a length stop to length and an unrecognised reason to stop', async () => {
    const run = async (reason: string): Promise<StreamChunk[]> => {
      const dispatch = createOpenAICompatibleDispatch({
        baseUrl: 'https://api.example.test/v1',
        fetch: async () => stream(
          `data: {"choices":[{"index":0,"delta":{},"finish_reason":"${reason}"}]}\n\ndata: [DONE]\n\n`,
        ),
      })
      return collect(dispatch(request, { requestId: 'req_edge' }))
    }

    expect(await run('length')).toEqual([{ type: 'finish', reason: 'length' }])
    expect(await run('content_filter')).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  it('defaults a tool-call delta that omits its index, id, and function', async () => {
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      fetch: async () => stream(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{}]}}]}\n\ndata: [DONE]\n\n',
      ),
    })

    expect(await collect(dispatch(request, { requestId: 'req_edge' }))).toEqual([
      { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('propagates a caller abort during the dial instead of reclassifying it', async () => {
    const controller = new AbortController()
    controller.abort('client')
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      fetch: async () => {
        throw new DOMException('aborted', 'AbortError')
      },
    })

    await expect(collect(dispatch(request, { requestId: 'req_edge' }, controller.signal)))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('ends a stream that failed with a non-Error using the generic message', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error('socket reset')
      },
    })
    const dispatch = createOpenAICompatibleDispatch({
      baseUrl: 'https://api.example.test/v1',
      fetch: async () => new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    })

    expect((await collect(dispatch(request, { requestId: 'req_edge' }))).at(-1)).toEqual({
      type: 'finish',
      reason: 'error',
      // The message default is the property this case pins; the class is the
      // table's answer for a body that failed after the head (model groups v2
      // §5.3).
      error: { code: 'upstream_error', message: 'the upstream stream failed', failureClass: 'transport' },
    })
  })

  it('projects a model list, defaulting missing fields and an absent list', async () => {
    const respond = async (payload: unknown): Promise<Response> =>
      new Response(JSON.stringify(payload), { status: 200 })

    const models = await listProviderModels({
      baseUrl: 'https://api.example.test/v1/',
      fetch: async (url) => {
        expect(String(url)).toBe('https://api.example.test/v1/models')
        return respond({
          data: [
            { id: 'chat', owned_by: 'local', max_model_len: 8192 },
            { owned_by: 7, max_model_len: 'big' },
          ],
        })
      },
    })
    expect(models).toEqual([
      { id: 'chat', ownedBy: 'local', maxModelLen: 8192 },
      { id: '' },
    ])

    const empty = await listProviderModels({
      baseUrl: 'https://api.example.test/v1',
      fetch: async () => respond({ object: 'list' }),
    })
    expect(empty).toEqual([])
  })
})
