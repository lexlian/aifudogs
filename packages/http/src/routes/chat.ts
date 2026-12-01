// SPDX-License-Identifier: Apache-2.0
/**
 * `POST /v1/chat/completions` — the OpenAI-compatible pipeline.
 *
 * The route runs the opening phases, joins the L1 single flight, dispatches
 * the provider call through the chunk waterfall, then either streams the
 * rendered frames or collects them into one completion. Settlement, metrics,
 * the span, the usage sink and the access log are all driven from the one
 * record `buildUsageRecord` produces.
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  FAILOVER_ATTEMPTS,
  GatewayError,
  UsageAccumulator,
  attemptsOf,
  hopsOf,
  parseChatRequest,
  renderOpenAICompletion,
} from '@aifudogs/gateway-core'
import type {
  GatewayRequest,
  RequestUsage,
  RouteDecision,
  StreamChunk,
  UsageAttempt,
} from '@aifudogs/gateway-core'
import {
  CLOSING_PHASES,
  OPENING_PHASES,
  attachAbortController,
  auditRecordHash,
  billingFacts,
  cacheDecision,
  cacheDecisionRecord,
  cacheFacts,
  formatCachePlanHeader,
  guardrailFacts,
  setAuditResponse,
  setPhaseOutcomes,
  setRequestOutcome,
  setResponseChunks,
  runChunkWaterfall,
  traceId,
} from '@aifudogs/gateway-plugin'
import type { CachedResponse, GatewayRuntime, RequestScope } from '@aifudogs/gateway-plugin'
import { cacheEntryFor, publishableResponse, toCachedResponse } from '@aifudogs/gateway-first-party-plugins'
import type { AddressClassification, ModelRegistry } from '@aifudogs/gateway-registry'
import type { WithAdmission } from '../admission.ts'
import type { GatewayMetrics } from '../observability.ts'
import { requestOutcomeOf } from '../outcome.ts'
import { countedChunkInspectors } from '../chunk-surface.ts'
import { applyBudgetHeaders } from './budget-headers.ts'
import type { GenAiSpan } from '../spans.ts'
import { spanOfRequest } from '../spans.ts'
import { collect } from '../sse.ts'
import { respondStream } from '../streaming.ts'
import { AUDIT_PAYLOAD_LIMIT, parseJson, readBody, sendError, sendJson } from '../transport.ts'
import { billingOf, buildUsageRecord } from '../usage-record.ts'
import type { UsageCounters } from '../usage-record.ts'
import type { AccessLogEntry, GatewayServerOptions, UpstreamDispatch, UsageSinkRecord } from '../server.ts'

/**
 * The value a leader publishes to its single-flight followers.
 *
 * It is a `CachedResponse` projected by the store's own `toCachedResponse`, so
 * a replay carries the same usage, target and timestamps as a real store hit —
 * no fabricated `Date.now()` values. The flight itself is the `cache` package's
 * generic, type-erased at runtime; this local structural shape is the only
 * place the HTTP route names the value, so the composition root needs no change
 * and `cache/src/single-flight.ts` stays untouched.
 */
type Replay = CachedResponse

type ReplayFlight =
  | {
    readonly role: 'leader'
    complete(value: Replay | undefined): void
    fail(error: unknown): void
  }
  | { readonly role: 'follower'; readonly result: Promise<Replay | undefined> }
type LeaderReplayFlight = Extract<ReplayFlight, { role: 'leader' }>

/** The seams the chat route is composed with. */
export interface ChatRouteDeps {
  readonly runtime: GatewayRuntime
  readonly registry: ModelRegistry
  readonly dispatch: UpstreamDispatch
  readonly metrics: GatewayMetrics
  readonly heartbeatMs: number
  readonly maxBodyBytes: number
  readonly cache?: GatewayServerOptions['cache']
  /**
   * Whether to report the L0 plan in `X-Gateway-Cache-Plan`; defaults to true.
   *
   * Top-level rather than under `cache`: the header describes the L0 lookup,
   * which runs whether or not L1 has a store, and Messages emits the identical
   * header from the same flag.
   */
  readonly planHeader?: boolean
  readonly captureAuditPayload?: boolean
  readonly policyVersion?: () => string | undefined
  readonly spanSink?: (span: GenAiSpan) => void
  readonly onUsage?: (record: UsageSinkRecord) => void
  readonly accessLog?: (entry: AccessLogEntry) => void
  readonly usage: UsageCounters
  readonly withAdmission: WithAdmission
}

