// SPDX-License-Identifier: Apache-2.0
/**
 * The SPA's SSE reader is pinned to ONE corpus with exact expected data.
 * The transport and credential split (D-C09-2, D-C10-5) is untouched — only
 * the frame grammar is asserted here. The data-plane status page was removed
 * (2026-11-26); the distribution reader keeps its own conformance spec.
 */

import { describe, expect, it } from 'vitest'
import { parseBlock } from '../src/app/live.ts'
import {
  SSE_FRAME_CORPUS,
  SSE_STREAM_CORPUS,
  blocksFromChunks,
} from '../../../scripts/lib/sse-conformance.ts'

describe('the SSE frame conformance corpus', () => {
  for (const frame of SSE_FRAME_CORPUS) {
    it(`parses ${frame.name}`, () => {
      const parsed = parseBlock(frame.block)
      expect(parsed.data).toBe(frame.data)
      expect(parsed.id).toBe(frame.id)
      expect(parsed.type).toBe(frame.type ?? 'message')
    })
  }

  for (const stream of SSE_STREAM_CORPUS) {
    it(`frames ${stream.name}`, () => {
      const blocks = blocksFromChunks(stream.chunks)
      expect(blocks.map(block => parseBlock(block).data)).toEqual([...stream.data])
    })
  }
})
