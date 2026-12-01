// SPDX-License-Identifier: Apache-2.0
/**
 * `POST /v1/messages` — the native Anthropic passthrough.
 *
 * The route is a data-plane route like any other: identity first, then the
 * body, then the governance phases (D-C06-1). A governed response is inspected
 * event by event and re-rendered; the usage row is built by the same builder
 * the chat route uses, so the two routes cannot drift on attribution or on the
 * guardrail facts.
 *
 * The body the provider receives is the caller's body with **one** field
 * rewritten: the `model`. The caller names a gateway **address**
 * (`<provider>/<model>` or `<virtual_model>`), and no provider knows that
 * spelling — a provider knows the id its own target names (`mock-chat-v2`,
 * say). The route therefore resolves the address to the pair that serves the
 * request and sends the **served** model id, leaving every other field of the
 * body exactly as the caller wrote it.
 *
 * The rewrite happens after the `route` phase, so it names the pair that was
 * served and not the first candidate of a list the request never reached. The
 * **requested** address stays the requested address: the ledger row and the
 * audit record name what the caller asked for, and the upstream body names
 * what the provider is asked for.
 */

import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { GatewayError, UsageAccumulator } from '@aifudogs/gateway-core'
import type { GatewayRequest, RouteDecision, TokenUsage } from '@aifudogs/gateway-core'
import {
  PHASE_ORDER,
  abortRequest,
  billingFacts,
  cacheFacts,
  cachePlanFromScope,
  formatCachePlanHeader,
  setAuditResponse,
  setPhaseOutcomes,
  setRequestOutcome,
} from '@aifudogs/gateway-plugin'
import type { GatewayRuntime, Phase, RequestOutcome } from '@aifudogs/gateway-plugin'
import type { AddressClassification, ModelRegistry } from '@aifudogs/gateway-registry'
import {
  ANTHROPIC_USAGE_INITIAL,
  anthropicUsage,
  decodeSseStream,
  inspectMessageEvent,
  inspectMessageJson,
  messagesCodec,
  observeAnthropicUsage,
  renderSseEvent,
} from '../anthropic-governance.ts'
import type { AnthropicUsageState } from '../anthropic-governance.ts'
import type { WithAdmission } from '../admission.ts'
import { countedChunkInspectors } from '../chunk-surface.ts'
import { SSE_HEADERS } from '../sse.ts'
import { applyBudgetHeaders } from './budget-headers.ts'
import type { GatewayMetrics } from '../observability.ts'
import { requestOutcomeOf } from '../outcome.ts'
import type { AccessLogEntry, AnthropicPassthrough, UsageSinkRecord } from '../server.ts'
import { modelOf, parseJson, readBody, sendAnthropicError } from '../transport.ts'
import { billingOf, buildUsageRecord } from '../usage-record.ts'
import type { UsageCounters } from '../usage-record.ts'

/**
 * The governance phases every LLM route must run, whatever its wire dialect.
 *
 * `route` is one of them: the Messages route dials a target, so it needs the
 * address resolved the way the chat route resolves it — the key's entitlement
 * filtered, the readiness-filtered head — before it can name the model the
 * provider knows. `cacheLookup` is too: one plan per request, so the
 * passthrough applies the plan the plugin computed instead of making a second
 * one from the Anthropic body.
 *
 * Membership is policy (the same row the console's `PHASE_POLICY` table names);
 * the **order** is taken from the plugin's canonical `PHASE_ORDER`, so a phase
 * that moves on the spine can never leave this list in a contradictory order.
 * The membership is pinned against the canonical order by a spec.
 */
const GOVERNANCE_PHASES: readonly Phase[] = PHASE_ORDER.filter(
  phase => phase === 'request' || phase === 'authorize' || phase === 'egressGuard'
    || phase === 'budget' || phase === 'cacheLookup' || phase === 'route',
)

