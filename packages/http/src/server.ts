// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's HTTP data plane.
 *
 * The routes are registered on `dsh-host-webserver` — the harness's HTTP
 * substrate, whose gzip middleware already excludes `text/event-stream` — so
 * a streamed response is never compressed by the gateway itself.
 *
 * The server is a Cordis plugin, not a `GatewayPlugin`: it is the host the
 * phase layer runs inside, not a phase contributor. This file is the
 * composition root only: it reads the options, builds the admission seam and
 * the route handlers, and registers them through one effect.
 */

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, RequestUsage, RouteDecision, StreamChunk, UpstreamDispatch as CoreUpstreamDispatch, UsagePrice } from '@aifudogs/gateway-core'
import type { CachePlanFacts, Context, GatewayRuntime, RequestScope } from '@aifudogs/gateway-plugin'
import type { ModelRegistry } from '@aifudogs/gateway-registry'
import { AdmissionCounters, createAdmission } from './admission.ts'
import { InFlightGate } from './in-flight.ts'
import type { DrainResult } from './in-flight.ts'
import { GatewayMetrics } from './observability.ts'
import { Readiness } from './readiness.ts'
import type { ReadinessOptions } from './readiness.ts'
import type { GenAiSpan } from './spans.ts'
import { createAdminRoutes } from './routes/admin.ts'
import { createChatRoute } from './routes/chat.ts'
import { createHealthRoutes } from './routes/health.ts'
import { createMessagesRoute } from './routes/messages.ts'
import { createModelRoutes } from './routes/models.ts'
import { DEFAULT_HEARTBEAT_MS } from './sse.ts'
import { AUDIT_PAYLOAD_LIMIT, DEFAULT_MAX_BODY_BYTES, ROUTES, parseJson, readBody, sendJson } from './transport.ts'
import { UsageCounters } from './usage-record.ts'

/**
 * The provider dispatch seam.
 *
 * The composition root fills this with real provider adapters; a mock lets the
 * server run and be tested end to end. The dispatcher owns its own
 * egress policy (`EgressPolicy`) when it dials a provider.
 *
 * One declaration lives in `@aifudogs/gateway-core`; this alias names the
 * full request scope the HTTP layer holds, which the minimal dispatch scope
 * accepts under `strictFunctionTypes`.
 */
export type UpstreamDispatch = CoreUpstreamDispatch<RequestScope>

/** An Anthropic-native passthrough, preserving the body byte for byte. */
export type AnthropicPassthrough = (
  body: string,
  headers: IncomingHttpHeaders,
  /**
   * The request scope (D-C1).
   *
   * The adapter needs it for two reasons the byte-exact relay cannot provide:
   * the one plan `cacheLookup` computed is handed over explicitly, and the L0
   * facts that ride the usage row are written through the scope. The context
   * is additive, so an existing passthrough that ignores it keeps working.
   */
  context?: {
    readonly scope: RequestScope
    /**
     * The request's cache plan, computed once by `cacheLookup`. An
     * adapter applies it; it must never compute a second plan.
     */
    readonly cachePlan?: CachePlanFacts
    /**
     * The route the request is served on.
     *
     * The body the route hands over names the **served** model id, not the
     * address the caller typed, so the adapter cannot re-resolve the address
     * from the body: the route it dials is the one the route phase decided.
     */
    readonly route?: RouteDecision
  },
) => Promise<{ status: number; headers: Record<string, string>; body: AsyncIterable<Uint8Array> }>

/**
 * The server's drain control, handed to the composition root.
 *
 * The CLI's `SIGINT`/`SIGTERM` path and the edge tier's `/drain` call must run
 * the *same* sequence: readiness goes not-ready, in-flight
 * requests finish inside the grace window, then the process stops answering.
 * Exposing the control instead of a second shutdown path keeps the two honest.
 */
export interface GatewayServerControl {
  /**
   * Flip readiness to not-ready and wait for the in-flight requests.
   * @param graceMs - the grace window; the server's configured window when omitted.
   * @returns what the wait observed.
   */
  drain(graceMs?: number): Promise<DrainResult>
  /** The requests the data plane is serving right now. */
  readonly inFlight: number
}

/**
 * The single-flight ticket the HTTP handler joins (D-C5).
 *
 * Structurally the cache package's `FlightTicket<readonly StreamChunk[]>`, so
 * the composition root passes the real one without this package importing it.
 */
export type CacheFlightTicket =
  | {
    readonly role: 'leader'
    complete(value: readonly StreamChunk[] | undefined): void
    fail(error: unknown): void
  }
  | { readonly role: 'follower'; readonly result: Promise<readonly StreamChunk[] | undefined> }

