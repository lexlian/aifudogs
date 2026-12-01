// SPDX-License-Identifier: Apache-2.0
/**
 * The OpenAI-compatible provider adapter.
 *
 * Two route shapes are covered:
 *
 * - **The local route**: endpoint-based rather than credential-based,
 *   with an optional empty credential. A local model server has no API key
 *   and is not a credential fault.
 * - **The oMLX route**: OpenAI-compatible, and it asks for
 *   `stream_options.include_usage` explicitly — without it, a streamed
 *   response carries no usage block, and the usage record would have to be
 *   marked `estimated: true`.
 *
 * The adapter is the `UpstreamDispatch` seam the HTTP layer accepts: it takes
 * a canonical request and yields canonical chunks, so the gateway's own
 * pipeline never sees the provider's wire shape.
 */

import {
  canonicalFromClasses,
  GatewayError,
  injectCredential,
  isCanonicalParameterSpec,
  normalizeUsage,
  PARAMETER_SPECS,
  terminalChunk,
} from '@aifudogs/gateway-core'
import type {
  ChatMessage,
  ChatParameters,
  CredentialResolver,
  CredentialTarget,
  DispatchScope,
  GatewayRequest,
  StreamChunk,
  TokenUsage,
  UpstreamDispatch,
} from '@aifudogs/gateway-core'
import { parseSSE } from './sse.ts'
import { classifyErrorCode, FAILURE_ROWS, classifyTransportError, classifyUpstreamStatus, parseRetryAfter, upstreamError } from './errors.ts'
import type { UpstreamFailureClass } from './errors.ts'

/**
 * The credential facts an endpoint resolves at dispatch.
 *
 * Structurally the core {@link CredentialTarget} plus the resolver, so the
 * adapter calls the one injector itself rather than receiving a credential
 * callback from the composition root. A route with no `credentialRef` is
 * a **local route**: it sends no authorization header at all, and the absence
 * is not a credential fault.
 */
export interface OpenAICompatibleCredential extends CredentialTarget {
  /** The resolver; structurally matches `dsh-credentials`. */
  readonly resolver: CredentialResolver
}

/** The options an OpenAI-compatible route is built with. */
export interface OpenAICompatibleOptions {
  /**
   * The endpoint base, including the API version segment — for example
   * `http://127.0.0.1:8000/v1` or `https://api.openai.com/v1`.
   */
  readonly baseUrl: string
  /**
   * The endpoint's credential facts, resolved on every dispatch. Absent means
   * the route has no credential at all and sends only its base headers.
   */
  readonly credential?: OpenAICompatibleCredential
  /** The upstream model id, when it differs from the request's model. */
  readonly model?: string
  /** Extra request headers. */
  readonly headers?: Readonly<Record<string, string>>
  /** The fetch implementation; injected for tests. */
  readonly fetch?: typeof fetch
  /** The egress policy consulted immediately before dialing the upstream. */
  readonly egress?: { assertAllowed(url: string): Promise<unknown> }
  /** Per-request timeout. */
  readonly timeoutMs?: number
  /**
   * Whether to request `stream_options.include_usage`. Defaults to `true`,
   * because without it a streamed response has no authoritative usage.
   */
  readonly includeUsage?: boolean
  /**
   * A last-mile transform of the body the adapter built (D-C1).
   *
   * The cache package owns provider cache markers, and this package depends on
   * `core` alone, so the composition root injects the transform rather than
   * this package importing `gateway-cache`. It runs after every field is
   * assembled and before serialization; returning the input unchanged is the
   * no-op, so a deployment without caching pays nothing.
   */
  readonly transformBody?: (body: Record<string, unknown>, request: GatewayRequest) => unknown
}

/**
 * The canonical dispatch signature the HTTP layer accepts.
 *
 * The adapter implements the minimal scope: it only needs the request id, and
 * under `strictFunctionTypes` the HTTP layer's richer scope is assignable to
 * this one.
 */
export type OpenAICompatibleDispatch = UpstreamDispatch<DispatchScope>

/** A model as the provider's `/v1/models` reports it. */
export interface ProviderModel {
  readonly id: string
  readonly ownedBy?: string
  readonly maxModelLen?: number
}

/** One part of an OpenAI wire content array. */
type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } }

/** A message's wire content: a string, or the multimodal part array. */
type WireContent = string | WireContentPart[]

/** One wire-shaped chat message. */
interface WireMessage {
  role: string
  content: WireContent
  tool_calls?: ReadonlyArray<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

/**
 * Map a canonical message's content back to the wire shape.
 *
 * A string message is forwarded verbatim. A multimodal message is rebuilt as
 * the OpenAI array, so the image reference the client sent reaches the
 * provider with its URL and fidelity hint intact.
 */
function toWireContent(message: ChatMessage): WireContent {
  if (message.parts === undefined || message.parts.length === 0) return message.content
  return message.parts.map((part): WireContentPart => {
    if (part.type === 'text') return { type: 'text', text: part.text }
    return {
      type: 'image_url',
      image_url: {
        url: part.imageUrl.url,
        ...(part.imageUrl.detail !== undefined ? { detail: part.imageUrl.detail } : {}),
      },
    }
  })
}

/** Canonical messages, in the OpenAI wire shape. */
function toWireMessages(messages: readonly ChatMessage[]): WireMessage[] {
  return messages.map((message) => {
    if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: toWireContent(message),
        tool_calls: message.toolCalls.map(call => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      }
    }
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      return { role: 'tool', content: toWireContent(message), tool_call_id: message.toolCallId }
    }
    return { role: message.role, content: toWireContent(message) }
  })
}