/**
 * The attempt list the ledger will settle, projected at head time.
 *
 * The walk records an attempt when it *finishes*, so the pair now serving the
 * stream is not in the metadata list yet when `beforeHead` writes the header.
 * Append that in-flight pair when the list does not already end with it (the
 * same projection the terminal frame uses); the core hop rule then reads the
 * complete list and agrees with the ledger. A walk that has already exhausted
 * every candidate ends with a failed pair and needs no projection.
 * @param request - the request whose head is about to go out.
 * @returns the attempts `hopsOf` should count.
 */
function settledAttemptsOf(request: GatewayRequest): readonly UsageAttempt[] {
  const attempts = attemptsOf(request.metadata)
  const route = request.route
  if (route === undefined) return attempts
  const current = { model: route.model, provider: route.provider ?? 'unknown' }
  const last = attempts.at(-1)
  if (last !== undefined && last.provider === current.provider && last.model === current.model) return attempts
  return [...attempts, { ...current, outcome: 'ok' as const }]
}

/**
 * Set the route-attribution response headers.
 *
 * They are set after the opening phases and before any response head, so a
 * streamed and a buffered response carry the same facts. `Model-Resolved` is
 * the concrete upstream model the registry resolved (which may differ from
 * the requested id); `Route-Reason` is the registry's own decision reason.
 *
 * `Fallback-Count` is the number of failover **hops taken** — attempts made
 * minus the attempt that served the response, `0` when the first candidate
 * succeeds. It is read from the attempts the walk recorded, not from the
 * candidate index the walk sets before an attempt, because an index measures a
 * position in a list and the header promises a measurement of what the gateway
 * did (D73). The two paths hand over attempts from different owners: a streamed
 * response before its head (the walk's list, with the failing attempts in it)
 * and a buffered one after `finish()` has moved that list onto the usage
 * accumulator. Core's `hopsOf` is the one hop rule, shared with the ledger.
 *
 * ===== BEHAVIOUR CHANGE — D2 =====
 * Do not fold this into a refactor: this is the only line whose
 * wire-visible meaning changes.
 *   BEFORE: `String(fallbackCount(attempts))` counted `outcome === 'error'`
 *           entries — `[error, error]` reported **2**.
 *   AFTER:  `String(hopsOf(attempts))` reports `attempts − 1`, clamped at zero
 *           — `[error, error]` reports **1**, matching the ledger. Only the
 *           all-candidates-fail case moves; every other sequence is unchanged.
 * The model/reason headers and every terminal frame byte stay as they were.
 * ==================================================================
 * @param res - the response whose head is not yet written.
 * @param route - the resolved route.
 * @param attempts - the recorded attempts, from metadata or the usage record.
 */
function setRouteHeaders(res: ServerResponse, route: RouteDecision, attempts: readonly UsageAttempt[] | undefined): void {
  res.setHeader('X-Gateway-Model-Resolved', route.model)
  if (route.reason !== undefined && route.reason.length > 0) {
    res.setHeader('X-Gateway-Route-Reason', route.reason)
  }
  res.setHeader('X-Gateway-Fallback-Count', String(hopsOf(attempts)))
}

