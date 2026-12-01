// SPDX-License-Identifier: Apache-2.0
/**
 * The wire codec.
 *
 * The gateway speaks OpenAI-compatible on the edge and canonical types
 * internally (decision D2). This module is the translation between the two:
 * it parses an inbound `/v1/chat/completions` body into a canonical
 * {@link GatewayRequest}, renders a canonical stream or completion back into
 * the OpenAI wire shape, and derives the request-id and trace context every
 * request carries.
 *
 * The codec is pure logic — parsing and rendering, no I/O — so it lives in
 * `gateway-core`, whose dependency rule it respects.
 */

import { GatewayError } from './errors.ts'
import {
  isCanonicalParameterSpec,
  PARAMETER_SPECS_BY_WIRE,
  unsupportedField,
  type MutableChatParameters,
} from './parameters.ts'
import type {
  ChatMessage,
  ChatParameters,
  ContentPart,
  GatewayRequest,
  StreamChunk,
  TerminalError,
  TokenUsage,
} from './types.ts'

/** A header bag the codec reads request ids from. */
export interface HeaderBag {
  readonly [name: string]: string | string[] | undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// Inbound — OpenAI chat-completion request → canonical request
// ─────────────────────────────────────────────────────────────────────────────

/** A message as the OpenAI wire carries it. */
interface OpenAIMessage {
  role?: unknown
  content?: unknown
  tool_calls?: unknown
  tool_call_id?: unknown
}

/** The roles the canonical model accepts. */
const ROLES = ['system', 'developer', 'user', 'assistant', 'tool'] as const

/** The options a caller may supply to {@link parseChatRequest}. */
export interface ParseChatRequestOptions {
  /**
   * Whether the target model declares the `vision` capability.
   *
   * The codec cannot consult the registry — `gateway-core` stays
   * dependency-free, and capabilities are a registry fact — so the caller
   * supplies the verdict. Defaults to `false`: a content-part array is refused
   * for a model whose vision capability is not declared.
   */
  readonly vision?: boolean
}

/** The fields the codec reads itself, and so never treats as parameters. */
const CORE_FIELDS = new Set(['model', 'messages', 'stream'])

/**
 * Parse an inbound `/v1/chat/completions` body.
 *
 * Every field the canonical model needs is validated here, before anything
 * reaches the plugin runtime: a malformed body fails with a structured
 * `invalid_request` error, never a stack trace.
 *
 * The OpenAI sampling parameters are no longer dropped: the accepted
 * set is the parameter table in `parameters.ts`, parsed onto
 * {@link GatewayRequest.parameters} and forwarded upstream, and any other field
 * is refused by name. A `null` value is treated as absent, which is what an
 * OpenAI SDK serializes an unset optional as.
 * @param body - the request body, already parsed as JSON.
 * @param requestId - the request id the caller derived.
 * @param options - the caller-supplied model capabilities.
 * @returns the canonical request.
 * @throws {GatewayError} when the body is not a valid chat-completion request.
 */
export function parseChatRequest(
  body: unknown,
  requestId: string,
  options: ParseChatRequestOptions = {},
): GatewayRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new GatewayError('invalid_request', 'the request body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  const model = record.model
  if (typeof model !== 'string' || model.length === 0) {
    throw new GatewayError('invalid_request', 'the model field must be a non-empty string')
  }
  const messages = record.messages
  if (!Array.isArray(messages)) {
    throw new GatewayError('invalid_request', 'the messages field must be an array')
  }
  // For a non-streaming request an empty array used to be answered with an
  // empty `choices` list, and for a streaming one with a bare `[DONE]` — a
  // `200` for a request that asked for nothing. A completion needs at least
  // one message, and OpenAI refuses the empty array too.
  if (messages.length === 0) {
    throw new GatewayError('invalid_request', 'the messages field must contain at least one message')
  }
  const vision = options.vision === true
  const normalized = messages.map((message, index) => normalizeMessage(message, index, vision))
  const parameters = parseParameters(record)
  return {
    requestId,
    model,
    messages: normalized,
    stream: record.stream === true,
    ...(parameters !== undefined ? { parameters } : {}),
    metadata: new Map<string, unknown>(),
  }
}

/** Normalize one wire message into the canonical shape. */
function normalizeMessage(message: unknown, index: number, vision: boolean): ChatMessage {
  if (!isRecord(message)) {
    throw new GatewayError('invalid_request', `messages[${index}] must be an object`)
  }
  const wire = message as OpenAIMessage
  const role = wire.role
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    throw new GatewayError('invalid_request', `messages[${index}] has an invalid role`)
  }
  const content = normalizeContent(wire.content, index, vision)
  const base = {
    role: role as ChatMessage['role'],
    content: content.content,
    ...(content.parts !== undefined ? { parts: content.parts } : {}),
  }
  if (role === 'assistant' && wire.tool_calls !== undefined) {
    return { ...base, role: 'assistant', toolCalls: parseToolCalls(wire.tool_calls, index) }
  }
  if (role === 'tool') {
    return { ...base, role: 'tool', toolCallId: stringField(wire.tool_call_id, index, 'tool_call_id') }
  }
  return base
}

