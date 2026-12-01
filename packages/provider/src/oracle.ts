// SPDX-License-Identifier: Apache-2.0
/**
 * The `eventsource-parser` oracle and fallback.
 *
 * Two independent implementations of the SSE specification are kept in the
 * tree on purpose:
 *
 * - {@link SSEByteScanner} is the gateway's hand-written byte-level scanner
 *   (never regex-split a stream).
 * - this adapter wraps `eventsource-parser`, a maintained, independently
 *   written implementation.
 *
 * The equivalence suite feeds one corpus to both and requires identical
 * output. The adapter is small enough to serve as a fallback if a
 * deployment ever needs one, without changing the scanner's contract.
 */

import { createParser } from 'eventsource-parser'
import type { SSEEvent } from './sse.ts'

/** An SSE parser with the same contract as the production scanner. */
export interface SSEOracleParser {
  /**
   * Feed decoded text.
   * @param chunk - the text.
   * @returns the events the chunk completed.
   */
  push(chunk: string): SSEEvent[]
  /**
   * Finish the scan.
   * @returns any trailing event.
   */
  end(): SSEEvent[]
}

/** `eventsource-parser`'s event shape, narrowed to the fields the gateway uses. */
interface OracleEvent {
  readonly event?: string
  readonly data: string
  readonly id?: string
}

/**
 * Wrap `eventsource-parser` behind the scanner's contract.
 * @returns the oracle parser.
 */
export function createOracleParser(): SSEOracleParser {
  let buffered: SSEEvent[] = []
  const parser = createParser({
    onEvent: (event) => {
      const narrowed = event as OracleEvent
      buffered.push({
        ...(narrowed.event !== undefined && narrowed.event !== 'message' ? { event: narrowed.event } : {}),
        data: narrowed.data,
        ...(narrowed.id !== undefined ? { id: narrowed.id } : {}),
      })
    },
  })
  return {
    push(chunk: string): SSEEvent[] {
      parser.feed(chunk)
      const events = buffered
      buffered = []
      return events
    },
    end(): SSEEvent[] {
      // `eventsource-parser` dispatches a frame only on a blank line, which is
      // the specification's own rule; there is no separate end-of-stream
      // dispatch to perform.
      const events = buffered
      buffered = []
      return events
    },
  }
}