/**
 * Serialize the canonical parameters into the upstream body.
 *
 * The loop is the same table the codec validated against: every canonical
 * field has an `encode`, so there is no "accept and drop" branch to forget.
 * `maxTokens` is emitted under the wire name the client used, because OpenAI's
 * newer models reject `max_tokens`; both ceiling specs share one encoder, so
 * exactly one of the two names is written.
 * @param parameters - the canonical parameters, or `undefined`.
 * @returns the wire fields to merge into the body.
 */
function toWireParameters(parameters: ChatParameters | undefined): Record<string, unknown> {
  if (parameters === undefined) return {}
  const wire: Record<string, unknown> = {}
  for (const spec of PARAMETER_SPECS) {
    // The wire-only entries (refusals, `logprobs`) have no canonical home.
    if (!isCanonicalParameterSpec(spec)) continue
    const encoded = spec.encode(parameters)
    if (encoded !== undefined) Object.assign(wire, encoded)
  }
  return wire
}

/**
 * Map a provider usage block to the canonical `TokenUsage`.
 *
 * The live path and the conformance fixtures call one normalizer (D-BILL-3).
 * A provider that starts reporting a new cache-write counter therefore changes
 * the classified record, not a private copy of the rules.
 */
export function mapUsage(usage: Record<string, unknown>): TokenUsage {
  return canonicalFromClasses(normalizeUsage('openai', usage))
}

/** The canonical finish reason for a provider's reason. */
function mapFinishReason(reason: string): Extract<StreamChunk, { type: 'finish' }>['reason'] {
  if (reason === 'length') return 'length'
  if (reason === 'tool_calls' || reason === 'tool-calls') return 'tool-calls'
  return 'stop'
}

/** Join a base URL and a path without doubling the slash. */
function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

/**
 * The failure class for an error that ended a stream whose head was already
 * open.
 *
 * The body failing after the response started is a transport-level fault, so a
 * non-`GatewayError` is classified by {@link classifyTransportError} exactly as
 * the pre-response fetch path is. A `GatewayError` is classified the way
 * `routing/src/failures.ts` classifies it — its declared `details.class` when
 * that names a row, and otherwise the row that claims its code. The fallback
 * uses the one {@link classifyErrorCode} lookup built from {@link FAILURE_ROWS}
 * rather than a second, per-failure scan of the table.
 *
 * `undefined` is an honest answer: an error the table has no row for is not
 * given a class it did not earn. Routing wraps the same lookup in a loud
 * throw; the streaming path keeps this raw form.
 * @param error - the thrown value.
 * @returns the failure class, or `undefined` when nothing classifies it.
 */
function midStreamFailureClass(error: unknown): UpstreamFailureClass | undefined {
  if (!(error instanceof GatewayError)) return classifyTransportError(error)
  const declared = error.details.class
  // `Object.hasOwn`, not `in`: a declared value such as `toString` must not
  // resolve through the prototype and reach the frame as a class.
  if (typeof declared === 'string' && Object.hasOwn(FAILURE_ROWS, declared)) return declared as UpstreamFailureClass
  return classifyErrorCode(error.code)
}

/**
 * Build the request headers, resolving the endpoint's credential.
 *
 * A local route (no `credentialRef`) goes through the same injector, which
 * removes any stale credential header from the base bag: the adapter never
 * assembles an `authorization` value itself.
 */
async function headersFor(options: OpenAICompatibleOptions): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...options.headers }
  const credential = options.credential
  if (credential === undefined) return headers
  const { resolver, ...target } = credential
  return (await injectCredential(target, resolver, headers)).headers
}

/**
 * Build an OpenAI-compatible dispatcher.
 * @param options - the route's endpoint, credential, and model.
 * @returns the dispatch function.
 */
