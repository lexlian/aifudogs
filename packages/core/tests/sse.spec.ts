import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_LINE_BYTES,
  parseSSEStream,
  SSEBoundError,
  SSEByteScanner,
} from '@aifudogs/gateway-core'
import type { SSEEvent } from '@aifudogs/gateway-core'

/**
 * The one SSE grammar.
 *
 * The provider package has the equivalence and hostile-boundary suites; this
 * suite owns the grammar itself and the two properties that motivated moving
 * it into `core`: a CR-only stream and a line the old string-splitting
 * decoders could not handle.
 */

const encoder = new TextEncoder()

/** Scan a text stream in fixed-size byte chunks. */
function scanText(text: string, chunkSize = 1, options: ConstructorParameters<typeof SSEByteScanner>[0] = {}): SSEEvent[] {
  const bytes = encoder.encode(text)
  const scanner = new SSEByteScanner(options)
  const events: SSEEvent[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    events.push(...scanner.push(bytes.slice(offset, offset + chunkSize)))
  }
  events.push(...scanner.end())
  return events
}

/** Collect an async iterable. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('the shared SSE grammar', () => {
  it('parses the three line terminators the specification allows', () => {
    expect(scanText('data: lf\n\n')).toEqual([{ data: 'lf' }])
    expect(scanText('data: crlf\r\n\r\n')).toEqual([{ data: 'crlf' }])
    expect(scanText('data: cr\r\r')).toEqual([{ data: 'cr' }])
  })

  it('decodes a CR-only stream, which a "\\n\\n" splitter cannot see', () => {
    // The deleted `decodeSseEvents` split on the two-character sequence
    // "\n\n" after normalising CRLF, so a CR-only provider stream produced
    // no frames at all. The scanner must not share that blind spot.
    const crOnly = 'event: delta\rdata: {"a":1}\r\r'
    expect(crOnly.split('\n\n')).toHaveLength(1)
    expect(scanText(crOnly)).toEqual([{ event: 'delta', data: '{"a":1}' }])
  })

  it('accepts a 1 MiB line, which a bounded string buffer would refuse', () => {
    // The deleted usage observer disabled itself above 64 KiB per line, and
    // its replacement must hold the design's 1 MiB bound instead.
    const payload = 'x'.repeat(DEFAULT_MAX_LINE_BYTES - 'data: '.length)
    const events = scanText(`data: ${payload}\n\n`, 8192)
    expect(events).toHaveLength(1)
    expect(events[0]?.data).toHaveLength(payload.length)
  })

  it('refuses a line one byte over the bound, naming the unit', () => {
    const payload = 'x'.repeat(DEFAULT_MAX_LINE_BYTES)
    let thrown: unknown
    try {
      scanText(`data: ${payload}\n\n`, 65_536)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(SSEBoundError)
    expect((thrown as SSEBoundError).unit).toBe('line')
  })

  it('refuses a frame over the frame bound even when every line fits', () => {
    const scanner = new SSEByteScanner({ maxFrameBytes: 16 })
    expect(() => scanner.push(encoder.encode('data: 0123456789abcdef\n\n'))).toThrow(SSEBoundError)
    const refused = (() => {
      try {
        scanner.push(encoder.encode('data: 0123456789abcdef\n\n'))
      } catch (error) {
        return error as SSEBoundError
      }
      return undefined
    })()
    expect(refused?.unit).toBe('frame')
  })

  it('bounds a frame assembled from many small chunks, not only one large push', () => {
    const scanner = new SSEByteScanner({ maxLineBytes: 64, maxFrameBytes: 64 })
    expect(() => {
      for (let index = 0; index < 10; index++) scanner.push(encoder.encode('data: abc\n'))
    }).toThrow(SSEBoundError)
  })

  it('accepts an injected newline finder and still treats a lone CR as a terminator', () => {
    // An accelerator reports LF only (the provider passes the native walk);
    // the CR arm is the core grammar's, so using one changes speed, not
    // meaning.
    const chunks: number[] = []
    const scanner = new SSEByteScanner({
      newlineFinder: (chunk) => {
        chunks.push(chunk.length)
        const found: number[] = []
        for (let index = 0; index < chunk.length; index++) {
          if (chunk[index] === 0x0a) found.push(index)
        }
        return found
      },
    })
    expect(scanner.push(encoder.encode('data: a\n\n'))).toEqual([{ data: 'a' }])
    expect(scanner.push(encoder.encode('data: b\r\r'))).toEqual([{ data: 'b' }])
    expect(chunks).toHaveLength(2)
  })

  it('joins multi-line data and reads a BOM, a comment and the retry field', () => {
    expect(scanText('\uFEFFdata: one\ndata: two\n\n')).toEqual([{ data: 'one\ntwo' }])
    expect(scanText(': heartbeat\ndata: real\n\n')).toEqual([{ data: 'real' }])
    expect(scanText('retry: 1500\nevent: delta\nid: 7\ndata: x\n\n')).toEqual([
      { event: 'delta', id: '7', retry: 1500, data: 'x' },
    ])
  })

  it('discards a data-less frame and a trailing frame unless a relay asks for them', () => {
    expect(scanText('event: ping\n\n')).toEqual([])
    expect(scanText('data: unterminated\n')).toEqual([])
    expect(scanText('event: ping\n\n', 1, { keepRaw: true })).toEqual([
      { event: 'ping', data: '', raw: 'event: ping' },
    ])
    expect(scanText('data: unterminated\n', 1, { keepRaw: true })).toEqual([
      { data: 'unterminated', raw: 'data: unterminated' },
    ])
  })

  it('keeps the frame text a relay writes back byte for byte', () => {
    const frames = [
      'event: message_start\ndata: {"type":"message_start"}',
      'event: ping',
      'data: one\ndata: two',
      ': heartbeat',
    ]
    const events = scanText(`${frames.map(frame => `${frame}\n\n`).join('')}`, 3, { keepRaw: true })
    expect(events.map(event => event.raw)).toEqual(frames)
    expect(events.map(event => event.data)).toEqual([
      '{"type":"message_start"}',
      '',
      'one\ntwo',
      '',
    ])
  })

  it('normalises a CRLF frame text to the lines the relay can write', () => {
    expect(scanText('event: delta\r\ndata: x\r\n\r\n', 1, { keepRaw: true })).toEqual([
      { event: 'delta', data: 'x', raw: 'event: delta\ndata: x' },
    ])
  })

  it('decodes an async byte stream through parseSSEStream', async () => {
    const bytes = encoder.encode('data: one\n\ndata: two\n\n')
    async function* source(): AsyncIterable<Uint8Array> {
      yield bytes.slice(0, 5)
      yield bytes.slice(5, 13)
      yield bytes.slice(13)
    }
    expect(await collect(parseSSEStream(source()))).toEqual([{ data: 'one' }, { data: 'two' }])
    expect(await collect(parseSSEStream(source(), { keepRaw: true }))).toEqual([
      { data: 'one', raw: 'data: one' },
      { data: 'two', raw: 'data: two' },
    ])
  })

  it('carries a multi-byte character split across every byte boundary', () => {
    expect(scanText('data: 😀\n\n', 1)).toEqual([{ data: '😀' }])
  })
})
