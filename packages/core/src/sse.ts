// SPDX-License-Identifier: Apache-2.0
/**
 * The SSE grammar.
 *
 * One hand-written, incremental **byte-level** state machine for
 * `text/event-stream`, shared by every consumer in the workspace: the provider
 * adapter's chat stream and the HTTP layer's Anthropic passthrough. It never
 * regex-splits the stream: it walks raw bytes, finds frame
 * boundaries at CR/LF, carries a partial line across `push()` calls, and
 * decodes a line only once it is complete. That last property is what makes
 * multi-byte UTF-8 safe without a streaming decoder — a `0x0A` or `0x0D` byte
 * can never appear inside a UTF-8 continuation sequence, so a complete line is
 * always a complete character sequence.
 *
 * Two consumers, one grammar:
 *
 * | Consumer | Uses | Why |
 * |---|---|---|
 * | `@aifudogs/gateway-provider` | {@link SSEByteScanner} | the chat/OpenAI stream, with the optional N-API finder |
 * | `@aifudogs/gateway-http` | {@link parseSSEStream} with `keepRaw` | the Anthropic relay, which inspects and re-renders frames |
 *
 * The native accelerator is *not* loaded here: a lower layer may not
 * reach into the provider package. The provider injects its `findNewlines`
 * walk as {@link SSEByteScannerOptions.newlineFinder}; the grammar — and the
 * CR arm the native walk does not report — stays in this file either way, so
 * the two paths differ only in speed.
 */

/** One decoded SSE event. */
export interface SSEEvent {
  /** The `event:` field, when present. */
  readonly event?: string
  /** The `data:` field, with the joined multi-line payload. */
  readonly data: string
  /** The `id:` field, when present. */
  readonly id?: string
  /** The `retry:` field, when present. */
  readonly retry?: number
  /**
   * The frame's lines without the terminating blank line, joined with `\n`.
   *
   * Present only when {@link SSEByteScannerOptions.keepRaw} is set. It is the
   * relay consumer's contract: a frame that no inspector rewrote is written
   * back exactly as it arrived, rather than re-rendered from its fields.
   */
  readonly raw?: string
}

/** The parser's per-frame accumulator. */
interface Frame {
  event?: string
  data: string[]
  id?: string
  retry?: number
}

/** The byte values the state machine cares about. */
const LF = 0x0a
const CR = 0x0d

/** The default per-line bound: 1 MiB. */
export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024

/** The default per-frame bound: 4 MiB. */
export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024

/** The scanner construction options. */
export interface SSEByteScannerOptions {
  /**
   * The line-boundary finder, injected so an accelerator can own the hot loop.
   *
   * It reports the index of every `\n` in the chunk (and may report `\r` too).
   * The scanner always adds the `\r` indices itself, because the SSE grammar
   * treats a lone CR as a terminator and the accelerated walk does not report
   * one. Defaults to the JS walk over both bytes.
   */
  readonly newlineFinder?: (chunk: Uint8Array) => readonly number[]
  /**
   * The maximum bytes one line may hold before the scanner refuses it.
   * Defaults to {@link DEFAULT_MAX_LINE_BYTES}.
   */
  readonly maxLineBytes?: number
  /**
   * The maximum bytes one frame may hold before the scanner refuses it.
   * Defaults to {@link DEFAULT_MAX_FRAME_BYTES}. A frame that grows past the
   * bound is a hostile or broken upstream, not a reason to buffer without
   * limit.
   */
  readonly maxFrameBytes?: number
  /**
   * Keep every frame's text and dispatch data-less frames, for a relay.
   *
   * A relay must reproduce bytes an inspector did not rewrite, including a
   * frame that carries only an `event:` field (`event: ping`) and a final
   * frame the provider did not terminate with a blank line. The default is
   * the specification's behaviour: a data-less frame is not an event and an
   * incomplete trailing frame is discarded.
   */
  readonly keepRaw?: boolean
}

/**
 * A stream that exceeded a line or frame bound.
 *
 * It is a named error so a relay can tell "this upstream is hostile" from a
 * transport fault and degrade the side channel instead of the response.
 */
export class SSEBoundError extends Error {
  /** Which bound was exceeded. */
  readonly unit: 'line' | 'frame'
  /** The bound that was exceeded, in bytes. */
  readonly limit: number

  constructor(unit: 'line' | 'frame', limit: number) {
    super(`the SSE ${unit} exceeds the ${limit}-byte bound`)
    this.name = 'SSEBoundError'
    this.unit = unit
    this.limit = limit
  }
}