/** The L1 policy the handler needs to bound its collector. */
export interface CacheHandlerPolicy {
  /** Whether L1 is on; absent means off. */
  readonly enabled?: boolean
  /** Whether a streamed response may be stored. */
  readonly streaming?: boolean
  /** The largest response to collect. */
  readonly maxEntryBytes?: number
}

/** A chain head, as a status consumer needs it. */
export interface GatewayAuditHead {
  readonly seq: number
  readonly hash: string
}

/** The anchor log's live shape, counted by the composition root. */
export interface GatewayAuditAnchors {
  /** Anchors currently in the store for this chain. */
  readonly count: number
  /** The newest anchor, or `null` when none is published. */
  readonly latest: (GatewayAuditHead & { readonly at: string }) | null
}

/**
 * The audit chain's live state, as `/admin/api/status` reports it.
 *
 * The first three fields predate the publisher counters and stay required.
 * The publisher fields (`unanchored`, `lastUndurableHead`) are optional so an
 * older data plane or a test fixture still type-checks; `audit status` treats
 * an absent field as "not reported" rather than inventing a zero.
 */
export interface GatewayAuditStatus {
  readonly verified: boolean | null
  readonly checkedAt: string | null
  readonly chainHead: string | null
  /** The checkpoint chain id; `null` when checkpoints are off. */
  readonly chainId?: string | null
  /** The producer identity recorded on each anchor. */
  readonly ledgerId?: string | null
  /** The in-memory head, with its sequence. */
  readonly head?: GatewayAuditHead | null
  /** Records appended since the newest anchor; `null` when checkpoints are off. */
  readonly unanchored?: number | null
  /** The head the durability guard last refused, or `null`. */
  readonly lastUndurableHead?: GatewayAuditHead | null
  /** Why `lastUndurableHead` is `null` (`none`, or checkpoints disabled). */
  readonly lastUndurableHeadReason?: string | null
  /** The anchor log's count and newest entry. */
  readonly anchors?: GatewayAuditAnchors
  /** Deferred audit writer backlog, zero in the `sync` profile. */
  readonly backlogRecords: number
  /** Bytes queued for a durable audit write. */
  readonly backlogBytes: number
  /** Records refused by the deferred writer so far. */
  readonly dropped: number
}

