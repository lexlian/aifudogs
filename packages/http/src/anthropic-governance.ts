// SPDX-License-Identifier: Apache-2.0
/**
 * The Anthropic Messages governance codec (D-C06-1).
 *
 * A route may not opt out of governance by speaking a different dialect. This
 * module is the protocol half of that promise: it turns an Anthropic Messages
 * body into the canonical {@link GatewayRequest} the phases inspect, writes the
 * (possibly revised) text back into the wire body, and decodes an SSE response
 * into the canonical deltas the chunk waterfall inspects.
 *
 * It deliberately does **not** re-implement decoding or rendering. Frames come
 * from the shared SSE grammar in `@aifudogs/gateway-core`, and an event
 * that no inspector rewrote is relayed byte for byte; only a `revise` decision
 * re-serialises the one JSON frame whose text changed.
 */

import { GatewayError, SSEBoundError, SSEByteScanner, canonicalFromClasses, normalizeUsage } from '@aifudogs/gateway-core'
import type { ChatMessage, GatewayRequest, SSEEvent, StreamChunk, TokenUsage } from '@aifudogs/gateway-core'
import { runChunkWaterfall } from '@aifudogs/gateway-plugin'
import type { ChunkInspector, ChunkInspectorFailure, RequestScope } from '@aifudogs/gateway-plugin'
import { isChunkAbort } from './outcome.ts'

/** One decoded SSE event, carrying the frame text a relay writes back. */
export interface SseEvent extends SSEEvent {
  /** The frame as it arrived, without its terminating blank line. */
  readonly raw: string
}

/** What the governed decoder produced: a frame, or bytes it cannot decode. */
export type DecodedSse =
  | { readonly kind: 'event'; readonly event: SseEvent }
  | { readonly kind: 'raw'; readonly bytes: Uint8Array }

/** The governed decoder's options; the bounds are the shared scanner's. */
export interface DecodeSseOptions {
  /** The per-line bound; defaults to the scanner's 1 MiB. */
  readonly maxLineBytes?: number
  /** The per-frame bound; defaults to the scanner's 4 MiB. */
  readonly maxFrameBytes?: number
}

/** Widen a core event with the frame text the relay contract needs. */
function relayEvent(event: SSEEvent): SseEvent {
  return { ...event, raw: event.raw ?? '' }
}

/**
 * Decode an SSE byte stream into frames for the governed relay.
 *
 * It is the core scanner in `keepRaw` mode, so the grammar — CRLF, CR-only,
 * multi-byte lines, the line and frame bounds — is the same one the provider
 * adapter runs. Nothing is buffered as a growing string: a frame is text only
 * for as long as it takes to inspect it, and the bytes before it are already
 * on the wire.
 *
 * A frame that exceeds a bound yields the raw chunk it arrived in and hands
 * the rest of the stream back untouched, so the relay continues while the
 * governance side channel stops visibly, never silently.
 * @param source - the upstream bytes.
 * @param options - the bounds to apply.
 * @returns each frame, or the bytes that could not be decoded.
 */
export async function* decodeSseStream(
  source: AsyncIterable<Uint8Array>,
  options: DecodeSseOptions = {},
): AsyncGenerator<DecodedSse> {
  const scanner = new SSEByteScanner({ ...options, keepRaw: true })
  for await (const chunk of source) {
    let events: SSEEvent[]
    try {
      events = scanner.push(chunk)
    } catch (error) {
      if (!(error instanceof SSEBoundError)) throw error
      yield { kind: 'raw', bytes: chunk }
      for await (const rest of source) yield { kind: 'raw', bytes: rest }
      return
    }
    for (const event of events) yield { kind: 'event', event: relayEvent(event) }
  }
  for (const event of scanner.end()) yield { kind: 'event', event: relayEvent(event) }
}

/**
 * Decode an SSE byte stream into complete events.
 *
 * The same decoder as {@link decodeSseStream}, for a caller that only wants
 * the frames. The decode stops at the first frame that exceeds a boundary; a
 * relay must use {@link decodeSseStream} so the bytes it could not decode are
 * still written.
 * @param source - the upstream bytes.
 * @param options - the bounds to apply.
 * @returns the complete events, in order.
 */
export async function* decodeSseEvents(
  source: AsyncIterable<Uint8Array>,
  options: DecodeSseOptions = {},
): AsyncGenerator<SseEvent> {
  for await (const item of decodeSseStream(source, options)) {
    if (item.kind === 'raw') return
    yield item.event
  }
}

/**
 * Render one event in the Anthropic wire shape.
 * @param event - the event name.
 * @param payload - the JSON payload.
 * @returns the frame, including its terminating blank line.
 */
