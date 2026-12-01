import { describe, expect, it } from 'vitest'
import { SSEParser, parseSSE } from '@aifudogs/gateway-provider'
import type { SSEEvent } from '@aifudogs/gateway-provider'

/** Feed a string to a fresh parser one character at a time. */
function parseBytewise(text: string): SSEEvent[] {
  const parser = new SSEParser()
  const events: SSEEvent[] = []
  for (const character of text) events.push(...parser.push(character))
  events.push(...parser.end())
  return events
}

/** Collect an async iterable into an array. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('the SSE scanner', () => {
  it('parses a simple frame', () => {
    const parser = new SSEParser()
    expect(parser.push('data: hello\n\n')).toEqual([{ data: 'hello' }])
  })

  it('parses multiple frames across chunk boundaries', () => {
    const parser = new SSEParser()
    const events = [
      ...parser.push('data: one\n'),
      ...parser.push('\ndata: two\n\n'),
    ]
    expect(events).toEqual([{ data: 'one' }, { data: 'two' }])
  })

  it('joins multi-line data with newlines', () => {
    const parser = new SSEParser()
    expect(parser.push('data: line one\ndata: line two\n\n')).toEqual([{ data: 'line one\nline two' }])
  })

  it('ignores comments, including the heartbeat', () => {
    const parser = new SSEParser()
    expect(parser.push(': heartbeat\n\n')).toEqual([])
    expect(parser.push(': heartbeat\ndata: real\n\n')).toEqual([{ data: 'real' }])
  })

  it('parses the event, id, and retry fields', () => {
    const parser = new SSEParser()
    expect(parser.push('event: delta\nid: 7\nretry: 2000\ndata: x\n\n')).toEqual([
      { event: 'delta', data: 'x', id: '7', retry: 2000 },
    ])
  })

  it('handles CRLF line endings', () => {
    const parser = new SSEParser()
    expect(parser.push('data: hello\r\n\r\n')).toEqual([{ data: 'hello' }])
  })

  it('strips exactly one leading space from a value', () => {
    const parser = new SSEParser()
    expect(parser.push('data:  two spaces\n\n')).toEqual([{ data: ' two spaces' }])
  })

  it('produces the same events for every chunk split', () => {
    const stream = 'data: {"a":1}\n\nevent: done\ndata: [DONE]\n\n: heartbeat\n\n'
    const whole = (() => {
      const parser = new SSEParser()
      return [...parser.push(stream), ...parser.end()]
    })()

    for (let size = 1; size <= stream.length; size++) {
      const parser = new SSEParser()
      const events: SSEEvent[] = []
      for (let offset = 0; offset < stream.length; offset += size) {
        events.push(...parser.push(stream.slice(offset, offset + size)))
      }
      events.push(...parser.end())
      expect(events, `chunk size ${size}`).toEqual(whole)
    }
  })

  it('survives a stream split mid-UTF-8 and mid-frame', async () => {
    const text = 'data: {"content":"héllo 世界"}\n\n'
    const bytes = new TextEncoder().encode(text)
    // Split inside the multi-byte characters.
    const chunks: Uint8Array[] = []
    for (let index = 0; index < bytes.length; index += 3) chunks.push(bytes.slice(index, index + 3))
    async function* source(): AsyncIterable<Uint8Array> {
      for (const chunk of chunks) yield chunk
    }
    const events = await collect(parseSSE(source()))
    expect(events).toEqual([{ data: '{"content":"héllo 世界"}' }])
  })

  it('discards an incomplete trailing frame, as the specification requires', () => {
    const parser = new SSEParser()
    expect(parser.push('data: complete\n\ndata: truncated')).toEqual([{ data: 'complete' }])
    expect(parser.end()).toEqual([])
  })

  it('handles the exact shape a local model server emits', async () => {
    // oMLX emits a keepalive chunk, role/content deltas, a finish, a
    // usage-only chunk, and [DONE].
    const text = [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"keepalive","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"One"}}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[],"usage":{"prompt_tokens":13,"completion_tokens":6,"total_tokens":19}}',
      'data: [DONE]',
    ].join('\n\n') + '\n\n'
    const parser = new SSEParser()
    const events = parseBytewise(text)
    expect(events).toHaveLength(5)
    expect(events.at(-1)).toEqual({ data: '[DONE]' })
    expect(JSON.parse(events[0]!.data).model).toBe('keepalive')
    void parser
  })
})
