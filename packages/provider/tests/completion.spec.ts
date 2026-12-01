// SPDX-License-Identifier: Apache-2.0
/**
 * The non-streaming completion body, end to end.
 *
 * The gateway always streams from the provider and *collects* when the client
 * asked for a non-streaming response, so the collected body is only consistent
 * with the stream if it is rendered from the same canonical chunks. These
 * tests drive the real adapter against a stand-in provider and render the
 * result, which is the path the HTTP data plane takes.
 */

import { createServer } from 'node:http'
import type { Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { parseChatRequest, renderOpenAICompletion } from '@aifudogs/gateway-core'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { createOpenAICompatibleDispatch } from '@aifudogs/gateway-provider'

const CREATED = 1_700_000_000

const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) await new Promise<void>(resolve => servers.pop()!.close(() => resolve()))
})

/** Emit one SSE frame. */
function frame(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

/** Boot a stand-in provider replaying the supplied frames. */
async function provider(emit: (res: ServerResponse) => void): Promise<string> {
  const server = createServer((_req, res) => {
    _req.resume()
    _req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      emit(res)
      res.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}/v1`
}

/** Collect a canonical stream. */
async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

const request = parseChatRequest(
  { model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }] },
  'req_1',
)

describe('the collected completion body', () => {
  it('carries tool calls, reasoning, and the reasoning token detail', async () => {
    const baseUrl = await provider((res) => {
      frame(res, { choices: [{ index: 0, delta: { reasoning_content: 'thinking' } }] })
      frame(res, { choices: [{ index: 0, delta: { content: 'let me check' } }] })
      frame(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q":' } }] } }] })
      frame(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      frame(res, {
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          total_tokens: 14,
          prompt_tokens_details: { cached_tokens: 6 },
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      })
      res.write('data: [DONE]\n\n')
    })

    const chunks = await collect(createOpenAICompatibleDispatch({ baseUrl })(request, { requestId: 'req_1' }))
    const body = renderOpenAICompletion(chunks, request, CREATED)

    expect(body).toEqual({
      id: 'chatcmpl-req_1',
      object: 'chat.completion',
      created: CREATED,
      model: 'mock-chat',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'let me check',
          reasoning_content: 'thinking',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'search', arguments: '{"q":"x"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 4,
        total_tokens: 14,
        prompt_tokens_details: { cached_tokens: 6 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    })
  })

  it('omits usage when the provider reported none', async () => {
    const baseUrl = await provider((res) => {
      frame(res, { choices: [{ index: 0, delta: { content: 'answer' } }] })
      frame(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
    })

    const chunks = await collect(createOpenAICompatibleDispatch({ baseUrl })(request, { requestId: 'req_1' }))
    const body = renderOpenAICompletion(chunks, request, CREATED) as Record<string, unknown>

    expect('usage' in body).toBe(false)
    expect((body.choices as Array<{ message: { content: string } }>)[0]!.message.content).toBe('answer')
  })
})
