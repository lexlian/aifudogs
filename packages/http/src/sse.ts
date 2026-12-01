// SPDX-License-Identifier: Apache-2.0
/**
 * The SSE writer.
 *
 * Three properties make a streamed response survive the edge tier:
 *
 * 1. `text/event-stream` with `X-Accel-Buffering: no`, so a correctly
 *    configured intermediary does not buffer it.
 * 2. Backpressure: a `res.write()` that returns `false` waits for `drain`,
 *    so a slow client cannot make the gateway buffer without bound.
 * 3. A comment heartbeat during a generation pause, so an intermediary's idle
 *    timeout does not kill a stream that is merely thinking.
 */

import type { ServerResponse } from 'node:http'

/** The headers every streamed response carries. */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
}

/** The default heartbeat interval, inside the 15–30 s window the plan asks for. */
export const DEFAULT_HEARTBEAT_MS = 15_000

/**
 * Write the SSE response head.
 * @param res - the response.
 */
export function writeSSEHead(res: ServerResponse): void {
  res.writeHead(200, SSE_HEADERS)
}

/**
 * Write one SSE frame, honouring backpressure.
 * @param res - the response.
 * @param text - the frame text.
 */
export async function writeSSE(res: ServerResponse, text: string): Promise<void> {
  if (res.writableEnded || res.destroyed) return
  if (res.write(text)) return
  // Wait for the socket to drain, but never outlive the socket: a client
  // that disconnects while backpressured must release the writer.
  await new Promise<void>((resolve) => {
    const done = (): void => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

/**
 * Write one heartbeat comment.
 * @param res - the response.
 */
export async function writeHeartbeat(res: ServerResponse): Promise<void> {
  await writeSSE(res, ': heartbeat\n\n')
}

/**
 * Wrap a chunk source so a pause emits a heartbeat.
 *
 * The timer runs only while the source is awaiting its next value; a source
 * that is actively producing never sees a heartbeat between its chunks, and
 * overlapping heartbeats are suppressed while one is still being written.
 * @param source - the chunks.
 * @param beat - the heartbeat writer.
 * @param intervalMs - the heartbeat interval.
 * @returns the chunks, with heartbeats during pauses.
 */
export async function* withHeartbeat<T>(
  source: AsyncIterable<T>,
  beat: () => void | Promise<void>,
  intervalMs = DEFAULT_HEARTBEAT_MS,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]()
  try {
    while (true) {
      let beating = false
      const timer = setInterval(() => {
        if (beating) return
        beating = true
        Promise.resolve(beat()).finally(() => {
          beating = false
        })
      }, intervalMs)
      let next: IteratorResult<T>
      try {
        next = await iterator.next()
      } finally {
        clearInterval(timer)
      }
      if (next.done) return
      yield next.value
    }
  } finally {
    await iterator.return?.(undefined)
  }
}

/**
 * Collect an async iterable into an array.
 * @param source - the iterable.
 * @returns its values.
 */
export async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}
