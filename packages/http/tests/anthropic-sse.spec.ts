import { describe, expect, it } from 'vitest'
import { DEFAULT_MAX_LINE_BYTES } from '@aifudogs/gateway-core'
import {
  ANTHROPIC_USAGE_INITIAL,
  anthropicUsage,
  decodeSseEvents,
  decodeSseStream,
  observeAnthropicUsage,
} from '../src/anthropic-governance.ts'
import type { AnthropicUsageState } from '../src/anthropic-governance.ts'
import type { SseEvent } from '../src/anthropic-governance.ts'

/**
 * The Anthropic governance path on the shared SSE grammar.
 *
 * The route tests drive the whole server; this suite pins the two pieces the
 * route composes: the decoder (one grammar, bounded) and the usage fold
 * (message_start / message_delta / message_stop, same canonical shape as the
 * observer it replaced).
 */

const encoder = new TextEncoder()

/** A decoded event, as the decoder yields it. */
function event(name: string, payload: unknown): SseEvent {
  return { event: name, data: JSON.stringify(payload), raw: '' }
}

/** Fold a list of events. */
function fold(events: readonly SseEvent[]): AnthropicUsageState {
  let state = ANTHROPIC_USAGE_INITIAL
  for (const item of events) state = observeAnthropicUsage(state, item)
  return state
}

/** A one-chunk async byte source. */
function source(...chunks: readonly string[]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const chunk of chunks) yield encoder.encode(chunk)
  })()
}

describe('the governed SSE decoder', () => {
  it('decodes a CR-only stream, which the deleted "\\n\\n" splitter missed', async () => {
    const frames: string[] = []
    for await (const item of decodeSseStream(source('event: a\rdata: 1\r\r', 'event: b\rdata: 2\r\r'))) {
      expect(item.kind).toBe('event')
      if (item.kind === 'event') frames.push(item.event.raw)
    }
    expect(frames).toEqual(['event: a\ndata: 1', 'event: b\ndata: 2'])
  })

  it('relays a frame byte for byte, including one with no data line', async () => {
    const wire = 'event: ping\n\nevent: a\ndata: 1\n\n'
    const frames: string[] = []
    for await (const item of decodeSseStream(source(wire))) {
      if (item.kind === 'event') frames.push(`${item.event.raw}\n\n`)
    }
    expect(frames.join('')).toBe(wire)
  })

  it('accepts a 1 MiB data line and keeps it whole', async () => {
    const payload = 'x'.repeat(DEFAULT_MAX_LINE_BYTES - 'data: '.length)
    const events: SseEvent[] = []
    for await (const item of decodeSseStream(source(`data: ${payload}\n\n`))) {
      if (item.kind === 'event') events.push(item.event)
    }
    expect(events).toHaveLength(1)
    expect(events[0]?.data).toHaveLength(payload.length)
  })

  it('hands back the raw bytes when a frame exceeds a bound', async () => {
    const scannerOptions = { maxLineBytes: 64 }
    const chunks = ['data: ', 'x'.repeat(100), '\n\n', 'event: a\ndata: 1\n\n']
    const items: Array<'event' | 'raw'> = []
    let relayed = ''
    for await (const item of decodeSseStream(source(...chunks), scannerOptions)) {
      items.push(item.kind)
      if (item.kind === 'raw') relayed += new TextDecoder().decode(item.bytes)
    }
    // The frame that overflowed and the rest of the stream arrive as bytes,
    // so the response is not truncated; the governance side channel stops.
    expect(items).toEqual(['raw', 'raw', 'raw'])
    expect(relayed).toBe(chunks.slice(1).join(''))
  })

  it('stops the pure decoder at the bound instead of yielding a partial frame', async () => {
    const events = []
    for await (const item of decodeSseEvents(source('data: ', 'x'.repeat(100), '\n\n'), { maxLineBytes: 64 })) {
      events.push(item)
    }
    expect(events).toEqual([])
  })
})

describe('the Anthropic usage fold', () => {
  it('is undefined until message_stop states the stream is complete', () => {
    const events = [
      event('message_start', { type: 'message_start', message: { usage: { input_tokens: 10 } } }),
      event('message_delta', { type: 'message_delta', usage: { output_tokens: 4 } }),
    ]
    expect(anthropicUsage(fold(events))).toBeUndefined()
  })

  it('reads the cache-creation TTLs and thinking tokens into the canonical usage', () => {
    const events = [
      event('message_start', {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 20,
            output_tokens: 0,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 18,
            cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 11 },
            output_tokens_details: { thinking_tokens: 4 },
          },
        },
      }),
      event('message_delta', { type: 'message_delta', usage: { output_tokens: 5 } }),
      event('message_stop', { type: 'message_stop' }),
    ]
    expect(anthropicUsage(fold(events))).toMatchObject({
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 18,
      reasoningTokens: 4,
      cacheWriteTtls: [{ ttl: '5m', tokens: 7 }, { ttl: '1h', tokens: 11 }],
    })
  })

  it('ignores a malformed count instead of inventing one', () => {
    const events = [
      event('message_start', {
        type: 'message_start',
        message: { usage: { input_tokens: -1, output_tokens: 1.5 } },
      }),
      event('message_delta', { type: 'message_delta', usage: { input_tokens: 3, output_tokens: 2 } }),
      event('message_stop', { type: 'message_stop' }),
    ]
    expect(anthropicUsage(fold(events))).toMatchObject({ inputTokens: 3, outputTokens: 2 })
  })

  it('keeps no usage when the stream stops without input or output counts', () => {
    const events = [
      event('message_start', { type: 'message_start', message: { usage: { input_tokens: 9 } } }),
      event('message_stop', { type: 'message_stop' }),
    ]
    expect(anthropicUsage(fold(events))).toBeUndefined()
  })

  it('reads the event type from the payload when the frame carries no event field', () => {
    const events = [
      { data: JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 0 } } }) },
      { data: JSON.stringify({ type: 'message_stop' }) },
    ]
    expect(anthropicUsage(fold(events))).toMatchObject({ inputTokens: 2, outputTokens: 0 })
  })
})
