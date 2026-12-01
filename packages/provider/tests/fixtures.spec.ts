import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { parseChatRequest, renderOpenAIStream } from '@aifudogs/gateway-core'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { createOpenAICompatibleDispatch } from '@aifudogs/gateway-provider'

/**
 * The recorded-fixture round trip.
 *
 * A recorded provider stream is scanned and mapped into canonical chunks, then
 * re-rendered into the gateway's OpenAI-compatible wire shape with a fixed
 * timestamp. The output must match the recorded gateway stream **byte for
 * byte**, so a change in either the scanner or the renderer fails here first.
 */

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

/** A fixed timestamp, so the rendering is deterministic. */
const CREATED = 1_700_000_000

/** The request the fixture's stream answers. */
const request: GatewayRequest = {
  requestId: 'req_fixture',
  model: 'mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  metadata: new Map(),
}

const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) await new Promise<void>(resolve => servers.pop()!.close(() => resolve()))
})

/** Stream a fixture, split at a hostile boundary. */
async function serveFixture(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    // Seven-byte chunks split frames, lines, and (for other fixtures)
    // multi-byte characters.
    for (let offset = 0; offset < bytes.length; offset += 7) {
      res.write(bytes.slice(offset, offset + 7))
    }
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}/v1`
}

/** Collect an async iterable into an array. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('the recorded OpenAI fixtures', () => {
  it('parses the recorded request into the canonical shape', () => {
    const parsed = parseChatRequest(JSON.parse(fixture('openai-chat-request.json')), 'req_fixture')
    expect(parsed).toEqual({
      requestId: 'req_fixture',
      model: 'mock-chat',
      stream: true,
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'search', arguments: '{"q":"x"}' }],
        },
        { role: 'tool', content: 'result', toolCallId: 'call_1' },
      ],
      metadata: new Map(),
    })
  })

  it('round-trips the recorded stream byte for byte', async () => {
    const baseUrl = await serveFixture(fixture('openai-upstream-stream.sse'))
    const dispatch = createOpenAICompatibleDispatch({ baseUrl })
    const chunks = await collect(dispatch(request, { requestId: 'req_fixture' }))

    const frames: string[] = []
    for await (const frame of renderOpenAIStream(request, asIterable(chunks), CREATED)) frames.push(frame)

    expect(frames.join('')).toBe(fixture('openai-gateway-stream.sse'))
  })
})

/** Turn an array back into an async iterable. */
async function* asIterable(chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
  for (const chunk of chunks) yield chunk
}