/** The options the server is built with. */
export interface GatewayServerOptions {
  /** The plugin runtime every request runs through. */
  readonly runtime: GatewayRuntime
  /**
   * The model registry `/v1/models` is derived from. The list is the
   * registry filtered by the caller's policy, and the chat route resolves the
   * same descriptor, so the list and the route cannot disagree.
   */
  readonly registry: ModelRegistry
  /**
   * An additional policy predicate over the visible models. The composition
   * root supplies the compiled, principal-aware predicate; the registry owns
   * tenant visibility.
   */
  readonly modelFilter?: (model: { id: string; provider: string }) => boolean
  /** The provider dispatch seam. */
  readonly dispatch: UpstreamDispatch
  /** The Anthropic-native passthrough, when `/v1/messages` is enabled. */
  readonly anthropic?: AnthropicPassthrough
  /**
   * The L1 response cache's handler-side surface (D-C5, D-C6).
   *
   * Absent means L1 is not wired: the handler collects nothing and joins no
   * flight. The store and the write belong to the `cache.response` plugin.
   */
  readonly cache?: {
    readonly l1?: CacheHandlerPolicy
    readonly singleFlight?: { begin(key: string): CacheFlightTicket }
    /** The L1 store's counters, for the status snapshot. */
    readonly stats?: () => {
      readonly hits: number
      readonly misses: number
      readonly stores: number
      readonly evictions: number
      readonly entries: number
      readonly bytes: number
    }
    /**
     * The admin cache surface (D-C2).
     *
     * Injected because the linter and the advisor live in
     * `@aifudogs/gateway-cache`, which this package does not depend on. Absent
     * means the route answers 501 rather than pretending to lint.
     */
    readonly api?: {
      lint(text: string): unknown
      economics(query: { readonly model: string; readonly prefixTokens: number; readonly calls: number }): unknown
    }
  }
  /**
   * Whether both wire shapes report the L0 plan in `X-Gateway-Cache-Plan`.
   *
   * Defaults to `true`: the header carries the namespace-scoped prefix hash
   * (truncated) and three numbers, which is what turns "L0 did nothing" into
   * an answerable question. A deployment that treats response headers as part
   * of its public surface turns it off with `cache.exposePlanHeader: false`.
   *
   * It lives here, not under `cache`, because the two surfaces that emit it —
   * chat and Messages — must agree, and the flag must mean the same thing when
   * L1 is off: the plan is the L0 lookup's, and L0 has no store to be wired to.
   */
  readonly planHeader?: boolean
  /** Readiness options — the warm-up ramp, the state store, the bundle. */
  readonly readiness?: ReadinessOptions
  /** The CIDRs trusted to set `X-Forwarded-For`. */
  readonly trustedProxies?: readonly string[]
  /** The SSE heartbeat interval; defaults to 15 s. */
  readonly heartbeatMs?: number
  /** The request body cap; defaults to 32 MB. */
  readonly maxBodyBytes?: number
  /**
   * The drain grace window in milliseconds; defaults to 30 s. `/drain` waits at most this long for in-flight requests, then
   * reports the ones still running.
   */
  readonly drainGraceMs?: number
  /**
   * The metric surface. When absent the server keeps its legacy
   * counters and emits no span; a caller that wants the design's set supplies
   * one from `GatewayMetrics`.
   */
  readonly metrics?: GatewayMetrics
  /**
   * Receives one `gen_ai.*` span per settled request (D42).
   *
   * The runtime's `spanSink` carries the per-phase spans; this carries the
   * request span those phases contributed to. The composition root wires both
   * to the same JSON exporter.
   */
  readonly spanSink?: (span: GenAiSpan) => void
  /** The policy bundle generation in force, for the span's `gateway.policy_version`. */
  readonly policyVersion?: () => string | undefined
  /**
   * The policy posture the composition root resolved at startup (D66).
   *
   * `unpoliced` is a deliberate state that must be legible, not an absent one:
   * the status panel reports it instead of leaving an empty `signed: false`.
   */
  readonly policyPosture?: 'enforced' | 'unpoliced'
  /**
   * Refresh scraped gauges before `/metrics` renders.
   *
   * Ledger depth and snapshot age are facts of this instant; the exporter asks
   * for them at scrape time rather than on every request.
   */
  readonly onScrape?: () => void
  /**
   * Receives the drain control once the server is built. The CLI's
   * signal handler uses it so `SIGTERM` takes the same path as `/drain`.
   */
  readonly onControl?: (control: GatewayServerControl) => void
  /**
   * The audit chain's state at startup. The status snapshot reports
   * what was actually checked: `verified` stays `null` until a verification
   * ran, because a hard-coded `true` would be a claim nothing supports. The
   * console's own audit screen calls the control plane's verify route instead.
   *
   * The optional fields are the publisher's live counters (`audit status`):
   * a snapshot that predates them simply omits them and the fallback keeps
   * its explicit empty state. The callback may be async so a composition
   * root can read an anchor store without blocking a concurrent request.
   */
  readonly auditStatus?: () => GatewayAuditStatus | Promise<GatewayAuditStatus>
  /**
   * Receives one usage record per settled chat request. The production sink
   * appends it to the ledger; a test turns it into an assertion.
   */
  readonly onUsage?: (record: UsageSinkRecord) => void
  /**
   * Retain the response text for the audit record.
   *
   * Off by default: `metadata_only` records the digest and drops the text. The
   * composition root enables it only when the audit mode is `full_payload`, so
   * the default path never holds a response body in memory.
   */
  readonly captureAuditPayload?: boolean
  /**
   * The listener identity this server is bound to (D19, D29).
   *
   * A data-plane request is admitted as `data`; the control plane runs its own
   * listener with its own plugin set, so a control-plane token can never
   * authenticate a chat request and a virtual key can never reach the admin
   * API.
   */
  readonly listener?: 'data' | 'control'
  /**
   * Receives one structured access-log entry per served request, including
   * the per-phase latency rows.
   */
  readonly accessLog?: (entry: AccessLogEntry) => void
  /**
   * The data-plane admin API key. A dedicated key is used so a
   * data-plane virtual key never implies admin access. When absent, the API is
   * open; it must only be absent on a loopback listener.
   */
  readonly console?: {
    /** The admin key; when absent, the API is open (bound to a local address). */
    readonly key?: string
  }
}

/** A settled usage record plus the price the `complete` phase attached. */
export interface UsageSinkRecord extends RequestUsage, UsagePrice {}

/** One per-phase latency row in the access log. */
export interface AccessLogPhase {
  readonly plugin: string
  readonly phase: string
  readonly durationMs: number
  readonly outcome: string
}

