// SPDX-License-Identifier: Apache-2.0
/**
 * The distribution channel's `parseSseBuffer` joins the shared
 * hostile-boundary corpus as a third parser. The two console readers
 * already share SSE_FRAME_CORPUS / SSE_STREAM_CORPUS; this pins the third one
 * to the same 12 frame cases with explicit data/event expectations, plus the
 * stream buffering rule and `event: bundle|registry` routing parity.
 *
 * Only `data:`/`event:` semantics are asserted. `id:`/`retry:` are deliberately
 * excluded: a signed policy or registry bundle is identified by its signature
 * and generation inside the JSON payload, not by an SSE `id:`, and SseFrame
 * carries no such field. The one documented divergence is the heartbeat — a
 * data-less block emits no frame here (both consumers filter by `event`
 * before reading `data`), whereas the two console readers report an empty
 * `data` string.
 */
import { describe, expect, it } from 'vitest'
import {
  SSE_FRAME_CORPUS,
  SSE_STREAM_CORPUS,
} from '../../../scripts/lib/sse-conformance.ts'
import { parseSseBuffer } from '../src/index.ts'

describe('parseSseBuffer against the shared SSE conformance corpus', () => {
  for (const frame of SSE_FRAME_CORPUS) {
    it(`parses ${frame.name} with the expected data/event`, () => {
      const parsed = parseSseBuffer(`${frame.block}\n\n`)
      expect(parsed.rest).toBe('')
      if (frame.distribution.data === null) {
        // Documented divergence: a data-less block emits no frame here.
        expect(parsed.frames).toEqual([])
        return
      }
      expect(parsed.frames).toHaveLength(1)
      expect(parsed.frames[0]).toEqual({
        event: frame.distribution.event,
        data: frame.distribution.data,
      })
    })
  }

  for (const stream of SSE_STREAM_CORPUS) {
    it(`frames ${stream.name} with the same buffering rule`, () => {
      let buffer = ''
      const data: string[] = []
      for (const chunk of stream.chunks) {
        buffer += chunk
        const parsed = parseSseBuffer(buffer)
        buffer = parsed.rest
        for (const frame of parsed.frames) data.push(frame.data)
      }
      expect(data).toEqual([...stream.data])
      // Any retained remainder is an unterminated frame kept for the next read,
      // never a complete frame that was silently dropped.
      expect(parseSseBuffer(buffer).frames).toEqual([])
    })
  }

  it('routes only bundle|registry events, leaving the consumer filter unchanged', () => {
    const wire = [
      'event: bundle\ndata: {"generation":"b"}',
      'event: registry\ndata: {"version":1}',
      'event: ping\ndata: {"ignored":true}',
      'data: {"event":"message"}',
    ].join('\n\n') + '\n\n'
    const frames = parseSseBuffer(wire).frames
    expect(frames.map(frame => frame.event)).toEqual(['bundle', 'registry', 'ping', 'message'])
    // The two shipped consumers keep their own coarse selectors; the parser's
    // only job is to hand them the exact `event` string they filter on.
    expect(frames.filter(frame => frame.event === 'bundle').map(frame => frame.data))
      .toEqual(['{"generation":"b"}'])
    expect(frames.filter(frame => frame.event === 'registry').map(frame => frame.data))
      .toEqual(['{"version":1}'])
  })
})