export function renderSseEvent(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** The Anthropic usage facts a stream reports, folded event by event. */
export interface AnthropicUsageState {
  /** The usage counts seen so far, last value per field. */
  readonly counts: Readonly<Record<string, number>>
  /** The cache-creation TTL split, when the provider reported one. */
  readonly cacheCreation?: {
    readonly ephemeral_5m_input_tokens?: number
    readonly ephemeral_1h_input_tokens?: number
  }
  /** Whether `message_stop` was seen, so the counts are final. */
  readonly complete: boolean
}

/** The fold's starting state. */
export const ANTHROPIC_USAGE_INITIAL: AnthropicUsageState = { counts: {}, complete: false }

/** The usage fields the Anthropic wire shape bills. */
const USAGE_COUNT_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const

/** Whether a wire value is a usable token count. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Read one Anthropic `usage` object into the fold.
 *
 * A malformed count is ignored rather than zeroed: the provider's usage block
 * is the billing truth, and a field it did not state must not become a
 * number the gateway invented.
 */
function withUsage(state: AnthropicUsageState, value: unknown): AnthropicUsageState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return state
  const usage = value as Record<string, unknown>
  let counts: Record<string, number> | undefined
  for (const key of USAGE_COUNT_FIELDS) {
    const count = usage[key]
    if (!isCount(count)) continue
    counts ??= { ...state.counts }
    counts[key] = count
  }
  let cacheCreation = state.cacheCreation
  const creation = usage.cache_creation
  if (typeof creation === 'object' && creation !== null && !Array.isArray(creation)) {
    const record = creation as Record<string, unknown>
    const fiveMinute = record.ephemeral_5m_input_tokens
    const oneHour = record.ephemeral_1h_input_tokens
    cacheCreation = {
      ...(isCount(fiveMinute) ? { ephemeral_5m_input_tokens: fiveMinute } : {}),
      ...(isCount(oneHour) ? { ephemeral_1h_input_tokens: oneHour } : {}),
    }
  }
  const details = usage.output_tokens_details
  if (typeof details === 'object' && details !== null && !Array.isArray(details)) {
    const thinking = (details as Record<string, unknown>).thinking_tokens
    if (isCount(thinking)) {
      counts ??= { ...state.counts }
      counts.thinking_tokens = thinking
    }
  }
  if (counts === undefined && cacheCreation === state.cacheCreation) return state
  return {
    ...state,
    ...(counts === undefined ? {} : { counts }),
    ...(cacheCreation === undefined ? {} : { cacheCreation }),
  }
}

/**
 * Fold one decoded event into the usage state.
 *
 * `message_start` carries the prompt-side counts (with the cache-creation TTL
 * split), `message_delta` carries the output counts, and `message_stop` is the
 * terminal signal: until it arrives the counts are provisional.
 * @param state - the state so far.
 * @param event - the decoded event.
 * @returns the next state.
 */
export function observeAnthropicUsage(state: AnthropicUsageState, event: SSEEvent): AnthropicUsageState {
  if (state.complete || event.data.length === 0) return state
  let payload: Record<string, unknown> | undefined
  try {
    const parsed: unknown = JSON.parse(event.data)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    // A malformed provider event carries no usage; the bytes are relayed as
    // they arrived, so the client still sees what the provider said.
    return state
  }
  const type = event.event !== undefined && event.event.length > 0
    ? event.event
    : typeof payload?.type === 'string' ? payload.type : ''
  if (type === 'message_start') {
    const message = payload?.message
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return state
    return withUsage(state, (message as Record<string, unknown>).usage)
  }
  if (type === 'message_delta') return withUsage(state, payload?.usage)
  if (type === 'message_stop') return { ...state, complete: true }
  return state
}

/**
 * The canonical usage the stream reported, once it is complete.
 * @param state - the folded state.
 * @returns the canonical usage, or `undefined` when the stream did not state it.
 */
export function anthropicUsage(state: AnthropicUsageState): TokenUsage | undefined {
  if (!state.complete) return undefined
  if (state.counts.input_tokens === undefined || state.counts.output_tokens === undefined) return undefined
  return canonicalFromClasses(normalizeUsage('anthropic', {
    ...state.counts,
    ...(state.cacheCreation === undefined ? {} : { cache_creation: state.cacheCreation }),
  }))
}

/** A parsed Messages body, mutable where the guardrail may revise it. */
interface MutableBlock {
  type?: unknown
  text?: unknown
  content?: unknown
  id?: unknown
  name?: unknown
  input?: unknown
}

/** A parsed Messages message. */
interface MutableMessage {
  role?: unknown
  content?: unknown
}