/** A message's content, as the string projection plus the structured parts. */
interface NormalizedContent {
  /** The text the model sees; the concatenation of the text parts. */
  readonly content: string
  /** The structured parts, present only for the array form. */
  readonly parts?: readonly ContentPart[]
}

/**
 * Normalize a content field.
 *
 * The string form is returned verbatim, so an ordinary message keeps exactly
 * the shape it had before. The array form is accepted only when the caller
 * declared the model vision-capable, and every part must be `text` or
 * `image_url`; anything else is refused with the part's index in the details.
 */
function normalizeContent(content: unknown, index: number, vision: boolean): NormalizedContent {
  if (content === null || content === undefined) return { content: '' }
  if (typeof content === 'string') return { content }
  if (!Array.isArray(content)) {
    throw new GatewayError('invalid_request', `messages[${index}].content must be a string or an array of content parts`, { index })
  }
  if (!vision) {
    throw new GatewayError(
      'invalid_request',
      `messages[${index}].content is a content-part array, but the model does not declare the vision capability`,
      { index, capability: 'vision' },
    )
  }
  const parts = content.map((part, partIndex) => parseContentPart(part, index, partIndex))
  const text = parts
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('')
  return { content: text, parts }
}

/** Parse one content part, naming the part's index in a failure. */
function parseContentPart(part: unknown, messageIndex: number, partIndex: number): ContentPart {
  const path = `messages[${messageIndex}].content[${partIndex}]`
  const details = { index: messageIndex, part: partIndex }
  if (!isRecord(part)) {
    throw new GatewayError('invalid_request', `${path} must be an object`, details)
  }
  if (part.type === 'text') {
    if (typeof part.text !== 'string') {
      throw new GatewayError('invalid_request', `${path}.text must be a string`, details)
    }
    return { type: 'text', text: part.text }
  }
  if (part.type === 'image_url') {
    const image = part.image_url
    if (!isRecord(image) || typeof image.url !== 'string' || image.url.length === 0) {
      throw new GatewayError('invalid_request', `${path}.image_url.url must be a non-empty string`, details)
    }
    const detail = image.detail
    if (detail !== undefined && detail !== 'auto' && detail !== 'low' && detail !== 'high') {
      throw new GatewayError('invalid_request', `${path}.image_url.detail must be "auto", "low", or "high"`, details)
    }
    return {
      type: 'image_url',
      imageUrl: { url: image.url, ...(detail !== undefined ? { detail } : {}) },
    }
  }
  throw new GatewayError(
    'invalid_request',
    `${path} has an unsupported part type "${String(part.type)}" — only "text" and "image_url" are accepted`,
    details,
  )
}