/** One structured access-log entry. */
export interface AccessLogEntry {
  readonly requestId: string
  readonly tenant: string
  readonly route: string
  readonly model: string
  readonly status: number
  readonly durationMs: number
  readonly aborted: boolean
  readonly phases: readonly AccessLogPhase[]
}

/** The default drain grace window: 30 s. */
export const DEFAULT_DRAIN_GRACE_MS = 30_000

export { AUDIT_PAYLOAD_LIMIT, DEFAULT_MAX_BODY_BYTES, ROUTES }

/**
 * Define the gateway's HTTP server as a Cordis plugin.
 * @param options - the server's configuration and seams.
 * @returns the plugin.
 */
export function defineGatewayServer(options: GatewayServerOptions) {
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const drainGraceMs = options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS
  const trustedProxies = options.trustedProxies ?? []
  const readiness = new Readiness(options.readiness)
  const inFlightGate = new InFlightGate()
  const { runtime, registry, dispatch, anthropic, modelFilter } = options
  // A gateway always has a metric surface: a deployment that did not supply
  // one still gets the design's set, rather than a `/metrics` that silently
  // changed shape.
  const metrics = options.metrics ?? new GatewayMetrics()
  const listener = options.listener ?? 'data'
  const consoleKey = options.console?.key
  const instanceStartedAt = Date.now()
  const admissionCounters = new AdmissionCounters()
  const usageCounters = new UsageCounters()

  return {
    name: 'aifudogs-gateway-http',
    inject: ['webServer'],
    apply(ctx: Context): void {
      const server = (ctx as unknown as { webServer: WebServer }).webServer

      const { withAdmission } = createAdmission({
        ctx,
        runtime,
        listener,
        counters: admissionCounters,
        trustedProxies,
        // The `auth` gate's 401s: the identity plugins refuse by not assigning
        // a principal, so nothing throws and the error sink cannot count it.
        credentialRefused: () => metrics.phaseRefused('auth', 'unauthenticated'),
        // Admission owns the auth gate's entry count: it sees both admitted
        // and refused callers, including those that never mint a scope.
        authAttempt: () => metrics.phaseEntered('auth'),
      })

      const chat = createChatRoute({
        runtime,
        registry,
        dispatch,
        metrics,
        heartbeatMs,
        maxBodyBytes,
        ...(options.cache === undefined ? {} : { cache: options.cache }),
        ...(options.planHeader === undefined ? {} : { planHeader: options.planHeader }),
        ...(options.captureAuditPayload === undefined ? {} : { captureAuditPayload: options.captureAuditPayload }),
        ...(options.policyVersion === undefined ? {} : { policyVersion: options.policyVersion }),
        ...(options.spanSink === undefined ? {} : { spanSink: options.spanSink }),
        ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
        ...(options.accessLog === undefined ? {} : { accessLog: options.accessLog }),
        usage: usageCounters,
        withAdmission,
      })
      const models = createModelRoutes({
        runtime,
        registry,
        ...(modelFilter === undefined ? {} : { modelFilter }),
        withAdmission,
      })
      const messages = createMessagesRoute({
        runtime,
        registry,
        ...(anthropic === undefined ? {} : { anthropic }),
        ...(modelFilter === undefined ? {} : { modelFilter }),
        metrics,
        maxBodyBytes,
        ...(options.planHeader === undefined ? {} : { planHeader: options.planHeader }),
        ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
        ...(options.accessLog === undefined ? {} : { accessLog: options.accessLog }),
        usage: usageCounters,
        withAdmission,
      })

      /**
       * Flip readiness and wait for the in-flight requests.
       *
       * `SIGTERM` and `/drain` share this, so the CLI cannot take a shutdown
       * path that skips the wait the HTTP route performs.
       */
      const drain = async (graceMs: number = drainGraceMs): Promise<DrainResult> => {
        readiness.drain()
        return inFlightGate.waitForIdle(graceMs)
      }

      const control: GatewayServerControl = {
        drain,
        get inFlight() {
          return inFlightGate.inFlight
        },
      }
      options.onControl?.(control)

      const health = createHealthRoutes({
        readiness,
        inFlightGate,
        metrics,
        runtime,
        drainGraceMs,
        drain,
        ...(options.onScrape === undefined ? {} : { onScrape: options.onScrape }),
      })
      const admin = createAdminRoutes({
        readiness,
        inFlightGate,
        metrics,
        registry,
        runtime,
        ...(options.cache === undefined ? {} : { cache: options.cache }),
        ...(options.auditStatus === undefined ? {} : { auditStatus: options.auditStatus }),
        ...(options.policyPosture === undefined ? {} : { policyPosture: options.policyPosture }),
        // One source of truth: the composition root supplies the bundle report
        // through `readiness`, and both `/readyz` and `/admin/api/status`
        // project the same object.
        ...(options.readiness?.bundleStatus === undefined ? {} : { bundleStatus: options.readiness.bundleStatus }),
        ...(consoleKey === undefined ? {} : { key: consoleKey }),
        instanceStartedAt,
        admission: admissionCounters,
        usage: usageCounters,
      })

      /**
       * Count a data-plane request, and refuse a new one while draining.
       *
       * The readiness flip stops the balancer routing here; a request that
       * still arrives gets a 503 rather than a stream this process will not
       * finish: no new connections are accepted.
       */
      const trackDataPlane = (
        handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
      ): ((request: IncomingMessage, response: ServerResponse) => Promise<void>) => async (req, res) => {
        if (readiness.isDraining) {
          sendJson(res, 503, {
            error: { code: 'unavailable', message: 'the instance is draining', details: { draining: true } },
          })
          return
        }
        inFlightGate.enter()
        metrics.setInFlight(inFlightGate.inFlight)
        try {
          await handler(req, res)
        } finally {
          inFlightGate.leave()
          metrics.setInFlight(inFlightGate.inFlight)
        }
      }

      /**
       * `POST /v1/embeddings` is intentionally a structured refusal.
       *
       * The registry already has the `embedding` capability, but the shipped
       * opening pipeline is chat-only: its route plugin resolves `chat`. The
       * refusal happens after admission **and** after the `authorize` phase, so
       * the route admits as `embeddings:create`: a key without the operation
       * (or without the model pair) is refused with its structured 403 before
       * the 501, and a key that holds both sees the unchanged refusal.
       */
      const embeddings = withAdmission('embeddings:create', { allow: ['POST'] }, async ({ req, res, id, scope }) => {
        const raw = await readBody(req, maxBodyBytes)
        const body = parseJson(raw)
        const named = typeof body === 'object' && body !== null && !Array.isArray(body)
          ? (body as { model?: unknown }).model
          : undefined
        if (typeof named !== 'string' || named.length === 0) {
          throw new GatewayError('invalid_request', 'the request does not name a model')
        }
        const request: GatewayRequest = {
          requestId: id,
          action: 'embeddings:create',
          model: named,
          messages: [],
          stream: false,
          principal: scope.principal,
          metadata: new Map(),
        }
        await runtime.run(scope, request, ['authorize'])
        sendJson(res, 501, {
          error: {
            code: 'not_implemented',
            message: 'POST /v1/embeddings is not served by this gateway build',
            details: {
              capability: 'embedding',
              reason: 'the opening route currently supports chat requests only',
            },
          },
        })
      })

      const servedChat = trackDataPlane(chat)
      const servedEmbeddings = trackDataPlane(embeddings)
      const servedMessages = trackDataPlane(messages)
      const servedModels = trackDataPlane(models.list)
      const servedModel = trackDataPlane(models.single)

      ctx.effect(() => {
        const registered = [
          server.register({ kind: 'exact', path: ROUTES.chat, handler: (request, response) => { void servedChat(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.embeddings, handler: (request, response) => { void servedEmbeddings(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.messages, handler: (request, response) => { void servedMessages(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.models, handler: (request, response) => { void servedModels(request, response) } }),
          // `dsh-host-webserver` matches `<path>` and `<path>/<anything>`, not
          // a path parameter, so the single-model route is the prefix seat and
          // the exact seat above keeps `/v1/models` itself.
          server.register({ kind: 'prefix', path: ROUTES.models, handler: (request, response) => { void servedModel(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.healthz, handler: health.healthz }),
          server.register({ kind: 'exact', path: ROUTES.readyz, handler: (request, response) => { void health.readyz(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.drain, handler: (request, response) => { void health.drain(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.adminStatus, handler: (request, response) => { void admin.status(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.adminEvents, handler: (request, response) => { void admin.events(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.adminCacheLint, handler: (request, response) => { void admin.cacheLint(request, response) } }),
          server.register({ kind: 'exact', path: ROUTES.adminCacheEconomics, handler: admin.cacheEconomics }),
          server.register({ kind: 'exact', path: ROUTES.metrics, handler: health.metrics }),
        ]
        return () => {
          for (const dispose of registered) dispose()
        }
      }, 'gateway-http.routes')
    },
  }
}