/**
 * The production scanner: an incremental byte-level state machine.
 *
 * The scanner is deliberately allocation-light on the hot path. A partial
 * line is a growable byte array; a complete line is decoded once and handed
 * to the frame accumulator; a blank line dispatches the frame.
 *
 * Finding the line boundaries is the hot loop, so a consumer may delegate it
 * to an accelerator through {@link SSEByteScannerOptions.newlineFinder}. The
 * SSE grammar stays here either way, so the two paths differ only in speed.
 */
export class SSEByteScanner {
  /** The bytes of the line currently being assembled. */
  private line: number[] = []
  /** The frame currently being accumulated. */
  private frame: Frame = { data: [] }
  /** The bounds. */
  private readonly maxLineBytes: number
  private readonly maxFrameBytes: number
  /** Whether the previous chunk ended on a CR that a CRLF may complete. */
  private previousWasCR = false
  /** The injected boundary finder, when one was supplied. */
  private readonly newlineFinder: ((chunk: Uint8Array) => readonly number[]) | undefined
  /** Whether to keep frame text and data-less frames (the relay contract). */
  private readonly keepRaw: boolean
  /** The decoded lines of the frame being accumulated (relay only). */
  private frameLines: string[] = []
  /** The bytes of the frame being accumulated, for the frame bound. */
  private frameBytes = 0

  constructor(options: SSEByteScannerOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    this.newlineFinder = options.newlineFinder
    this.keepRaw = options.keepRaw ?? false
  }

  /**
   * Feed raw bytes, returning the events they completed.
   * @param chunk - the bytes.
   * @returns the completed events, in order.
   */
  push(chunk: Uint8Array): SSEEvent[] {
    const events: SSEEvent[] = []
    // The SSE grammar accepts CRLF, LF, and CR. An accelerator reports LF for
    // speed; CR is added here so a CR-only stream is not silently dropped.
    const boundaries = this.newlineFinder === undefined
      ? jsBoundaries(chunk)
      : mergeBoundaries(this.newlineFinder(chunk), jsCarriageReturns(chunk))
    let start = 0
    let lastWasCR = false
    for (const boundary of boundaries) {
      const index = boundary as number
      // The LF of a CRLF pair is part of the same terminator. A CR at the end
      // of the previous chunk leaves the same state for this chunk's first LF.
      if (lastWasCR && index === start && chunk[index] === LF) {
        start = index + 1
        lastWasCR = false
        continue
      }
      if (this.previousWasCR && index === 0 && start === 0 && chunk[index] === LF) {
        start = 1
        this.previousWasCR = false
        continue
      }
      // A newline ends the line. Append the bytes before it to a pending
      // partial line, decode, and consume.
      this.append(chunk, start, index)
      this.consumeLine(events)
      start = index + 1
      lastWasCR = chunk[index] === CR
    }
    if (start < chunk.length) this.append(chunk, start, chunk.length)
    this.previousWasCR = chunk.length > 0 && chunk[chunk.length - 1] === CR
    return events
  }

  /**
   * Finish the scan.
   *
   * By default a trailing incomplete line is processed and an incomplete frame
   * is discarded, as the SSE specification requires. With
   * {@link SSEByteScannerOptions.keepRaw} the incomplete trailing frame is
   * flushed instead, because a relay must not drop bytes it cannot prove the
   * client never needed.
   * @returns any event the final line completed.
   */
  end(): SSEEvent[] {
    const events: SSEEvent[] = []
    if (this.line.length > 0) this.consumeLine(events)
    if (this.keepRaw) this.dispatch(events)
    this.discard()
    return events
  }

  /** Append a byte range to the pending line, enforcing the bounds. */
  private append(chunk: Uint8Array, start: number, end: number): void {
    const count = end - start
    if (this.line.length + count > this.maxLineBytes) {
      throw new SSEBoundError('line', this.maxLineBytes)
    }
    if (this.frameBytes + this.line.length + count > this.maxFrameBytes) {
      throw new SSEBoundError('frame', this.maxFrameBytes)
    }
    for (let index = start; index < end; index++) this.line.push(chunk[index]!)
  }