/** A required string field, validated. */
function stringField(value: unknown, index: number, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GatewayError('invalid_request', `messages[${index}].${field} must be a non-empty string`)
  }
  return value
}

// ─────────────────────────────────────────────────────────────────────────────
// Inbound parameters
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate every non-core field of the body.
 *
 * The accepted set is the parameter table in `parameters.ts`, so the inbound
 * and outbound directions cannot drift. Accept-and-ignore is the one outcome
 * that cannot survive: a field is either parsed onto the canonical request —
 * and therefore forwarded — or refused with a 400 that names it.
 *
 * The body is walked in the client key order, not the table order, so the first
 * bad field in a body is still the one reported and a JSON `null` is still
 * treated as "not set" before the field is even resolved.
 * @param record - the body.
 * @returns the parameters, or `undefined` when the client sent none.
 */
function parseParameters(record: Record<string, unknown>): ChatParameters | undefined {
  let parameters: MutableChatParameters | undefined
  for (const [field, value] of Object.entries(record)) {
    if (CORE_FIELDS.has(field)) continue
    // A JSON `null` means "not set", which is how an OpenAI SDK serializes an
    // optional it was not given; `undefined` is the same for an in-process
    // caller building the body as an object.
    if (value === undefined || value === null) continue
    const spec = PARAMETER_SPECS_BY_WIRE.get(field)
    if (spec === undefined) throw unsupportedField(field)
    if (spec.reject !== undefined) throw unsupportedField(field, spec.reject)
    if (!isCanonicalParameterSpec(spec)) {
      // Value-dependent refusals (`logprobs: true`) and accepted-and-ignored
      // fields (`logprobs: false`) never reach the canonical request.
      spec.parse?.(value, field)
      continue
    }
    parameters ??= {}
    if (spec.conflict !== undefined && parameters[spec.key] !== undefined) {
      throw new GatewayError('invalid_request', spec.conflict, { field })
    }
    // One indexed write, because the table key is a union of canonical field
    // names; a setter per field would be the third edit this refactor removed.
    const assigned = parameters as unknown as Record<string, unknown>
    assigned[spec.key] = spec.parse(value, field)
    const implied = spec.implies?.(field)
    if (implied !== undefined) Object.assign(parameters, implied)
  }
  // A body whose only parameter was `logprobs: false` has set nothing.
  return parameters !== undefined && Object.keys(parameters).length > 0 ? parameters : undefined
}

