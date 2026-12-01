// SPDX-License-Identifier: Apache-2.0
/**
 * T-SSE-02 — the hostile boundary of the SSE scanner.
 *
 * The equivalence suite proves the hand-written scanner and the third-party
 * oracle agree. This suite proves the scanner is correct **on its own** at the
 * boundaries the SSE grammar and the design's bounded-buffer rule care about:
 * line terminators, a BOM, a multi-byte character split across chunks, comments,
 * multi-line data, an over-long line, and an incomplete trailing frame.
 *
 * Every case is deterministic; nothing here touches the network.
 */

import { describe, expect, it } from 'vitest'
import { SSEByteScanner } from '@aifudogs/gateway-provider'
import type { SSEEvent } from '@aifudogs/gateway-provider'

const encoder = new TextEncoder()

/** Scan a byte stream in fixed-size chunks. */
function scan(bytes: Uint8Array, chunkSize = 1): SSEEvent[] {
  const scanner = new SSEByteScanner({ native: false })
  const events: SSEEvent[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    events.push(...scanner.push(bytes.slice(offset, offset + chunkSize)))
  }
  events.push(...scanner.end())
  return events
}

/** Scan a text stream in fixed-size chunks. */
function scanText(text: string, chunkSize = 1): SSEEvent[] {
  return scan(encoder.encode(text), chunkSize)
}

describe('the SSE scanner at the hostile boundary', () => {
  it('parses LF, CRLF, and a BOM-prefixed first field', () => {
    expect(scanText('data: lf\n\n')).toEqual([{ data: 'lf' }])
    expect(scanText('data: crlf\r\n\r\n')).toEqual([{ data: 'crlf' }])
    expect(scanText('\uFEFFdata: bom\n\n')).toEqual([{ data: 'bom' }])
  })

  it('joins multi-line data with a newline', () => {
    expect(scanText('data: one\ndata: two\ndata: three\n\n')).toEqual([
      { data: 'one\ntwo\nthree' },
    ])
  })

  it('keeps event, id, and a numeric retry on the frame', () => {
    expect(scanText('event: delta\nid: 7\nretry: 1500\ndata: x\n\n')).toEqual([
      { event: 'delta', id: '7', retry: 1500, data: 'x' },
    ])
  })

  it('ignores comments and unknown fields', () => {
    expect(scanText(': heartbeat\n\n')).toEqual([])
    expect(scanText('foo: bar\n\n')).toEqual([])
    expect(scanText('retry: not-a-number\n\n')).toEqual([])
  })

  it('discards an incomplete trailing frame', () => {
    // No blank line, so the frame never dispatches. The SSE specification
    // requires an incomplete event to be discarded.
    expect(scanText('data: unfinished\n')).toEqual([])
  })

  it('splits a multi-byte UTF-8 character across chunks without corruption', () => {
    // U+20AC is E2 82 AC; one-byte chunks guarantee the split.
    expect(scanText('data: €\n\n', 1)).toEqual([{ data: '€' }])
    // A four-byte character, split at every possible boundary.
    expect(scanText('data: 😀\n\n', 1)).toEqual([{ data: '😀' }])
  })

  it('never throws on adversarial bytes and always terminates', () => {
    let state = 0x1234_5678
    const next = (): number => {
      state ^= state << 13
      state ^= state >> 17
      state ^= state << 5
      return state >>> 0
    }
    for (let round = 0; round < 200; round++) {
      const bytes = new Uint8Array(256)
      for (let index = 0; index < bytes.length; index++) bytes[index] = next() & 0xff
      expect(() => scan(bytes, 1 + (round % 7))).not.toThrow()
    }
  })

  it('parses CR-only line endings, which the SSE grammar permits', () => {
    // SSE §9.2.4: a line ends with CRLF, LF, or CR. A decoder that splits on
    // "\n\n" (blank-line splitting) sees no frame in this stream at all.
    expect(scanText('data: cr\r\r')).toEqual([{ data: 'cr' }])
    // The same stream split inside the CR pair, so the CR state has to carry
    // across a chunk boundary.
    expect(scanText('event: e\rdata: cr\r\r', 1)).toEqual([{ event: 'e', data: 'cr' }])
  })

  it('accepts a 1 MiB line and refuses one above the bound', () => {
    // The design's bound is 1 MiB per line. The deleted usage observer
    // disabled itself at 64 KiB, so a legitimate long `data:` line lost its
    // usage row; the shared scanner must hold the real bound.
    const payload = 'x'.repeat(1024 * 1024 - 'data: '.length)
    const atBound = scan(encoder.encode(`data: ${payload}\n\n`), 65_536)
    expect(atBound).toHaveLength(1)
    expect(atBound[0]?.data).toHaveLength(payload.length)

    const overBound = `data: ${'x'.repeat(1024 * 1024)}\n\n`
    expect(() => scan(encoder.encode(overBound), 65_536)).toThrow(/1 MiB|1048576-byte|exceeds/)
  })

  it('bounds an over-long line instead of buffering without limit', () => {
    // R7: buffers are bounded. An upstream that never emits a newline must
    // not be able to grow the scanner without limit.
    const overLong = `data: ${'x'.repeat(2 * 1024 * 1024)}\n\n`
    let outcome: 'bounded' | 'accepted' = 'accepted'
    try {
      const events = scanText(overLong, 4096)
      if (events.length === 0) outcome = 'bounded'
    } catch {
      outcome = 'bounded'
    }
    expect(outcome).toBe('bounded')
  })
})