/** Build the chat route handler. */
export function createChatRoute(deps: ChatRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { runtime, registry, dispatch, metrics, cache, planHeader, usage: usageCounters } = deps

  /**
   * Whether the addressed model set declares the `vision` capability.
   *
   * The request-body rule accepts array content only for a model that
   * declares vision, and the **gateway model id** is the fact the registry
   * holds — not the second segment of the address, which may be a virtual-model
   * id or a model that the deployment maps to a different upstream name. A VM
   * address has no single model, so it accepts array content when any of its
   * models does: the VM's capability check is per candidate pair.
   * @param address - the requested model address.
   * @returns whether the address declares vision; a non-address is not vision.
   */
  const visionOf = (address: string): boolean => {
    let classified: AddressClassification
    try {
      classified = registry.classifyAddress(address)
    } catch {
      // Not an address: the policy phase refuses it with the one 404 body, and
      // the body-shape rule is not the place to re-decide that.
      return false
    }
    if (classified.kind === 'provider') return registry.supports(classified.model, 'vision')
    const virtualModel = registry.virtualModel(classified.id)
    return virtualModel?.models.some(entry => registry.supports(entry.model, 'vision')) ?? false
  }

  /** Run one already-parsed request to completion. */
  const serve = async (res: ServerResponse, parsed: GatewayRequest, scope: RequestScope, route: string): Promise<void> => {
    // A client disconnect cancels the upstream call, so a slow
    // provider is not left generating into a dead socket.
    const controller = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) controller.abort('client')
    }
    res.on('close', onClose)
    attachAbortController(scope, controller)

    // The accumulator observes exactly what the client received,
    // so the record's usage is the provider's block, not a re-count. A
    // usage frame after `finish` is normal on the OpenAI wire; it is
    // recorded wherever it appears, not flagged.
    const usage = new UsageAccumulator()
    // The response digest is cheap and always recorded; the text is
    // retained only for `full_payload`, and even then it is bounded.
    const auditHash = createHash('sha256')
    const auditText: string[] = []
    let auditChars = 0
    let auditTruncated = false
    // The inter-token latency is the gap the client actually
    // waits between content deltas. Measured on the emit side, so it
    // includes the gateway's own inspection and write cost — which is the
    // latency the caller experiences.
    let lastContentAt: number | undefined
    // `overhead` is the interval the design names — upstream send
    // to the client's first byte. `dispatch` is lazy, so the upstream
    // request is sent on the first `next()`; that is where the clock starts.
    let dispatchStartedAt: number | undefined
    let upstreamDoneAt: number | undefined
    // One provider fault is one incident. The adapter converts a
    // mid-stream fault into a terminal `error` chunk and returns normally,
    // so this flag makes the converted path and the thrown path agree.
    let providerFaultCounted = false
    /** Count one provider fault, at most once per request. */
    const countProviderFault = (code: string): void => {
      if (providerFaultCounted) return
      providerFaultCounted = true
      metrics.providerFailed(parsed.route?.provider ?? 'unknown', code)
    }
    const observed = async function* (source: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
      try {
        for await (const chunk of source) {
          // A replayed entry is not a provider report: observing its `usage`
          // frame would bill the hit as if the provider had just answered
          // The frame is still relayed, because it is part of the body
          // the client originally received.
          if (cacheHit === undefined) usage.observe(chunk)
          // D-C6: the tee. The client's chunk is yielded unchanged below; the
          // copy is memory-only and bounded, and an overflow simply makes the
          // response uncacheable rather than slowing the relay.
          if (collecting && !collectedOverflow) {
            collected.push(chunk)
            collectedBytes += chunk.type === 'text-delta' || chunk.type === 'reasoning-delta'
              ? chunk.text.length
              : chunk.type === 'tool-call-delta' ? chunk.argumentsDelta.length : 32
            if (collectedBytes > maxEntryBytes) {
              collectedOverflow = true
              collected.length = 0
            }
          }
          // A converted mid-stream fault arrives as a terminal chunk,
          // not a throw, so it never reaches `recordFailure`. Count it here
          // from the chunk's own failure code, so the metric and the usage
          // record (`reason === 'error'`) agree about the outcome.
          if (chunk.type === 'finish' && chunk.reason === 'error') {
            countProviderFault(chunk.error?.code ?? 'upstream_error')
          }
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
            const now = performance.now()
            if (lastContentAt !== undefined) metrics.observedItl(now - lastContentAt)
            lastContentAt = now
          }
          if (chunk.type === 'text-delta') {
            auditHash.update(chunk.text, 'utf8')
            auditChars += chunk.text.length
            if (deps.captureAuditPayload === true && !auditTruncated) {
              if (auditChars > AUDIT_PAYLOAD_LIMIT) auditTruncated = true
              else auditText.push(chunk.text)
            }
          }
          yield chunk
        }
      } finally {
        // The source is exhausted (or aborted): the upstream is done. This is
        // the full upstream interval, including generation after the first byte.
        if (dispatchStartedAt !== undefined) upstreamDoneAt = performance.now()
      }
    }
    // Hand the walk's attempts to the ledger before the record is built.
    // This used to happen only in `finish()`, but the streamed path settles
    // at the end of `respondStream` — before the `finally` runs `finish()` —
    // so the ledger row was built with no attempts and a hop count of 0 while
    // the header reported the real count. Moving the (idempotent) hand-off to
    // settlement makes both surfaces read the same list. `finish()` calls it
    // too, before the closing phases, so a plugin there still sees the attempts.
    const takeAttempts = (): void => {
      const attempts = attemptsOf(parsed.metadata)
      if (!parsed.metadata.has(FAILOVER_ATTEMPTS)) return
      for (const attempt of attempts) usage.recordAttempt(attempt)
      parsed.metadata.delete(FAILOVER_ATTEMPTS)
    }
    // The record is built once; the `complete` phase prices it and the
    // `finally` writes it, so the row carries the price.
    let settled: RequestUsage | undefined
    /**
     * What a refusal reports instead of the response's defaults.
     *
     * The row is settled (and enqueued) before `sendError` writes the refusal,
     * so `res.statusCode` still holds the default `200` at that point: the
     * status has to come from the error. A refusal that landed in the opening
     * phases was never dispatched, so no model served it — crediting the
     * requested address would tell a ledger reader that a model ran a request
     * the client saw refused.
     */
    interface Refusal {
      readonly status: number
      /** The refusal landed before any dispatch, in the opening phases. */
      readonly unserved: boolean
    }
    const settle = (outcome?: 'aborted' | 'guardrail' | 'error', refusal?: Refusal): RequestUsage => {
      if (settled !== undefined) return settled
      takeAttempts()
      const record = buildUsageRecord({
        scope,
        request: parsed,
        status: refusal?.status ?? res.statusCode,
        ...(refusal?.unserved === true ? { servedModel: '' } : {}),
        usage,
        ...(outcome !== undefined ? { outcome } : {}),
        ...(cacheHit !== undefined ? { cacheHit } : {}),
        route: 'chat.completions',
      })
      usageCounters.count(record)
      settled = record
      return record
    }
    /**
     * Close the request's accounting exactly once.
     *
     * The `complete` and `audit` phases run, the record is priced, the chain
     * hash is on the span, and the row is handed to the usage sink. That
     * hand-off enqueues the row; the writer and its drain belong to the
     * composition root, so a 200 means the row was passed over, not that it
     * is on disk. A non-streamed response calls this **before** sending the
     * body; a streamed response has already sent its head, so the `finally`
     * does it.
     */
    let finished = false
    const finish = async (): Promise<void> => {
      if (finished) return
      finished = true
      if (usage.observedUsage !== undefined) parsed.usage = usage.observedUsage
      // A hit has no provider usage block. Pricing reads `request.usage`,
      // so an explicit zero lets the rate card produce a `costMicros: 0`
      // row with its version, instead of an unpriced one that looks like an
      // omission.
      else if (cacheHit !== undefined) parsed.usage = { inputTokens: 0, outputTokens: 0 }
      // Keep the hand-off before the closing phases (idempotent — the
      // streamed path already moved it in `settle()` before `finish()` ran).
      takeAttempts()
      if (auditChars > 0) {
        setAuditResponse(scope, {
          hash: auditHash.digest('hex'),
          chars: auditChars,
          truncated: auditTruncated,
          ...(auditText.length > 0 ? { text: auditText.join('') } : {}),
        })
      }
      // D-C6: hand the collected response to the `complete` phase, which
      // owns the write. The fact is set even for an overflow so the plugin
      // can see why nothing was stored, and only for a leader's miss — a
      // follower already has the leader's replay.
      if (collecting) {
        setResponseChunks(scope, {
          chunks: collected,
          streamed: parsed.stream,
          bytes: collectedBytes,
          overflow: collectedOverflow,
        })
      }
      // D-C06-6: the audit record states how the request ended. The
      // accumulator already knows, because every abort path marked it
      // before this point; inferring the outcome from a usage block made a
      // terminated stream look like an allowed one.
      setRequestOutcome(scope, usage.settledOutcome)
      // The audit record states the request's decision path — which gates it
      // passed and where it stopped. Captured before the closing phases run,
      // so it covers the opening phases only.
      const phasePath = runtime.phaseSpansSince(spanStart)
      if (phasePath.length > 0) {
        setPhaseOutcomes(scope, { phases: phasePath.map(span => ({ phase: span.phase, outcome: span.outcome })) })
      }
      await runtime.run(scope, parsed, CLOSING_PHASES, { route })
      // The priced cost the `complete` phase attached.
      const record = settle()
      // Publish to followers exactly what the store's write path accepts.
      // A cancelled/partial stream, an overflow or a policy that refuses the
      // write must not become a follower's `hit`. The leader's own response is
      // unaffected: it still relays whatever the provider sent. The replay is
      // built from the same entry + `toCachedResponse` projection the store
      // uses, so usage, targetId and the real timestamps survive.
      let published: Replay | undefined
      if (flight !== undefined && decision !== undefined && collecting && !collectedOverflow) {
        const cacheability = {
          ...(cache?.l1 !== undefined ? { l1: cache.l1 } : {}),
          bytes: collectedBytes,
          streamed: parsed.stream,
          guardrailBlocked: guardrailFacts(scope)?.action === 'block',
        }
        if (publishableResponse(parsed, collected, cacheability)) {
          const entry = cacheEntryFor(parsed, scope, decision.key, collected, cacheability)
          if (entry !== undefined) published = toCachedResponse(entry)
        }
      }
      flight?.complete(published)
      const billing = billingFacts(scope)
      // The record is the accounting truth; the metrics and the
      // span are derived from it, so a panel can never disagree with the
      // ledger row it summarises.
      // One cache decision and one price projection, consumed by the
      // metrics, the span and the usage sink below. The layer used to be
      // recomputed at both call sites; it is now computed once.
      const cacheRecord = cacheDecisionRecord({
        ...(decision === undefined ? {} : { mode: decision.mode }),
        servedL1: cacheHit !== undefined,
        providerCacheRead: (record.usage.cacheReadTokens ?? 0) > 0,
      })
      const price = billingOf(billing)
      // D81: the metric dimension is the ONE node the request was
      // attributed to.
      const orgUnit = scope.principal.orgUnitId
      metrics.conversation(route, record.outcome)
      metrics.usage({
        ...(record.usage === undefined ? {} : { usage: record.usage }),
        tenant: scope.tenant,
        ...(orgUnit === undefined ? {} : { orgUnit }),
        model: parsed.model,
        ...(record.compression === undefined ? {} : { compression: record.compression }),
        ...(parsed.route?.provider !== undefined ? { provider: parsed.route.provider } : {}),
        ...(price.costMicros === undefined ? {} : { costMicros: price.costMicros }),
        ...(price.cacheSavingsMicros === undefined ? {} : { cacheSavingsMicros: price.cacheSavingsMicros }),
        cacheLayer: cacheRecord.layer,
      })
      metrics.observedDuration(performance.now() - requestStartedAt)
      if (record.firstTokenMs !== undefined) metrics.observedTtft(record.firstTokenMs)
      const policyVersion = deps.policyVersion?.()
      // The audit phase ran at the top of `finish()`, so its real chained hash
      // is already on the scope here. An unset key stays absent on the span.
      const recordHash = auditRecordHash(scope)
      // D2: a missing trace is omitted from the span exactly as the audit
      // producer omits it — both read the one typed `traceId(scope)` accessor.
      // A request id is not a trace id — substituting one would invent evidence.
      const spanTraceId = traceId(scope)
      try {
        deps.spanSink?.(spanOfRequest(parsed, {
          ...(spanTraceId === undefined ? {} : { traceId: spanTraceId }),
          requestId: scope.requestId,
          startedAt: record.startedAt,
          durationMs: performance.now() - requestStartedAt,
          model: parsed.model,
          principal: scope.principal,
          ...(price.costMicros === undefined || price.rateCardVersion === undefined
            ? {}
            : {
              costMicros: price.costMicros,
              rateCardVersion: price.rateCardVersion,
            }),
          cacheLayer: cacheRecord.layer,
          outcome: record.outcome,
          ...(record.finishReason === undefined ? {} : { finishReasons: [record.finishReason] }),
          ...(policyVersion === undefined ? {} : { policyVersion }),
          ...(recordHash === undefined || recordHash.length === 0 ? {} : { auditRecordHash: recordHash }),
        }))
      } catch {
        // A broken exporter must not take the response down.
      }
      try {
        // One projection from the `complete` phase's fact onto the row: both
        // routes spread it, so a price field cannot be dropped by one of them.
        deps.onUsage?.({ ...record, ...price })
      } catch {
        // A broken usage sink must not take the response down.
      }
    }

    /**
     * Record an error the request ended with.
     *
     * Only the upstream classes are counted here: a budget rejection or a
     * plugin failure is already attributed by the error sink, and counting
     * it twice would make one incident look like two. `countProviderFault`
     * also guarantees one count per request, so a converted terminal chunk
     * followed by a throw cannot double-report.
     */
    const recordFailure = (error: unknown): void => {
      if (!(error instanceof GatewayError)) return
      if (error.code !== 'upstream_error' && error.code !== 'rate_limited' && error.code !== 'local_model_loading') return
      // A rate-limit refusal before the opening phases settle is the gateway's
      // own control decision (the local `budget` limiter), not an upstream
      // fault, so it must not inflate `gateway_provider_error_total`. An
      // upstream 429 is discovered while dispatching, after `opening` is
      // false, and stays a provider error.
      if (opening && error.code === 'rate_limited') return
      countProviderFault(error.code)
    }

    const spanStart = runtime.phaseSpanCursor()
    const requestStartedAt = performance.now()
    // Declared before the opening phases so `finish()` — defined above, run
    // from the `finally` — closes over them on every exit path, including a
    // refusal that never reaches the success path.
    let cacheHit: CachedResponse | undefined
    // Hoisted so `finish()` can publish the replay from the store's own
    // projection: the decision is taken inside the `try` but consumed in the
    // `finally`/post-body path where `finish()` runs.
    let decision: ReturnType<typeof cacheDecision>
    let flight: LeaderReplayFlight | undefined
    let collecting = false
    const maxEntryBytes = cache?.l1?.maxEntryBytes ?? 256 * 1_024
    const collected: StreamChunk[] = []
    let collectedBytes = 0
    let collectedOverflow = false
    // True until the opening phases return. An error before that point is a
    // control refusal (`authorize`, `budget`, `egressGuard`), not a fault on
    // the dispatch path, so it is classified from the settled facts.
    let opening = true
    try {
      // The opening phases run eagerly, before any response header, so a
      // fail-closed policy is a proper error response rather than a
      // truncated stream. They run inside this `try` because a refusal must
      // still reach the `finally`: the usage row, the access-log entry and the
      // audit-chain record are written there.
      await runtime.run(scope, parsed, OPENING_PHASES, { route })
      opening = false
      // The usage record names the model the route phase selected, not
      // the one the caller typed. A tier pick or a failover hop is therefore
      // visible to the ledger, the audit event and the chargeback exporter.
      usage.recordRoute(parsed.model, parsed.route)
      // The attribution headers are facts the route phase produced, so
      // they are set before the response head (streamed or buffered). No hop
      // can have been taken yet; the streamed path rewrites the count at the
      // head, and the buffered path after the walk has finished.
      if (parsed.route !== undefined) setRouteHeaders(res, parsed.route, settledAttemptsOf(parsed))
      // D28: the warning is a header, so it must be set before the
      // stream head (or the non-streamed body) is written.
      applyBudgetHeaders(res, scope)
      // D-C5/D-C7: the L1 decision was taken at the `route` phase, after the
      // served target existed. A hit means the dispatch thunk is never
      // called; a miss means this caller may lead the key's single flight.
      decision = cacheDecision(scope)
      // Count the lookup once, where the route phase's decision is consumed.
      // A bypass made no lookup; only hit and miss are real L1 observations.
      if (decision?.mode === 'hit' || decision?.mode === 'miss') {
        metrics.observedL1Lookup(decision.mode)
      }
      cacheHit = decision?.mode === 'hit' ? decision.entry : undefined
      if (cacheHit === undefined && decision?.mode === 'miss' && cache?.singleFlight !== undefined) {
        const ticket = cache.singleFlight.begin(decision.key) as unknown as ReplayFlight
        if (ticket.role === 'follower') {
          // Join the leader's provider call instead of making a second one.
          // The leader publishes only what the store accepts; a response
          // it refused (a cancelled/partial stream, an overflow, streaming
          // disabled, …) arrives as `undefined`, so this caller proceeds as an
          // ordinary miss — dispatching its own call and leaving `cacheHit`
          // unset, which keeps `X-Gateway-Cache: hit` off its response.
          const replayed = await ticket.result
          if (replayed !== undefined && replayed.chunks.length > 0) cacheHit = replayed
        } else {
          flight = ticket
        }
      }
      collecting = cacheHit === undefined && decision?.mode === 'miss'
      // D-C1: the L0 plan the `cacheLookup` phase recorded before the route.
      // Without it a client cannot tell "no stable prefix" from "below the
      // provider minimum" from "L0 is off" — all three looked like an absent
      // cache in this header set.
      if (planHeader !== false) {
        res.setHeader('X-Gateway-Cache-Plan', formatCachePlanHeader(cacheFacts(scope)))
      }
      // D-C5: `off` is a fact, not a missing header: a disabled layer and a
      // bypassed request must not look the same to a client.
      res.setHeader('X-Gateway-Cache', cacheHit !== undefined
        ? 'hit'
        : cache?.l1?.enabled !== true
          ? 'off'
          : decision?.mode ?? 'bypass')
      // D-C10-8: the counted wrapper times each inspection —
      // `gateway_chunk_overhead_ms` is the gateway's own cost, not the upstream
      // wait the iterator also covers — and records the `streamChunk` surface's
      // entered/blocked counts, which the phase path cannot: `run()` never
      // runs `streamChunk`.
      const inspectors = countedChunkInspectors(
        metrics,
        runtime.inspectorsForRequest().map(entry => entry.inspector),
      )
      dispatchStartedAt = cacheHit === undefined ? performance.now() : undefined
      // A hit replays the stored canonical chunks, and still passes the
      // chunk waterfall: a cached response must not bypass the guardrail.
      const upstream = cacheHit !== undefined
        ? (async function* (): AsyncGenerator<StreamChunk> {
          for (const chunk of cacheHit!.chunks) yield chunk
        })()
        // The `upstream` phase records the dispatch thunk for the
        // resolved target; the handler only consumes it. The injected
        // dispatcher remains the fallback for a request with no target.
        : parsed.dispatch?.(controller.signal) ?? dispatch(parsed, scope, controller.signal)
      // A contained inspector fault raises the same counter and error-sink
      // report the phase path raises (A2). Without this the degradation would
      // be visible only on the request scope.
      const source = runChunkWaterfall(upstream, inspectors, scope, (failure) => {
        metrics.pluginFailed({
          plugin: failure.plugin,
          phase: 'streamChunk',
          policy: failure.policy,
          requestId: scope.requestId,
          error: failure.error,
          at: new Date().toISOString(),
        })
      })
      if (parsed.stream) {
        const result = await respondStream({
          res,
          request: parsed,
          scope,
          source: observed(source),
          heartbeatMs: deps.heartbeatMs,
          beforeHead: () => {
            // The walk has recorded the candidates it left behind by the time
            // the first frame is ready, so this is the measurement the header
            // promises — not the map write that preceded each attempt.
            if (parsed.route !== undefined) {
              setRouteHeaders(res, parsed.route, settledAttemptsOf(parsed))
            }
          },
          onOutcome: (outcome) => {
            if (outcome.outcome !== undefined) usage.mark(outcome.outcome)
            if (outcome.outcome === 'error' && outcome.error !== undefined) recordFailure(outcome.error)
          },
        })
        settle(result.outcome)
        return
      }
      const chunks = await collect(observed(source))
      const terminal = chunks.find(chunk => chunk.type === 'finish')
      if (terminal?.type === 'finish' && (terminal.reason === 'error' || terminal.reason === 'cancelled')) {
        settle(terminal.reason === 'error' ? 'error' : 'aborted')
        sendError(res, new GatewayError('upstream_error', terminal.error?.message ?? 'the request ended abnormally'))
        return
      }
      // The row is enqueued before the body; the writer that drains it is
      // owned by the composition root, so a 200 does not promise a disk row.
      await finish()
      // `finish()` moved the walk's attempts onto the accumulator and cleared
      // the metadata, so the count is read from where they now live.
      if (parsed.route !== undefined) setRouteHeaders(res, parsed.route, usage.attempts)
      sendJson(res, 200, renderOpenAICompletion(chunks, parsed))
    } catch (error) {
      // A refusal raised by an opening phase (`authorize` → 403, `budget` →
      // 402, `egressGuard` → a guardrail block) lands here instead of
      // escaping to `withAdmission`, because the `finally` below is what
      // writes the usage row, the access log and the audit-chain record, and
      // a refused request must leave all three behind (the audit record says
      // `deny` for a policy deny or a guardrail block). It is not
      // rethrown: admission would render a second response over this one.
      //
      // The two halves read different evidence: an opening refusal is the fact
      // the phase refused on, and a guardrail abort whose facts did not say
      // `block` is an error there; past the opening phases the signal names the
      // ending. Neither half ever read the error class, so a bare `ChunkAbort`
      // stays an error on this route — the stream writer is the one caller that
      // treats it as a guardrail termination.
      const outcome = opening
        ? requestOutcomeOf(scope, controller.signal, error, {
          trustAbortReason: false,
          chunkAbortIsGuardrail: false,
        })
        : requestOutcomeOf(scope, controller.signal, error, {
          consultFacts: false,
          chunkAbortIsGuardrail: false,
        })
      // Written before the closing phases run, and `settle` marks the
      // accumulator so the row and the audit record agree on the outcome.
      setRequestOutcome(scope, outcome)
      settle(outcome, {
        status: error instanceof GatewayError ? error.status : 500,
        unserved: opening,
      })
      recordFailure(error)
      // A throwing leader must release its key now, not at a follower's
      // deadline. `fail()` publishes absence, so any follower dispatches its
      // own request instead of waiting behind a leader that never published.
      flight?.fail(error)
      flight = undefined
      sendError(res, error)
    } finally {
      res.off('close', onClose)
      await finish()
      // Publish this request's gateway self time — every phase handler except
      // the upstream wait — on every exit path, including a refused admission.
      metrics.observedGatewayLatency(scope.requestId)
      if (dispatchStartedAt !== undefined && upstreamDoneAt !== undefined) {
        metrics.observedUpstreamLatency(upstreamDoneAt - dispatchStartedAt)
      }
      try {
        deps.accessLog?.({
          requestId: scope.requestId,
          tenant: scope.tenant,
          route,
          model: parsed.model,
          status: res.statusCode,
          durationMs: performance.now() - requestStartedAt,
          aborted: controller.signal.aborted,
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
  }

  return deps.withAdmission('chat:complete', { allow: ['POST'], trace: true }, async ({ req, res, id, scope }) => {
    const raw = await readBody(req, deps.maxBodyBytes)
    const body = parseJson(raw)
    // The array content form is accepted only when the requested
    // model declares the vision capability, so the registry — not the
    // codec — owns the capability rule.
    const requested = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as { model?: unknown }).model
      : undefined
    // The request names an address; the capability is a fact about the model, so
    // the registry classifies the address and the vision rule reads the gateway
    // model id (or, for a VM, whether any of its models declares it).
    const vision = typeof requested === 'string' && visionOf(requested)
    const parsed = parseChatRequest(body, id, { vision })
    parsed.action = 'chat:complete'
    parsed.principal = scope.principal
    // The opening phases resolve the route and enforce the policy; the
    // handler dispatches them rather than calling either service.
    await serve(res, parsed, scope, 'chat.completions')
  })
}