/** A JSON object, as opposed to an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An assistant message's tool calls, normalized. */
function parseToolCalls(toolCalls: unknown, index: number) {
  if (!Array.isArray(toolCalls)) {
    throw new GatewayError('invalid_request', `messages[${index}].tool_calls must be an array`)
  }
  return toolCalls.map((call, callIndex) => {
    if (typeof call !== 'object' || call === null) {
      throw new GatewayError('invalid_request', `messages[${index}].tool_calls[${callIndex}] must be an object`)
    }
    const record = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
    const fn = record.function
    return {
      id: typeof record.id === 'string' ? record.id : `call_${index}_${callIndex}`,
      name: typeof fn?.name === 'string' ? fn.name : '',
      arguments: typeof fn?.arguments === 'string' ? fn.arguments : '{}',
    }
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Outbound — canonical → OpenAI wire shape
// ─────────────────────────────────────────────────────────────────────────────

/** One model descriptor as the `/v1/models` wire renderer sees it. */
export interface RenderModelInput {
  /** The model id the gateway publishes. */
  readonly id: string
  /**
   * The provider serving the primary target; rendered as `owned_by`.
   *
   * The list only reads `id` and `provider`, so a caller that just lists ids
   * can omit the detail facts.
   */
  readonly provider?: string | null
  /** The capabilities the descriptor declares (detail form only). */
  readonly capabilities?: readonly string[]
  /** The tier names the descriptor answers to (detail form only). */
  readonly tiers?: readonly string[]
  /** The primary target's residency region (detail form only). */
  readonly region?: string | null
  /** The concrete upstream model the primary target names (detail form only). */
  readonly servingModel?: string
  /**
   * The other addresses that reach the same model, rendered as
   * `also_available_as`.
   *
   * A pair entitled through a group is listed once under the group form; the
   * direct `<provider>/<model>` form, when the key also holds it, is repeated
   * here so a client can discover the pin without the list duplicating the
   * model. Absent or empty means the address is the only one.
   */
  readonly alsoAvailableAs?: readonly string[]
}

/** Options for {@link renderOpenAIModels}. */
export interface RenderModelOptions {
  /**
   * Render the single-object detail form instead of the list.
   *
   * Detail mode renders exactly one input; an empty or longer array is a
   * caller error (the retrieve route serves one id), so it fails loudly
   * rather than returning a shape the client did not ask for.
   */
  readonly detail?: boolean
}

/**
 * Render the `/v1/models` list, or one model in the detail form.
 *
 * The list is `{ object: 'list', data: [{ id, object, owned_by, created }] }`
 * and is byte-stable: every OpenAI SDK parses it. The detail form adds the
 * registry facts the list cannot carry — what the gateway can route on
 * (`capabilities`, `tiers`), the primary target's residency (`region`), and
 * the concrete upstream model it names (`servingModel`, D71) — alongside the
 * same four OpenAI fields, so a client that parses the list parses this too.
 *
 * There is no `context` field: no descriptor holds a context-window fact, so
 * the response does not invent one. When the descriptor grows one, it belongs
 * here under its own name.
 * @param models - the descriptors; one of them in detail mode.
 * @param options - `detail: true` selects the single-object form.
 * @returns the list body, or the detail body.
 * @throws Error when detail mode does not receive exactly one model.
 */
export function renderOpenAIModels(
  models: ReadonlyArray<RenderModelInput>,
  options: RenderModelOptions = {},
): object {
  if (options.detail === true) {
    const [model, ...rest] = models
    if (model === undefined || rest.length > 0) {
      throw new Error('renderOpenAIModels detail mode renders exactly one model')
    }
    return {
      id: model.id,
      object: 'model',
      created: 0,
      owned_by: model.provider ?? 'aifudogs',
      capabilities: [...(model.capabilities ?? [])],
      tiers: [...(model.tiers ?? [])],
      region: model.region ?? null,
      serving_model: model.servingModel ?? model.id,
      ...(model.alsoAvailableAs !== undefined && model.alsoAvailableAs.length > 0
        ? { also_available_as: [...model.alsoAvailableAs] }
        : {}),
    }
  }
  return {
    object: 'list',
    data: models.map(model => ({
      id: model.id,
      object: 'model',
      owned_by: model.provider ?? 'aifudogs',
      created: 0,
      ...(model.alsoAvailableAs !== undefined && model.alsoAvailableAs.length > 0
        ? { also_available_as: [...model.alsoAvailableAs] }
        : {}),
    })),
  }
}

/** One rendered SSE frame. */
export interface RenderedFrame {
  /** The raw SSE text, including the `data: ` prefix and blank line. */
  readonly text: string
  /** Whether this is the terminal `[DONE]` frame. */
  readonly done: boolean
}

/**
 * Render a canonical chunk as OpenAI streaming frames.
 *
 * A single canonical chunk can render as several frames (a tool-call delta
 * splits its arguments across `delta.tool_calls`), so the renderer returns
 * one or more frames per chunk.
 *
 * The terminal `error` object keeps its original two keys and adds three
 * optional ones, in this order: `code`, `message`, then
 *
 * - `requested_model` — the address the caller asked for, which routing or a
 *   failover has otherwise erased from the frame;
 * - `attempts` — the pairs dialled, in dispatch order, as
 *   `[{ provider, model }]`;
 * - `failure_class` — the classification-table row the ending fell into.
 *
 * Each is rendered only when the chunk carries it, so a frame built without
 * them is byte-identical to the one this codec produced before they existed.
 * The frame's top-level `model` stays the **served** model, exactly where it
 * was.
 * @param chunk - the canonical chunk.
 * @param request - the request the chunk belongs to.
 * @returns the frames, and whether the stream should end.
 */
export function renderChunkFrames(
  chunk: StreamChunk,
  request: GatewayRequest,
  createdSeconds = Math.floor(Date.now() / 1000),
): { frames: RenderedFrame[]; done: boolean } {
  const id = `chatcmpl-${request.requestId}`
  const created = createdSeconds
  const base = { id, object: 'chat.completion.chunk', created, model: request.route?.model ?? request.model }
  switch (chunk.type) {
    case 'text-delta':
      return {
        frames: [frame({ ...base, choices: [{ index: chunk.index, delta: { content: chunk.text }, finish_reason: null }] })],
        done: false,
      }
    case 'reasoning-delta':
      return {
        frames: [frame({ ...base, choices: [{ index: chunk.index, delta: { reasoning_content: chunk.text }, finish_reason: null }] })],
        done: false,
      }
    case 'tool-call-delta': {
      const fn: { name?: string; arguments?: string } = {}
      if (chunk.name !== undefined) fn.name = chunk.name
      if (chunk.argumentsDelta.length > 0) fn.arguments = chunk.argumentsDelta
      return {
        frames: [frame({
          ...base,
          choices: [{ index: 0, delta: { tool_calls: [{ index: chunk.index, id: chunk.id, function: fn }] }, finish_reason: null }],
        })],
        done: false,
      }
    }
    case 'usage': {
      return {
        frames: [frame({ ...base, choices: [], usage: renderUsage(chunk.usage) })],
        done: false,
      }
    }
    case 'finish': {
      // An abnormal ending still yields a terminal frame. It carries
      // the structured error, so a client can tell a guardrail abort from a
      // completed answer without inspecting the transport.
      if (chunk.reason === 'error' || chunk.reason === 'cancelled') {
        const detail = chunk.error ?? {
          code: chunk.reason === 'cancelled' ? 'request_aborted' : 'upstream_error',
          message: chunk.reason === 'cancelled'
            ? 'the request was terminated'
            : 'the upstream stream failed',
        }
        return {
          frames: [{
            text: `data: ${JSON.stringify({ ...base, error: renderTerminalError(detail), choices: [] })}\n\n`,
            done: true,
          }],
          done: true,
        }
      }
      return {
        frames: [frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason(chunk.reason) }] })],
        done: true,
      }
    }
  }
}

