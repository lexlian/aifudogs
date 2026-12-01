// SPDX-License-Identifier: Apache-2.0
/**
 * Request forwarding: the accepted parameters and the multimodal content
 * array.
 *
 * Both cases have the same obligation — what the codec accepted must reach the
 * upstream body — so both are asserted against a stand-in provider that
 * records the bytes it was sent. The recorded fixtures are the input, which
 * makes the test a round trip (`parseChatRequest` → `dispatch` → wire body)
 * rather than a unit test of either half.
 */

import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { parseChatRequest } from '@aifudogs/gateway-core'
import { createOpenAICompatibleDispatch } from '@aifudogs/gateway-provider'

/** Load a recorded request fixture. */
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) await new Promise<void>(resolve => servers.pop()!.close(() => resolve()))
})

/** A stand-in provider that records the body of every request it receives. */
async function capture(): Promise<{ baseUrl: string; seen: () => Record<string, unknown> }> {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    seen: () => JSON.parse(bodies.at(-1) ?? '{}') as Record<string, unknown>,
  }
}

/** Consume a dispatch, so the request is actually sent. */
async function drain(source: AsyncIterable<unknown>): Promise<void> {
  for await (const value of source) void value
}

describe('the accepted parameters reach the upstream body', () => {
  it('forwards every parameter the client set', async () => {
    const parsed = parseChatRequest(fixture('openai-chat-request-parameters.json'), 'req_1')
    const provider = await capture()
    await drain(createOpenAICompatibleDispatch({ baseUrl: provider.baseUrl })(parsed, { requestId: 'req_1' }))

    // Exact equality, not a subset match: a field that is silently dropped and
    // a field that is silently invented both fail here.
    expect(provider.seen()).toEqual({
      model: 'mock-chat',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      temperature: 0.2,
      top_p: 0.9,
      max_completion_tokens: 256,
      stop: ['END', 'STOP'],
      presence_penalty: 0.1,
      frequency_penalty: -0.1,
      seed: 7,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'answer',
          description: 'one short answer',
          strict: true,
          schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
        },
      },
      tools: [
        {
          type: 'function',
          function: {
            name: 'search',
            description: 'look up a fact',
            parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'search' } },
      parallel_tool_calls: false,
      user: 'user-42',
      n: 1,
      stream_options: { include_usage: true },
    })
  })

  it('sends nothing the client did not set', async () => {
    const parsed = parseChatRequest(
      { model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }] },
      'req_1',
    )
    const provider = await capture()
    await drain(createOpenAICompatibleDispatch({ baseUrl: provider.baseUrl })(parsed, { requestId: 'req_1' }))

    expect(Object.keys(provider.seen()).sort()).toEqual(['messages', 'model', 'stream', 'stream_options'])
  })

  it('rejects an unknown parameter before the upstream is dialled', async () => {
    expect(() => parseChatRequest(
      { model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }], service_tier: 'auto' },
      'req_1',
    )).toThrow(/service_tier/)
  })
})

describe('the multimodal content array reaches the upstream body', () => {
  it('maps the canonical parts back to the OpenAI wire array', async () => {
    const parsed = parseChatRequest(fixture('openai-chat-request-multimodal.json'), 'req_1', { vision: true })
    // The canonical projection stays text for the consumers that read it.
    expect(parsed.messages[1]).toMatchObject({ role: 'user', content: 'what is in this picture?' })

    const provider = await capture()
    await drain(createOpenAICompatibleDispatch({ baseUrl: provider.baseUrl })(parsed, { requestId: 'req_1' }))

    expect(provider.seen().messages).toEqual([
      { role: 'system', content: 'describe images precisely' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is in this picture?' },
          { type: 'image_url', image_url: { url: 'https://example.test/cat.png', detail: 'low' } },
        ],
      },
    ])
  })

  it('keeps a string message a string on the wire', async () => {
    const parsed = parseChatRequest(
      { model: 'mock-chat', messages: [{ role: 'user', content: 'plain text' }] },
      'req_1',
    )
    const provider = await capture()
    await drain(createOpenAICompatibleDispatch({ baseUrl: provider.baseUrl })(parsed, { requestId: 'req_1' }))

    expect(provider.seen().messages).toEqual([{ role: 'user', content: 'plain text' }])
  })
})