/** The seams the Messages route is composed with. */
export interface MessagesRouteDeps {
  readonly runtime: GatewayRuntime
  readonly registry: ModelRegistry
  readonly anthropic?: AnthropicPassthrough
  readonly modelFilter?: (model: { id: string; provider: string }) => boolean
  readonly metrics: GatewayMetrics
  readonly maxBodyBytes: number
  /**
   * Whether to report the L0 plan in `X-Gateway-Cache-Plan`; defaults to true.
   *
   * The chat route renders the identical header from the same flag, so the two
   * wire shapes cannot disagree, and L1 being off does not change the answer:
   * the plan is the L0 lookup's.
   */
  readonly planHeader?: boolean
  readonly onUsage?: (record: UsageSinkRecord) => void
  /**
   * Receives one structured access-log entry per served request.
   *
   * The chat route has had one; this route served requests
   * without one, which is the drift the file's own rule forbids: an
   * Anthropic request must be as visible in the log as a chat request.
   */
  readonly accessLog?: (entry: AccessLogEntry) => void
  readonly usage: UsageCounters
  readonly withAdmission: WithAdmission
}

/**
 * Copy request headers, dropping the caller's credentials.
 *
 * The credential proves the caller to the gateway; the provider's credential
 * is the gateway's own, resolved at dispatch. Forwarding the caller's bearer
 * would hand a gateway key (or a session) to a third-party origin.
 */
function withoutCredential(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const forwarded: IncomingHttpHeaders = { ...headers }
  delete forwarded.authorization
  delete forwarded['x-api-key']
  delete forwarded.cookie
  return forwarded
}

/** The offsets of one JSON value inside a body. */
interface ValueSpan {
  /** Where the value starts. */
  readonly start: number
  /** Where the value ends, exclusive. */
  readonly end: number
}