/** A parsed Messages body. */
interface MutableBody {
  model?: unknown
  system?: unknown
  messages?: unknown
  tools?: unknown
}

/** The codec's result: the canonical request and the write-back. */
export interface MessagesCodec {
  /** The request the governance phases inspect. */
  readonly request: GatewayRequest
  /**
   * The wire body the codec parsed, mutated in place by `writeBack()`.
   * The caller re-serialises this, not a second parse of the raw bytes, so a
   * `revise` decision is what the provider receives.
   */
  readonly body: unknown
  /**
   * Write any revised text back into the wire body.
   * @returns true when at least one value changed, so the caller re-serialises.
   */
  writeBack(): boolean
}

/** One text applier: push a revised chat message back into the body. */
type Applier = (message: ChatMessage) => boolean

/**
 * Turn a Messages body into the canonical request the phases inspect.
 *
 * Every text block, system block, tool-result string and tool-use input
 * becomes part of the canonical conversation, and each one carries an applier
 * that writes a revised value back to its original position. That is what makes
 * `revise` mean something on this route instead of silently inspecting a copy.
 * @param raw - the request body as the client sent it.
 * @param requestId - the gateway request id.
 * @param model - the model the body names.
 * @param principal - the admitted principal.
 * @returns the canonical request and the write-back.
 * @throws {GatewayError} `invalid_request` when the body is not an object with
 * a `messages` array: a malformed client body is a client fault, not a 500.
 */
export function messagesCodec(
  raw: string,
  requestId: string,
  model: string,
  principal: GatewayRequest['principal'],
): MessagesCodec {
  const body = JSON.parse(raw) as MutableBody
  if (typeof body !== 'object' || body === null || !Array.isArray(body.messages)) {
    throw new GatewayError('invalid_request', 'the Messages body does not carry a messages array')
  }
  const messages: ChatMessage[] = []
  const appliers: Applier[] = []

  const system = body.system
  if (typeof system === 'string') {
    messages.push({ role: 'system', content: system })
    appliers.push((message) => {
      if (body.system === message.content) return false
      body.system = message.content
      return true
    })
  } else if (Array.isArray(system)) {
    for (const block of system as MutableBlock[]) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      messages.push({ role: 'system', content: block.text })
      appliers.push((message) => {
        if (block.text === message.content) return false
        block.text = message.content
        return true
      })
    }
  }

  for (const message of body.messages as MutableMessage[]) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    if (typeof message.content === 'string') {
      messages.push({ role, content: message.content })
      appliers.push((chat) => {
        if (message.content === chat.content) return false
        message.content = chat.content
        return true
      })
      continue
    }
    if (!Array.isArray(message.content)) continue
    for (const block of message.content as MutableBlock[]) {
      if (block.type === 'text' && typeof block.text === 'string') {
        messages.push({ role, content: block.text })
        appliers.push((chat) => {
          if (block.text === chat.content) return false
          block.text = chat.content
          return true
        })
        continue
      }
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        const input = block.input ?? {}
        const serialised = JSON.stringify(input)
        messages.push({
          role: 'assistant',
          content: '',
          toolCalls: [{ id: String(block.id ?? ''), name: block.name, arguments: serialised }],
        })
        appliers.push((chat) => {
          const args = chat.toolCalls?.[0]?.arguments
          if (args === undefined || args === serialised) return false
          let parsed: unknown
          try {
            parsed = JSON.parse(args)
          } catch {
            return false
          }
          block.input = parsed
          return true
        })
        continue
      }
      if (block.type === 'tool_result' && typeof block.content === 'string') {
        messages.push({ role: 'user', content: block.content })
        appliers.push((chat) => {
          if (block.content === chat.content) return false
          block.content = chat.content
          return true
        })
      }
    }
  }

  const request: GatewayRequest = {
    requestId,
    action: 'messages:complete',
    model,
    messages,
    ...(Array.isArray(body.tools) ? { parameters: { tools: body.tools } } : {}),
    stream: true,
    ...(principal === undefined ? {} : { principal }),
    metadata: new Map(),
  }

  return {
    request,
    body,
    writeBack() {
      let changed = false
      for (let index = 0; index < appliers.length; index++) {
        const chat = request.messages[index]
        if (chat === undefined) continue
        if (appliers[index]!(chat)) changed = true
      }
      return changed
    },
  }
}

/** What inspecting one streamed event decided. */
export interface EventVerdict {
  /** The frame to relay, when the event was rewritten. */
  readonly frame?: string
  /** The inspected text (rewritten or original), for the response digest. */
  readonly text?: string
  /** The block reason, when a guardrail terminated the stream. */
  readonly blocked?: string
}