export function createOpenAICompatibleDispatch(options: OpenAICompatibleOptions): OpenAICompatibleDispatch {
  const fetchImpl = options.fetch ?? fetch
  const includeUsage = options.includeUsage ?? true
  const timeoutMs = options.timeoutMs ?? 120_000

  return async function* dispatch(request, scope, signal) {
    const url = joinUrl(options.baseUrl, 'chat/completions')
    // Keep this outside the fetch try/catch: a policy refusal is a deliberate
    // gateway decision, not an upstream transport failure.
    await options.egress?.assertAllowed(url)
    const body: Record<string, unknown> = {
      model: options.model ?? request.model,
      messages: toWireMessages(request.messages),
      stream: true,
      ...toWireParameters(request.parameters),
      ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
    }
    // The composition root's cache adapter, if any. It sees the assembled body
    // and returns it unchanged when no marker policy applies.
    const outgoing = options.transformBody === undefined ? body : options.transformBody(body, request)

    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])

    let response: Response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: await headersFor(options),
        body: JSON.stringify(outgoing),
        signal: combined,
      })
    } catch (error) {
      // A structured failure thrown before the wire (an unresolved credential
      // reference, for instance) is already final; do not re-classify it as a
      // transport fault.
      if (error instanceof GatewayError) throw error
      // A caller-cancelled request is not an upstream fault; it surfaces as
      // an aborted stream and the usage record marks it aborted.
      if (signal?.aborted) throw error
      const cls = classifyTransportError(error)
      throw upstreamError(cls, undefined, error instanceof Error ? error.message : String(error), scope.requestId)
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const cls = classifyUpstreamStatus(response.status, detail)
      // A provider's Retry-After is authoritative for the delay.
      throw upstreamError(cls, response.status, detail, scope.requestId, parseRetryAfter(response.headers.get('retry-after')))
    }
    if (response.body === null) {
      throw new GatewayError('upstream_error', 'the upstream returned no response body', { requestId: scope.requestId })
    }

    let finished = false
    try {
      for await (const event of parseSSE(response.body)) {
        if (event.data === '[DONE]') break
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(event.data) as Record<string, unknown>
        } catch {
          // A single malformed frame is skipped, not fatal: the stream is still
          // well-formed, and the terminal frame below closes it.
          continue
        }
        const choice = (frame.choices as Array<Record<string, unknown>> | undefined)?.[0]
        const delta = choice?.delta as Record<string, unknown> | undefined
        if (delta !== undefined) {
          const content = delta.content
          if (typeof content === 'string' && content.length > 0) {
            yield { type: 'text-delta', index: 0, text: content }
          }
          const reasoning = delta.reasoning_content
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            yield { type: 'reasoning-delta', index: 0, text: reasoning }
          }
          const toolCalls = delta.tool_calls as Array<Record<string, unknown>> | undefined
          if (Array.isArray(toolCalls)) {
            for (const call of toolCalls) {
              const fn = call.function as Record<string, unknown> | undefined
              yield {
                type: 'tool-call-delta',
                index: typeof call.index === 'number' ? call.index : 0,
                id: typeof call.id === 'string' ? call.id : '',
                ...(typeof fn?.name === 'string' ? { name: fn.name } : {}),
                argumentsDelta: typeof fn?.arguments === 'string' ? fn.arguments : '',
              }
            }
          }
        }
        if (typeof frame.usage === 'object' && frame.usage !== null) {
          yield { type: 'usage', usage: mapUsage(frame.usage as Record<string, unknown>) }
        }
        if (typeof choice?.finish_reason === 'string') {
          finished = true
          yield { type: 'finish', reason: mapFinishReason(choice.finish_reason) }
        }
      }
    } catch (error) {
      // A caller abort propagates; the HTTP layer turns it into a usage
      // record and a synthetic terminal, because it owns the response.
      if (signal?.aborted) throw error
      // A mid-stream upstream fault still ends with a structured
      // terminal frame rather than a silently truncated response. The class is
      // filled here because this adapter owns the failure table; the requested
      // address and the attempted pairs are the HTTP layer's to complete.
      const failureClass = midStreamFailureClass(error)
      yield terminalChunk('error', {
        error: {
          code: 'upstream_error',
          message: error instanceof Error ? error.message : 'the upstream stream failed',
          ...(failureClass !== undefined ? { failureClass } : {}),
        },
      })
      return
    }
    // A truncated upstream stream still yields a well-formed
    // terminal frame, so the client is never left without an end marker.
    if (!finished) yield terminalChunk('stop')
  }
}

/**
 * List the models an OpenAI-compatible endpoint exposes.
 *
 * The local catalogue is heterogeneous (chat, TTS, ASR, OCR models share one
 * list) and the gateway cannot infer a model's type from the list alone, so
 * callers must pair this with explicit capability metadata.
 * @param options - the endpoint and credential.
 * @returns the models.
 */
export async function listProviderModels(options: Pick<OpenAICompatibleOptions, 'baseUrl' | 'credential' | 'fetch' | 'headers'>): Promise<ProviderModel[]> {
  const fetchImpl = options.fetch ?? fetch
  const response = await fetchImpl(joinUrl(options.baseUrl, 'models'), { headers: await headersFor(options) })
  if (!response.ok) {
    throw new GatewayError('upstream_error', `the model list returned ${response.status}`)
  }
  const body = await response.json() as { data?: Array<Record<string, unknown>> }
  return (body.data ?? []).map(entry => ({
    id: String(entry.id ?? ''),
    ...(typeof entry.owned_by === 'string' ? { ownedBy: entry.owned_by } : {}),
    ...(typeof entry.max_model_len === 'number' ? { maxModelLen: entry.max_model_len } : {}),
  }))
}
