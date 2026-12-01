// SPDX-License-Identifier: Apache-2.0
/**
 * One dependency-free SSE frame conformance corpus.
 *
 * Two surfaces keep their own transport and credential model and therefore
 * their own reader. Only the frame grammar is shared: this corpus pins the
 * exact expected output of the SPA block parser (`parseBlock`) and of the
 * distribution channel's `parseSseBuffer`, plus the `\n\n` frame-buffering
 * rule both implement inline.
 */

/** One block-level case, passed verbatim to both parsers. */
export interface SseFrameCase {
  readonly name: string
  /** The framed block (without the `\n\n` terminator). */
  readonly block: string
  /** The expected `data:` payload — identical for both parsers. */
  readonly data: string
  /** Expected `id:` for the SPA parser. */
  readonly id?: string
  /** Expected `event:` for the SPA parser. */
  readonly type?: string
  /**
   * Explicit expected outcome for the third (distribution) parser,
   * `parseSseBuffer` in `packages/distribution/src/index.ts`.
   *
   * Only `data:`/`event:` semantics are in scope. `id:` and `retry:` are
   * deliberately excluded: a signed policy or registry bundle is identified
   * by the generation/signature inside its JSON payload, not by an SSE `id:`,
   * and `SseFrame` carries no id/retry field. `data: null` means the block emits
   * no frame — `parseSseBuffer` drops data-less blocks (heartbeats/comments),
   * whereas the SPA reader reports an empty `data` string. This is the
   * corpus's one documented divergence; both consumers filter by
   * `event` before reading `data`, so a data-less frame carries no bundle.
   */
  readonly distribution: {
    /** Expected `event:` of the emitted frame (irrelevant when `data` is null). */
    readonly event: string
    /** Expected joined `data:` payload, or null when no frame is emitted. */
    readonly data: string | null
  }
}

export const SSE_FRAME_CORPUS: readonly SseFrameCase[] = [
  { name: 'plain data', block: 'data: hello', data: 'hello', distribution: { event: 'message', data: 'hello' } },
  {
    name: 'comment lines are ignored',
    block: ': keepalive\ndata: hello\n: end',
    data: 'hello',
    distribution: { event: 'message', data: 'hello' },
  },
  {
    name: 'unrecognised fields are ignored',
    block: 'retry: 100\ndata: hello',
    data: 'hello',
    distribution: { event: 'message', data: 'hello' },
  },
  {
    name: 'multiline data joins with LF',
    block: 'data: one\ndata: two\ndata: three',
    data: 'one\ntwo\nthree',
    distribution: { event: 'message', data: 'one\ntwo\nthree' },
  },
  {
    name: 'an empty data line is preserved',
    block: 'data: one\ndata:\ndata: three',
    data: 'one\n\nthree',
    distribution: { event: 'message', data: 'one\n\nthree' },
  },
  {
    name: 'CRLF lines are normalised',
    block: 'data: one\r\ndata: two\r',
    data: 'one\ntwo',
    distribution: { event: 'message', data: 'one\ntwo' },
  },
  {
    name: 'id and event lines do not enter data',
    block: 'id: 42\nevent: ready\ndata: hello',
    data: 'hello',
    id: '42',
    type: 'ready',
    // `id: 42` is ignored by the distribution parser; `event:` is kept.
    distribution: { event: 'ready', data: 'hello' },
  },
  {
    name: 'only the first colon separates field from value',
    block: 'data: hello: world',
    data: 'hello: world',
    distribution: { event: 'message', data: 'hello: world' },
  },
  {
    name: 'only one leading space is stripped',
    block: 'data:  indented',
    data: ' indented',
    distribution: { event: 'message', data: ' indented' },
  },
  {
    name: 'a heartbeat frame carries no data',
    block: ': ping',
    data: '',
    // Documented divergence: no frame is emitted (the SPA reader
    // report an empty `data` string). Both consumers filter by `event` first.
    distribution: { event: 'message', data: null },
  },
  {
    name: 'a line without a colon is ignored',
    block: 'data: hello\nno-colon',
    data: 'hello',
    distribution: { event: 'message', data: 'hello' },
  },
  {
    name: 'id without event keeps the default type',
    block: 'id: 7\ndata: ok',
    data: 'ok',
    id: '7',
    type: 'message',
    // `id: 7` is ignored; the default event is `message`.
    distribution: { event: 'message', data: 'ok' },
  },
]

/** One stream-level case: how a byte stream is split across `reader.read()`. */
export interface SseStreamCase {
  readonly name: string
  readonly chunks: readonly string[]
  readonly data: readonly string[]
}

export const SSE_STREAM_CORPUS: readonly SseStreamCase[] = [
  {
    name: 'two frames split across reads',
    chunks: ['data: on', 'e\ndata: two\n\n: ping\ndata:', ' three\n\n'],
    data: ['one\ntwo', 'three'],
  },
  {
    name: 'a trailing partial frame is not emitted',
    chunks: ['data: one\n\n', 'data: par'],
    data: ['one'],
  },
  {
    name: 'a multiline frame split mid-line with id and event',
    chunks: ['id: 9\nevent: tick\ndata: a', '\ndata: b\n', '\n'],
    data: ['a\nb'],
  },
]

/**
 * The `\n\n` frame-buffering rule both shipped readers implement inline.
 * Feed it the corpus chunks to obtain the blocks each parser receives.
 */
export function blocksFromChunks(chunks: readonly string[]): string[] {
  const blocks: string[] = []
  let buffer = ''
  for (const chunk of chunks) {
    buffer += chunk
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      blocks.push(buffer.slice(0, boundary))
      buffer = buffer.slice(boundary + 2)
      boundary = buffer.indexOf('\n\n')
    }
  }
  return blocks
}