/** Render a full canonical stream as the OpenAI SSE text. */
export async function* renderOpenAIStream(
  request: GatewayRequest,
  chunks: AsyncIterable<StreamChunk>,
  createdSeconds = Math.floor(Date.now() / 1000),
): AsyncGenerator<string> {
  for await (const chunk of chunks) {
    const rendered = renderChunkFrames(chunk, request, createdSeconds)
    for (const frame of rendered.frames) yield frame.text
    // Do NOT stop at the finish chunk: a provider sends its authoritative
    // usage block *after* the finish chunk, and the usage must reach the
    // client. The [DONE] marker below is the terminal frame.
  }
  yield 'data: [DONE]\n\n'
}

/** A tool call collected from the stream, before it is rendered. */
interface CollectedToolCall {
  id: string
  name: string
  arguments: string
}

/**
 * Render the canonical chunks of a completed (non-streaming) request.
 *
 * The collector mirrors the streaming renderer rather than taking a shortcut:
 * text, reasoning, tool calls, and usage all survive, so a client that asked
 * for a tool call gets the same answer whether it streamed or not.
 *
 * Two deliberate shapes:
 * - `message.content` stays a string (`''` when the turn was tool calls
 *   only), because the gateway's own consumers and older clients read it as
 *   text; the tool calls travel in `tool_calls`, exactly as OpenAI carries them.
 * - `usage` is **omitted** when the provider reported none. A rendered zero
 *   block used to be indistinguishable from "no usage reported"; the record's
 *   `estimated` flag stays the authority on whether the figures were counted
 * and the body no longer invents figures.
 * @param chunks - the chunks, already collected.
 * @param request - the request.
 * @param createdSeconds - the `created` timestamp; fixed in tests.
 * @returns the OpenAI completion body.
 */
