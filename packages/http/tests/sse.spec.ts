import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { SSE_HEADERS, withHeartbeat } from '@aifudogs/gateway-http'
import type { ServerResponse } from 'node:http'

/** A response double that records what was written. */
function fakeResponse(): ServerResponse & { chunks: string[] } {
  const emitter = new EventEmitter() as unknown as ServerResponse & { chunks: string[] }
  emitter.chunks = []
  emitter.write = ((text: string) => {
    emitter.chunks.push(text)
    return true
  }) as ServerResponse['write']
  return emitter
}

describe('the SSE writer', () => {
  it('publishes the streaming headers the edge tier needs', () => {
    expect(SSE_HEADERS['content-type']).toBe('text/event-stream')
    expect(SSE_HEADERS['x-accel-buffering']).toBe('no')
    expect(SSE_HEADERS['cache-control']).toBe('no-cache')
  })

  it('emits a heartbeat while the source is paused', async () => {
    const res = fakeResponse()
    async function* slow(): AsyncIterable<string> {
      await new Promise(resolve => setTimeout(resolve, 60))
      yield 'chunk'
    }
    const chunks: string[] = []
    for await (const chunk of withHeartbeat(slow(), () => { res.write(': heartbeat\n\n') }, 10)) {
      chunks.push(chunk)
    }
    expect(chunks).toEqual(['chunk'])
    expect(res.chunks.length).toBeGreaterThan(0)
    expect(res.chunks.every(text => text === ': heartbeat\n\n')).toBe(true)
  })

  it('does not heartbeat between chunks that arrive promptly', async () => {
    const res = fakeResponse()
    async function* fast(): AsyncIterable<string> {
      yield 'a'
      yield 'b'
    }
    const chunks: string[] = []
    for await (const chunk of withHeartbeat(fast(), () => { res.write(': heartbeat\n\n') }, 1000)) {
      chunks.push(chunk)
    }
    expect(chunks).toEqual(['a', 'b'])
    expect(res.chunks).toEqual([])
  })

  it('closes the source when the consumer stops early', async () => {
    const res = fakeResponse()
    let closed = false
    async function* endless(): AsyncIterable<string> {
      try {
        let index = 0
        while (true) {
          yield `chunk-${index++}`
        }
      } finally {
        closed = true
      }
    }
    const iterator = withHeartbeat(endless(), () => { res.write(': heartbeat\n\n') }, 1000)
    await iterator.next()
    await iterator.return(undefined)
    expect(closed).toBe(true)
  })
})