/** Skip the JSON whitespace at `index`. */
function skipSpace(text: string, index: number): number {
  let cursor = index
  while (cursor < text.length) {
    const char = text.charAt(cursor)
    if (char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r') break
    cursor++
  }
  return cursor
}

/**
 * The offset just past the JSON string that starts at `start`.
 *
 * The closing quote is the first one that is not escaped, so a body carrying
 * `\"` inside a string does not end the string early.
 */
function endOfString(text: string, start: number): number {
  let cursor = start + 1
  while (cursor < text.length) {
    const char = text.charAt(cursor)
    if (char === '\\') {
      cursor += 2
      continue
    }
    if (char === '"') return cursor + 1
    cursor++
  }
  return text.length
}

/**
 * The offset just past the JSON value that starts at `start`.
 *
 * A string ends at its closing quote, a composite value at the bracket that
 * closes it, and a bare literal (a number, a boolean, `null`) at the first
 * delimiter after it.
 */
function endOfValue(text: string, start: number): number {
  const first = text.charAt(start)
  if (first === '"') return endOfString(text, start)
  if (first === '{' || first === '[') {
    let depth = 0
    let cursor = start
    while (cursor < text.length) {
      const char = text.charAt(cursor)
      if (char === '"') {
        cursor = endOfString(text, cursor)
        continue
      }
      if (char === '{' || char === '[') {
        depth++
      } else if (char === '}' || char === ']') {
        depth--
        if (depth === 0) return cursor + 1
      }
      cursor++
    }
    return text.length
  }
  let cursor = start
  while (cursor < text.length) {
    const char = text.charAt(cursor)
    if (char === ',' || char === '}' || char === ']' || char === ' ' || char === '\t' || char === '\n' || char === '\r') break
    cursor++
  }
  return cursor
}

/**
 * The span of the root object's `model` value.
 *
 * A hand-written reader, not a regex: the key may be nested inside another
 * object, a string value may contain the text `"model"`, and the value may be
 * any JSON token. Only the root object's own member is the one the provider
 * reads, so only that one is replaced.
 *
 * When the body carries the member twice, the **last** one wins — that is the
 * member `JSON.parse` kept, so the rewrite lands on the value the gateway
 * itself read.
 * @param text - the body, as the caller wrote it.
 * @returns the value's span, or `undefined` when the body has no such member.
 */
function modelValueSpan(text: string): ValueSpan | undefined {
  let cursor = skipSpace(text, 0)
  if (text.charAt(cursor) !== '{') return undefined
  cursor++
  let span: ValueSpan | undefined
  while (cursor < text.length) {
    cursor = skipSpace(text, cursor)
    const char = text.charAt(cursor)
    if (char !== '"') break
    const keyEnd = endOfString(text, cursor)
    const key = text.slice(cursor + 1, keyEnd - 1)
    cursor = skipSpace(text, keyEnd)
    if (text.charAt(cursor) !== ':') break
    cursor = skipSpace(text, cursor + 1)
    const start = cursor
    const end = endOfValue(text, start)
    if (key === 'model') span = { start, end }
    cursor = skipSpace(text, end)
    if (text.charAt(cursor) !== ',') break
    cursor++
  }
  return span
}

/**
 * The gateway model id behind the served pair.
 *
 * The deployment's model filter names a **gateway** model id, never the
 * provider's spelling: a target may dial `gpt-4o-2026-01-01` while the model is
 * `gpt-4o`. The route decision carries it; a deployment without the
 * route producer has only the address, so the registry classifies that — a VM
 * address names the VM, which is the resource the filter and the policy see.
 * @param registry - the registry generation.
 * @param served - the route the passthrough dialled.
 * @param address - the address the caller sent.
 * @returns the gateway model id.
 */
function gatewayModelOf(registry: ModelRegistry, served: RouteDecision, address: string): string {
  if (served.gatewayModel !== undefined) return served.gatewayModel
  let classified: AddressClassification
  try {
    classified = registry.classifyAddress(address)
  } catch {
    return address
  }
  return classified.kind === 'provider' ? classified.model : classified.id
}

/**
 * The body the provider receives: the caller's body with the served model id.
 *
 * Only the `model` value changes. Every other byte of the caller's body
 * survives — the formatting, the `thinking` blocks, the `cache_control`
 * markers, the fields the gateway does not know about — because the upstream
 * is a provider that knows its own spelling and nothing else.
 * @param body - the body, as the caller wrote it (or as the guardrail revised it).
 * @param model - the model id the served target names.
 * @returns the body to send upstream.
 * @throws {GatewayError} `invalid_request` when the body carries no `model`
 * member to rewrite: a body the gateway cannot name is a body it must not send.
 */
function withServedModel(body: string, model: string): string {
  const span = modelValueSpan(body)
  if (span === undefined) {
    throw new GatewayError('invalid_request', 'the request body does not carry a model the gateway can rewrite')
  }
  return `${body.slice(0, span.start)}${JSON.stringify(model)}${body.slice(span.end)}`
}

/** Build the Anthropic Messages route handler. */
export function createMessagesRoute(deps: MessagesRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { runtime, registry, anthropic, modelFilter, metrics, onUsage, planHeader, usage: usageCounters } = deps

  return deps.withAdmission('messages:complete', {
    allow: ['POST'],
    renderRefusal: sendAnthropicError,
  }, async ({ req, res, scope }) => {
    let governed: GatewayRequest | undefined
    let model = ''
    /**
     * The target the passthrough dialled.
     *
     * The `complete` phase prices the **served** model (`pricing.rate-card`'s
     * `defaultSku`), so a request without a route was priced as
     * `unknown:<model>` — a SKU no card has, which left every `/v1/messages`
     * row unpriced. The passthrough resolves the route; this carries it to
     * the phase that reads it.
     */
    let servedRoute: RouteDecision | undefined
    let reportedUsage: TokenUsage | undefined
    let responseHash: string | undefined
    let responseChars = 0
    let outcome: RequestOutcome = 'completed'
    let closed = false
    /** The clock the access-log entry measures the request with. */
    const requestStartedAt = performance.now()
    /** The phase spans the access-log entry reports. */
    const spanStart = runtime.phaseSpanCursor()
    /**
     * Whether the client went away before the response ended.
     *
     * The route has no abort controller of its own, so the socket is the only
     * evidence: a `close` before the response ended is the client leaving.
     */
    let clientGone = false
    res.on('close', () => {
      if (!res.writableEnded) clientGone = true
    })

    /** Write a frame, honouring backpressure. */
    const write = async (text: string | Uint8Array): Promise<void> => {
      if (!res.write(text)) await new Promise<void>(resolve => res.once('drain', () => resolve()))
    }

    /**
     * Run the closing phases, then write the usage row.
     *
     * It runs from `finally`, so a relayed response, a guardrail abort and
     * an upstream fault all produce an audit record and a ledger row.
     */
    const close = async (): Promise<void> => {
      if (closed || governed === undefined) return
      closed = true
      if (reportedUsage !== undefined) governed.usage = reportedUsage
      if (responseHash !== undefined) {
        setAuditResponse(scope, { hash: responseHash, chars: responseChars, truncated: false })
      }
      setRequestOutcome(scope, outcome)
      if (servedRoute !== undefined) governed.route = servedRoute
      try {
        // D-C06-1: `complete` prices the request and `audit` chains the
        // record, exactly as the chat route does.
        // The record states the decision path.
        const phasePath = runtime.phaseSpansSince(spanStart)
        if (phasePath.length > 0) {
          setPhaseOutcomes(scope, { phases: phasePath.map(span => ({ phase: span.phase, outcome: span.outcome })) })
        }
        await runtime.run(scope, governed, ['complete', 'audit'])
      } catch {
        // A closing phase degrades per its own policy; it must not turn a
        // response the client already received into an error.
      }
      if (reportedUsage === undefined) return
      const accumulator = new UsageAccumulator()
      accumulator.observe({ type: 'usage', usage: reportedUsage })
      const billing = billingFacts(scope)
      const record = buildUsageRecord({
        scope,
        request: governed,
        usage: accumulator,
        outcome,
        route: 'messages',
      })
      usageCounters.count(record)
      try {
        metrics.conversation('messages', record.outcome)
        metrics.usage({
          usage: reportedUsage,
          tenant: record.tenant,
          model: record.model,
          ...(record.compression === undefined ? {} : { compression: record.compression }),
          ...(billing?.costMicros === undefined ? {} : { costMicros: billing.costMicros }),
          cacheLayer: (reportedUsage.cacheReadTokens ?? 0) > 0 ? 'L0' : 'none',
        })
      } catch {
        // A failing metric sink must not change a response already relayed.
      }
      try {
        // The same projection the chat route uses: `/v1/messages` used to
        // drop three price fields, including the reason a row is unpriced.
        onUsage?.({ ...record, ...billingOf(billing) })
      } catch {
        // A failing usage sink must not change a response already relayed.
      }
    }

    try {
      // The passthrough is a data-plane route like any other: identity
      // first, then the body, then the governance phases. Even
      // the "not configured" answer comes after admission, so an
      // unauthenticated caller learns nothing about the deployment.
      const raw = await readBody(req, deps.maxBodyBytes)
      const body = parseJson(raw)
      const named = modelOf(body)
      if (named === undefined) {
        throw new GatewayError('invalid_request', 'the request does not name a model')
      }
      model = named
      // D-C06-1: the request surface and the ingress surface are the same
      // governance phases the chat route runs. `revise` rewrites the
      // codec's own body: the provider receives what the guardrail
      // approved, never a second parse of the original bytes.
      const codec = messagesCodec(raw, scope.requestId, model, scope.principal)
      governed = codec.request
      await runtime.run(scope, governed, GOVERNANCE_PHASES)
      // The one plan `cacheLookup` computed is rendered with the same
      // formatter as chat, so both wire shapes report identical L0 facts — and
      // the same opt-out suppresses both.
      if (planHeader !== false) {
        res.setHeader('X-Gateway-Cache-Plan', formatCachePlanHeader(cacheFacts(scope)))
      }
      // The warning is a response header, so it must be set before
      // either the streamed or the buffered response head is written.
      applyBudgetHeaders(res, scope)
      const revised = codec.writeBack() ? JSON.stringify(codec.body) : raw
      // `messages:complete` policy runs before the configuration check, and the
      // same visibility/capability rules as chat apply to this address. The
      // `authorize` phase has already enforced the key's entitlement; the
      // `route` phase has resolved the address to its ordered candidates
      // and recorded the pair that serves the request.
      //
      // The served pair is the one the upstream is dialled on: the route
      // phase's decision when a route plugin is registered, and the registry's
      // own resolution when one is not (a deployment without a route producer
      // has no phase to have decided). Either way the model it names is the id
      // the **provider** knows, not the gateway's address.
      const served = governed.route
        ?? registry.resolveAddress(model, { tenant: scope.tenant })[0]
      if (served === undefined) {
        throw new GatewayError('invalid_request', `model "${model}" has no target in this deployment`, { model })
      }
      servedRoute = served
      // The filter names the gateway model id, the same value the model list
      // and the route use; the request itself carries an address.
      const modelPolicy = modelFilter
        ? modelFilter({ id: gatewayModelOf(registry, served, model), provider: served.provider ?? 'aifudogs' })
        : true
      if (!modelPolicy) {
        throw new GatewayError('not_found', `model "${model}" is not available to this tenant`, { model })
      }
      if (!anthropic) {
        sendAnthropicError(res, new GatewayError('not_found', 'the Anthropic passthrough is not configured'), 501)
        return
      }
      // The upstream request names the served model, not the address the
      // caller typed: the provider knows its own id, and a strict upstream
      // refuses a gateway address. Every other byte of the
      // body is the caller's.
      const outbound = withServedModel(revised, served.model)
      // The caller's credential authenticates *this* gateway; it is not
      // the provider's credential and must not travel upstream. The route
      // travels with the call: the passthrough dials the target that was
      // served, not the first candidate of the address.
      const cachePlan = cachePlanFromScope(scope)
      const upstream = await anthropic(outbound, withoutCredential(req.headers), {
        scope,
        route: served,
        ...(cachePlan === undefined ? {} : { cachePlan }),
      })
      const contentType = Object.entries(upstream.headers)
        .find(([name]) => name.toLowerCase() === 'content-type')?.[1]
      const sse = contentType?.trim().toLowerCase().startsWith('text/event-stream') === true
      const inspectors = countedChunkInspectors(metrics, runtime.inspectorsForRequest().map(entry => entry.inspector))
      const hash = createHash('sha256')
      const inspected = upstream.status >= 200 && upstream.status < 300

      if (sse) {
        // The provider's SSE frames are relayed verbatim, but the
        // gateway must still claim the stream to any intermediary. An
        // upstream that omits X-Accel-Buffering must not make us relay an
        // unmarked stream — the chat route writes the same header via
        // `writeSSEHead`. Non-SSE responses keep the upstream's head untouched.
        res.writeHead(upstream.status, {
          ...upstream.headers,
          'x-accel-buffering': SSE_HEADERS['x-accel-buffering'],
        })
        let terminal = false
        let blocked: string | undefined
        // Usage is folded from the same decoded frames the inspector
        // sees, not re-parsed from a side channel. A stream that exceeds a
        // scanner bound drops the fold (never invents a count) and the relay
        // continues with the bytes as they arrived.
        let usage: AnthropicUsageState | undefined = inspected ? ANTHROPIC_USAGE_INITIAL : undefined
        for await (const item of decodeSseStream(upstream.body)) {
          if (item.kind === 'raw') {
            // The governance side channel is disabled for this response; the
            // provider's own tail is already on the wire, so no synthetic
            // terminal frame is appended (it could duplicate one).
            usage = undefined
            terminal = true
            await write(item.bytes)
            continue
          }
          const event = item.event
          if (usage !== undefined) usage = observeAnthropicUsage(usage, event)
          if (event.event === 'message_stop') terminal = true
          let frame: string | undefined
          let text: string | undefined
          if (inspected) {
            const verdict = await inspectMessageEvent(event, inspectors, scope, (failure) => {
              metrics.pluginFailed({
                plugin: failure.plugin,
                phase: 'streamChunk',
                policy: failure.policy,
                requestId: scope.requestId,
                error: failure.error,
                at: new Date().toISOString(),
              })
            })
            if (verdict.blocked !== undefined) {
              blocked = verdict.blocked
              break
            }
            frame = verdict.frame
            text = verdict.text
          }
          if (text !== undefined) {
            hash.update(text, 'utf8')
            responseChars += text.length
          }
          await write(frame ?? `${event.raw}\n\n`)
        }
        if (blocked !== undefined) {
          outcome = 'guardrail'
          abortRequest(scope, 'guardrail')
          await write(renderSseEvent('error', {
            type: 'error',
            error: { type: 'guardrail_violation', message: blocked },
          }))
          await write(renderSseEvent('message_stop', { type: 'message_stop' }))
          responseHash = hash.digest('hex')
        } else {
          // A truncated stream must not leave the client hanging.
          if (!terminal) await write(renderSseEvent('message_stop', { type: 'message_stop' }))
          responseHash = hash.digest('hex')
        }
        reportedUsage = usage === undefined ? undefined : anthropicUsage(usage)
        // Before the response ends the chain holds the record with its hash
        // on the span, and the row is handed to the usage sink. The sinks and
        // any deferred drain belong to the composition root, so the last
        // frame promises those facts, not an on-disk row.
        await close()
        res.end()
        return
      }

      // A non-streamed response is one JSON body. It is inspected before
      // the head goes out, so a block is a proper HTTP error.
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of upstream.body) {
        size += chunk.length
        if (size > deps.maxBodyBytes) break
        chunks.push(chunk)
      }
      let payload = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')
      if (inspected && upstream.status >= 200 && upstream.status < 300) {
        let parsed: unknown
        try {
          parsed = JSON.parse(payload)
        } catch {
          parsed = undefined
        }
        if (parsed !== undefined) {
          const verdict = await inspectMessageJson(parsed, inspectors, scope, (failure) => {
            metrics.pluginFailed({
              plugin: failure.plugin,
              phase: 'streamChunk',
              policy: failure.policy,
              requestId: scope.requestId,
              error: failure.error,
              at: new Date().toISOString(),
            })
          })
          if (verdict.blocked !== undefined) {
            outcome = 'guardrail'
            throw new GatewayError('forbidden', verdict.blocked, { guardrail: true })
          }
          if (verdict.json !== undefined) payload = JSON.stringify(verdict.json)
          const reported = (parsed as { usage?: unknown }).usage
          if (reported !== undefined) {
            // The wire usage block is read through the same fold the stream
            // uses. A non-streamed body never carries `message_stop`, so the
            // fold never completes and the row carries no usage — the same
            // result the replaced observer produced.
            reportedUsage = anthropicUsage(observeAnthropicUsage(ANTHROPIC_USAGE_INITIAL, {
              event: 'message_delta',
              data: JSON.stringify({ usage: reported }),
            }))
          }
        }
      }
      hash.update(payload, 'utf8')
      responseChars = payload.length
      responseHash = hash.digest('hex')
      await close()
      res.writeHead(upstream.status, upstream.headers)
      await write(payload)
      res.end()
    } catch (error) {
      // The Messages catch read the settled facts, never the connection: it has
      // no abort controller of its own (a client hang-up is `clientGone`), and
      // it never classified `ChunkAbort`. Both stay off so the outcome is the
      // decision, exactly as before the helper existed.
      outcome = requestOutcomeOf(scope, undefined, error, {
        trustAbortReason: false,
        chunkAbortIsGuardrail: false,
      })
      throw error
    } finally {
      try {
        await close()
      } catch {
        // A failing ledger or audit sink must not change the response.
      }
      // Same self-time contract as the chat route: every phase handler except
      // the upstream wait, published once on every exit path.
      metrics.observedGatewayLatency(scope.requestId)
      try {
        // The access log names what the caller asked for — the address, not
        // the served model — exactly as the chat route's entry does.
        deps.accessLog?.({
          requestId: scope.requestId,
          tenant: scope.tenant,
          route: 'messages',
          model,
          status: res.statusCode,
          durationMs: performance.now() - requestStartedAt,
          aborted: outcome === 'guardrail' || clientGone,
          phases: runtime.phaseSpansSince(spanStart).map(span => ({
            plugin: span.plugin,
            phase: span.phase,
            durationMs: span.durationMs,
            outcome: span.outcome,
          })),
        })
      } catch {
        // A broken sink must not take the response down.
      }
    }
  })
}