/** The `reason` of a blocked waterfall, without its namespaced prefix. */
export function blockReason(error: unknown): string {
  return isChunkAbort(error)
    ? error.reason
    : 'the content guardrail could not evaluate the response'
}

/**
 * Run one decoded delta through the chunk waterfall.
 * @returns the chunk after every inspector's verdict.
 * @throws {ChunkAbort} when an inspector blocks the stream.
 */
async function inspectChunk(
  chunk: StreamChunk,
  inspectors: readonly ChunkInspector[],
  scope: RequestScope,
  onFailure?: (failure: ChunkInspectorFailure) => void,
): Promise<StreamChunk> {
  let next = chunk
  // The waterfall is stateless; a one-item source keeps the ordering and the
  // abort semantics identical to the chat route without a second loop.
  for await (const out of runChunkWaterfall((async function* () { yield chunk })(), inspectors, scope, onFailure)) {
    next = out
  }
  return next
}

/**
 * Inspect one Anthropic SSE event.
 *
 * Only `content_block_delta` frames carry model text: `text_delta` is answer
 * text, `thinking_delta` is reasoning content. Every other frame (message
 * start/delta/stop, content-block start/stop) is relayed byte for byte, so a
 * `revise` decision re-serialises exactly one frame.
 * @param event - the decoded frame.
 * @param inspectors - the ordered chunk inspectors.
 * @param scope - the request scope.
 * @returns the frame to relay, the inspected text, or a block reason.
 */
export async function inspectMessageEvent(
  event: SseEvent,
  inspectors: readonly ChunkInspector[],
  scope: RequestScope,
  onFailure?: (failure: ChunkInspectorFailure) => void,
): Promise<EventVerdict> {
  if (event.event !== 'content_block_delta' || event.data.length === 0) return {}
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(event.data) as Record<string, unknown>
  } catch {
    return {}
  }
  const delta = payload.delta as Record<string, unknown> | undefined
  const text = delta?.text
  if (typeof text !== 'string') return {}
  const channel = delta?.type === 'text_delta'
    ? 'text'
    : delta?.type === 'thinking_delta' ? 'reasoning' : undefined
  if (channel === undefined) return {}
  const index = typeof payload.index === 'number' ? payload.index : 0
  const chunk: StreamChunk = channel === 'text'
    ? { type: 'text-delta', index, text }
    : { type: 'reasoning-delta', index, text }
  let next: StreamChunk
  try {
    next = await inspectChunk(chunk, inspectors, scope, onFailure)
  } catch (error) {
    return { blocked: blockReason(error) }
  }
  const revised = next.type === 'text-delta' || next.type === 'reasoning-delta' ? next.text : text
  if (revised === text) return { text }
  const rewritten: Record<string, unknown> = { ...payload, delta: { ...delta, text: revised } }
  return {
    frame: renderSseEvent(event.event ?? 'content_block_delta', rewritten),
    text: revised,
  }
}

/** What inspecting a non-streamed Messages body decided. */
export interface JsonVerdict {
  /**
   * The body to relay, present only when a value changed.
   *
   * An absent body means "relay the original bytes": re-serialising an
   * untouched response would change the provider's formatting for no reason.
   */
  readonly json?: unknown
  /** The block reason, when a guardrail refused the response. */
  readonly blocked?: string
}

/**
 * Inspect a non-streamed Messages response.
 *
 * A `stream: false` request answers with one JSON body; the text blocks are
 * still model output and are inspected like deltas. The body is inspected
 * before any response head exists, so a block is a proper HTTP error rather
 * than a truncated body.
 * @param json - the parsed response.
 * @param inspectors - the ordered chunk inspectors.
 * @param scope - the request scope.
 * @returns the (possibly rewritten) body, or a block reason.
 */
export async function inspectMessageJson(
  json: unknown,
  inspectors: readonly ChunkInspector[],
  scope: RequestScope,
  onFailure?: (failure: ChunkInspectorFailure) => void,
): Promise<JsonVerdict> {
  const content = (json as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return {}
  const blocks = content as Array<Record<string, unknown>>
  let changed = false
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    let next: StreamChunk
    try {
      next = await inspectChunk({ type: 'text-delta', index, text: block.text }, inspectors, scope, onFailure)
    } catch (error) {
      return { blocked: blockReason(error) }
    }
    const revised = next.type === 'text-delta' ? next.text : block.text
    if (revised !== block.text) {
      block.text = revised
      changed = true
    }
  }
  return changed ? { json: { ...(json as Record<string, unknown>), content: blocks } } : {}
}