export function renderOpenAICompletion(
  chunks: ReadonlyArray<StreamChunk>,
  request: GatewayRequest,
  createdSeconds = Math.floor(Date.now() / 1000),
): object {
  let content = ''
  let reasoning = ''
  let usage: TokenUsage | undefined
  let finish = 'stop'
  const toolCalls = new Map<number, CollectedToolCall>()
  for (const chunk of chunks) {
    switch (chunk.type) {
      case 'text-delta':
        content += chunk.text
        break
      case 'reasoning-delta':
        reasoning += chunk.text
        break
      case 'tool-call-delta': {
        const call = toolCalls.get(chunk.index) ?? { id: '', name: '', arguments: '' }
        // A provider sends the id and the name once, in the call's first
        // delta; the arguments arrive split across the rest.
        if (call.id.length === 0 && chunk.id.length > 0) call.id = chunk.id
        if (call.name.length === 0 && chunk.name !== undefined) call.name = chunk.name
        call.arguments += chunk.argumentsDelta
        toolCalls.set(chunk.index, call)
        break
      }
      case 'usage':
        usage = chunk.usage
        break
      case 'finish':
        finish = finishReason(chunk.reason)
        break
    }
  }

  const message: Record<string, unknown> = { role: 'assistant', content }
  // The stream exposes reasoning as `reasoning_content`; the collected body
  // must not silently drop what the streaming path exposed.
  if (reasoning.length > 0) message.reasoning_content = reasoning
  const ordered = [...toolCalls.entries()].sort(([left], [right]) => left - right)
  if (ordered.length > 0) {
    message.tool_calls = ordered.map(([index, call]) => ({
      id: call.id.length > 0 ? call.id : `call_${index}`,
      type: 'function',
      function: {
        name: call.name,
        arguments: call.arguments.length > 0 ? call.arguments : '{}',
      },
    }))
  }

  const renderedUsage = renderUsage(usage)
  return {
    id: `chatcmpl-${request.requestId}`,
    object: 'chat.completion',
    created: createdSeconds,
    model: request.route?.model ?? request.model,
    choices: [{ index: 0, message, finish_reason: finish }],
    ...(renderedUsage !== undefined ? { usage: renderedUsage } : {}),
  }
}

/**
 * The canonical usage, in the OpenAI wire shape.
 *
 * `completion_tokens_details.reasoning_tokens` is rendered when the canonical
 * model carries it. An absent usage renders as `undefined`, so the
 * caller can omit the block rather than report zeros.
 * @param usage - the canonical usage, or `undefined` when the provider sent none.
 * @returns the wire block, or `undefined` when there is no usage.
 */
export function renderUsage(usage: TokenUsage): object
export function renderUsage(usage: TokenUsage | undefined): object | undefined
export function renderUsage(usage: TokenUsage | undefined): object | undefined {
  if (usage === undefined) return undefined
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } } : {}),
    ...(usage.reasoningTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
  }
}

function finishReason(reason: Extract<StreamChunk, { type: 'finish' }>['reason']): string {
  if (reason === 'tool-calls') return 'tool_calls'
  if (reason === 'length') return 'length'
  return 'stop'
}

