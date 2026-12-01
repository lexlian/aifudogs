import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SSEByteScanner, assertNativeIfRequired, createOracleParser, nativeAvailable } from '@aifudogs/gateway-provider'
import type { SSEEvent } from '@aifudogs/gateway-provider'

/**
 * The scanner-equivalence suite.
 *
 * One recorded corpus, two independent implementations:
 *
 * - the hand-written byte-level scanner;
 * - `eventsource-parser`, a maintained third-party parser.
 *
 * Every chunk split in the corpus — down to one byte at a time — must yield
 * the same events from both. The oracle does not expose the `retry:` field,
 * so equivalence is asserted over the fields the gateway consumes
 * (`event`/`data`/`id`); `retry` has its own test.
 */

const corpusDir = new URL('./fixtures/corpus/', import.meta.url)
const corpus = readdirSync(corpusDir)
  .filter(name => name.endsWith('.sse'))
  .sort()
  .map(name => ({ name, bytes: new Uint8Array(readFileSync(new URL(name, corpusDir))) }))

/** The fields both implementations define. */
function comparable(event: SSEEvent): { event?: string; data: string; id?: string } {
  return {
    ...(event.event !== undefined ? { event: event.event } : {}),
    data: event.data,
    ...(event.id !== undefined ? { id: event.id } : {}),
  }
}

/** Feed one byte stream to the production scanner. */
function scanBytes(scanner: SSEByteScanner, bytes: Uint8Array, chunkSize: number): SSEEvent[] {
  const events: SSEEvent[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    events.push(...scanner.push(bytes.slice(offset, offset + chunkSize)))
  }
  events.push(...scanner.end())
  return events
}

/** Feed the same byte stream to the oracle, decoding incrementally. */
function scanOracle(bytes: Uint8Array, chunkSize: number): SSEEvent[] {
  const decoder = new TextDecoder('utf-8')
  const parser = createOracleParser()
  const events: SSEEvent[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    events.push(...parser.push(decoder.decode(bytes.slice(offset, offset + chunkSize), { stream: true })))
  }
  events.push(...parser.push(decoder.decode()))
  events.push(...parser.end())
  return events
}

describe('the scanners agree', () => {
  it('has a corpus', () => {
    expect(corpus.length).toBeGreaterThanOrEqual(8)
  })

  for (const entry of corpus) {
    it(`agrees on ${entry.name} at every chunk boundary`, () => {
      const whole = scanOracle(entry.bytes, entry.bytes.length || 1).map(comparable)
      for (let size = 1; size <= Math.min(entry.bytes.length, 64); size++) {
        const native = scanBytes(new SSEByteScanner(), entry.bytes, size).map(comparable)
        const oracle = scanOracle(entry.bytes, size).map(comparable)
        expect(native, `${entry.name} byte-split ${size}`).toEqual(oracle)
        expect(native, `${entry.name} vs whole`).toEqual(whole)
      }
    })
  }

  it('parses the retry field that eventsource-parser does not expose', () => {
    const scanner = new SSEByteScanner()
    const events = [
      ...scanner.push(new TextEncoder().encode('retry: 2000\nevent: delta\nid: 7\ndata: x\n\n')),
      ...scanner.end(),
    ]
    expect(events).toEqual([{ event: 'delta', id: '7', retry: 2000, data: 'x' }])
  })

  it('satisfies the native requirement when CI demands it', () => {
    assertNativeIfRequired()
  })

  it.skipIf(!nativeAvailable())('the native and pure-JS walks are byte-identical', () => {
    for (const entry of corpus) {
      for (let size = 1; size <= Math.min(entry.bytes.length, 64); size++) {
        const native = scanBytes(new SSEByteScanner({ native: true }), entry.bytes, size)
        const pure = scanBytes(new SSEByteScanner({ native: false }), entry.bytes, size)
        expect(native, `${entry.name} byte-split ${size}`).toEqual(pure)
      }
    }
  })
})