  /** Decode and consume the pending line. */
  private consumeLine(events: SSEEvent[]): void {
    // A CRLF terminator leaves a trailing CR on the line.
    if (this.line.length > 0 && this.line[this.line.length - 1] === CR) this.line.pop()
    const bytes = this.line.length
    const line = decodeUtf8(Uint8Array.from(this.line))
    this.line = []
    // The frame bound counts bytes, not UTF-16 units, so a multi-byte line
    // cannot slip past it.
    this.frameBytes += bytes + 1
    this.consume(line, events)
  }

  /** Process one decoded line. */
  private consume(rawLine: string, events: SSEEvent[]): void {
    // A UTF-8 BOM may prefix the stream; it is not part of the first field.
    const line = rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine
    if (line.length === 0) {
      // The blank line terminates the frame; it is not part of its text.
      this.dispatch(events)
      return
    }
    if (this.keepRaw) this.frameLines.push(rawLine)
    // A comment (`: heartbeat`) is not an event; it is how a keep-alive
    // survives an idle intermediary.
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'event':
        this.frame.event = value
        return
      case 'data':
        this.frame.data.push(value)
        return
      case 'id':
        this.frame.id = value
        return
      case 'retry': {
        const retry = Number(value)
        if (Number.isInteger(retry)) this.frame.retry = retry
        return
      }
      default:
        // Unknown fields are ignored, per the specification.
        return
    }
  }

  /** Emit the accumulated frame, if it carries data (or text, for a relay). */
  private dispatch(events: SSEEvent[]): void {
    const frame = this.frame
    const raw = this.keepRaw ? this.frameLines.join('\n') : undefined
    this.frame = { data: [] }
    this.frameLines = []
    this.frameBytes = 0
    if (frame.data.length === 0) {
      // The specification does not dispatch a data-less frame; a relay still
      // carries it (`event: ping`), so its bytes survive.
      if (raw === undefined || raw.trim().length === 0) return
      events.push({
        ...(frame.event !== undefined ? { event: frame.event } : {}),
        data: '',
        ...(frame.id !== undefined ? { id: frame.id } : {}),
        ...(frame.retry !== undefined ? { retry: frame.retry } : {}),
        raw,
      })
      return
    }
    events.push({
      ...(frame.event !== undefined ? { event: frame.event } : {}),
      data: frame.data.join('\n'),
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      ...(frame.retry !== undefined ? { retry: frame.retry } : {}),
      ...(raw === undefined ? {} : { raw }),
    })
  }

  /** Drop the accumulated frame. */
  private discard(): void {
    this.frame = { data: [] }
    this.frameLines = []
    this.frameBytes = 0
  }
}

/** Decode a complete line, which is guaranteed to be a whole UTF-8 sequence. */
const decoder = new TextDecoder('utf-8')
function decodeUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

/** Every CR or LF index in a chunk, in order — the pure-JS hot loop. */
function jsBoundaries(chunk: Uint8Array): number[] {
  const found: number[] = []
  for (let index = 0; index < chunk.length; index++) {
    const byte = chunk[index]
    if (byte === LF || byte === CR) found.push(index)
  }
  return found
}

/** Every CR index, for merging with an accelerator's LF list. */
function jsCarriageReturns(chunk: Uint8Array): number[] {
  const found: number[] = []
  for (let index = 0; index < chunk.length; index++) {
    if (chunk[index] === CR) found.push(index)
  }
  return found
}

/** Merge two index lists into one ordered list without duplicates. */
function mergeBoundaries(left: readonly number[], right: readonly number[]): number[] {
  const merged: number[] = []
  let a = 0
  let b = 0
  while (a < left.length || b < right.length) {
    const nextLeft = a < left.length ? left[a]! : Number.POSITIVE_INFINITY
    const nextRight = b < right.length ? right[b]! : Number.POSITIVE_INFINITY
    if (nextLeft < nextRight) {
      merged.push(nextLeft)
      a++
    } else if (nextRight < nextLeft) {
      merged.push(nextRight)
      b++
    } else {
      merged.push(nextLeft)
      a++
      b++
    }
  }
  return merged
}

/**
 * Scan an SSE byte stream into events.
 * @param source - the raw bytes.
 * @param options - the scanner options, including the injected finder.
 * @returns the decoded events.
 */
export async function* parseSSEStream(
  source: AsyncIterable<Uint8Array>,
  options: SSEByteScannerOptions = {},
): AsyncGenerator<SSEEvent> {
  const scanner = new SSEByteScanner(options)
  for await (const chunk of source) {
    for (const event of scanner.push(chunk)) yield event
  }
  for (const event of scanner.end()) yield event
}