/**
 * The wire shape of an abnormal terminal frame's `error` object.
 *
 * The three attribution fields are optional and appended in a fixed order, so
 * a payload that names none of them renders exactly the two-key object every
 * existing client already parses.
 * @param detail - the canonical terminal error.
 * @returns the object the frame's `error` key carries.
 */
function renderTerminalError(detail: TerminalError): Record<string, unknown> {
  return {
    code: detail.code,
    message: detail.message,
    ...(detail.requestedModel !== undefined ? { requested_model: detail.requestedModel } : {}),
    ...(detail.attempts !== undefined && detail.attempts.length > 0
      ? { attempts: detail.attempts.map(attempt => ({ provider: attempt.provider, model: attempt.model })) }
      : {}),
    ...(detail.failureClass !== undefined ? { failure_class: detail.failureClass } : {}),
  }
}

function frame(body: object): RenderedFrame {
  return { text: `data: ${JSON.stringify(body)}\n\n`, done: false }
}

// ─────────────────────────────────────────────────────────────────────────────
// Request ids and trace context
// ─────────────────────────────────────────────────────────────────────────────

/** Read a client-supplied `X-Request-Id`, if any. */
export function requestIdFrom(headers: HeaderBag): string | undefined {
  const value = headers['x-request-id'] ?? headers['X-Request-Id']
  if (value === undefined) return undefined
  const id = Array.isArray(value) ? value[0] : value
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/** A random 32-hex trace id, as the W3C trace context expects. */
export function generateTraceId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Build a W3C `traceparent` header.
 *
 * `00-<trace-id>-<span-id>-<flags>`: version 00, a 32-hex trace id, a 16-hex
 * span id, and a sampled flag.
 * @param traceId - the trace id; generated when absent.
 * @param sampled - whether the trace is sampled.
 * @returns the header value.
 */
export function traceparent(traceId = generateTraceId(), sampled = true): string {
  const spanId = traceId.slice(16, 32)
  const flags = sampled ? '01' : '00'
  return `00-${traceId}-${spanId}-${flags}`
}

// ─────────────────────────────────────────────────────────────────────────────
// W3C trace context
// ─────────────────────────────────────────────────────────────────────────────

/** A parsed W3C trace context. */
export interface TraceContext {
  /** The version field (`00`). */
  readonly version: string
  /** The 32-hex trace id. */
  readonly traceId: string
  /** The 16-hex parent span id. */
  readonly spanId: string
  /** Whether the trace is sampled. */
  readonly sampled: boolean
}

/**
 * Parse an incoming `traceparent` header.
 *
 * The header is honoured only when it is well formed; a malformed one is
 * ignored and the gateway starts a new trace, because a forged trace id must
 * not be able to attach a request to someone else's trace.
 * @param header - the header value, which may be repeated.
 * @returns the trace context, or `undefined` when absent or malformed.
 */
export function parseTraceparent(header: string | string[] | undefined): TraceContext | undefined {
  if (header === undefined) return undefined
  const value = Array.isArray(header) ? header[0] : header
  if (typeof value !== 'string') return undefined
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value.trim().toLowerCase())
  if (!match) return undefined
  const [, version, traceId, spanId, flags] = match
  if (version === 'ff') return undefined
  if (traceId === '0'.repeat(32) || spanId === '0'.repeat(16)) return undefined
  // Only bit 0 (sampled) is defined; the reserved bits must be zero.
  const bits = parseInt(flags!, 16)
  if ((bits & 0xfe) !== 0) return undefined
  return { version: version!, traceId: traceId!, spanId: spanId!, sampled: (bits & 0x01) === 1 }
}

/**
 * Render a trace context as a `traceparent` header.
 * @param trace - the context.
 * @returns the header value.
 */
export function formatTraceparent(trace: TraceContext): string {
  return `${trace.version}-${trace.traceId}-${trace.spanId}-${trace.sampled ? '01' : '00'}`
}
