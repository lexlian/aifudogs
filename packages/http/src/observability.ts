// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's metric surface.
 *
 * One class owns every handle the data plane records into, so the names and
 * labels the design fixes are written down once. The HTTP server calls
 * these methods; it never names a series itself.
 *
 * **What is not here, and why.** The design lists a fallback counter, a KV
 * prefix-affinity ratio, and L1/L2/L3 cache ratios. The shipped gateway has no
 * failover chain, no KV prefix cache, and no L1–L3 store, so those series have
 * no source. They are deliberately absent rather than reported as zero: a zero
 * says "measured, none happened", which would be a lie an operator acts on.
 * The same rule explains `gateway_guardrail_degraded_total`: the tool-call
 * inspector always makes an allow decision, so the *decisions* series is real;
 * a degradation only happens when a deployment supplies a decision policy that
 * throws, and the seam is wired for that.
 */

import type { Phase, PluginErrorReport } from '@aifudogs/gateway-plugin'
import { microsToUsdFloat } from '@aifudogs/gateway-core'
import type { TokenUsage, UsageCompressionFacts } from '@aifudogs/gateway-core'
import { MetricRegistry } from './metrics.ts'

/** The guardrail tally the console panel reads. */
export interface GuardrailTally {
  /** Every decision the guardrail made, including a clean allow. */
  readonly decided: number
  /** Decisions that refused the request or aborted the stream. */
  readonly blocked: number
  /** Decisions that revised a span and continued. */
  readonly revised: number
  /** Decisions a broken detector degraded. */
  readonly degraded: number
  /** Decisions by surface (`egressGuard` / `streamChunk`). */
  readonly bySurface: Readonly<Record<string, number>>
  /** Decisions by rule id. */
  readonly byRule: Readonly<Record<string, number>>
}

/** One phase's windowed counters (D-C10-8). */
export interface PhaseWindow {
  /** Requests that reached the phase. */
  readonly entered: number
  /** Requests the phase refused. */
  readonly refused: number
  /** Contained failures at the phase; deliberate denials are not faults. */
  readonly faults: number
}

/**
 * One point of the Overview's admitted/refused trend line.
 *
 * `admitted` is the `auth` phase's entries for the bucket; `refused` sums every
 * phase's refusals in it — the same two numbers the headline cards show. `at`
 * is the bucket's ISO start, so a quiet bucket is an explicit zero rather than
 * a missing point the sparkline would silently compress away.
 */
export interface TelemetryTrendPoint {
  readonly at: string
  readonly admitted: number
  readonly refused: number
}

/** The five periods the Overview lets an operator select. */
export type TelemetryPeriod = '1m' | '5m' | '1h' | '1d' | '1w'

/** The seconds each {@link TelemetryPeriod} covers. */
const PERIOD_SECONDS: Readonly<Record<TelemetryPeriod, number>> = {
  '1m': 60,
  '5m': 300,
  '1h': 3600,
  '1d': 86400,
  '1w': 604800,
}

/** The period keys, in the order the console renders them. */
const TELEMETRY_PERIODS: readonly TelemetryPeriod[] = ['1m', '5m', '1h', '1d', '1w']

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

/**
 * One completed hour's per-phase windows, keyed by the hour's ISO 8601 start.
 *
 * The data plane hands retired rows to the composition root, which upserts them
 * into `control.sqlite`; the same shape is accepted back through
 * {@link GatewayMetrics.setHourRows} for the trailing-hour part of 1h and for the 1d/1w windows.
 */
export interface TelemetryHourRow {
  readonly hourStart: string
  readonly phases: Readonly<Record<string, PhaseWindow>>
  /**
   * Cache and compression counters for the same hour. Absent on rows written
   * before these KPIs were bucketed; the console then falls back to lifetime
   * counters and names that basis.
   */
  readonly kpis?: {
    readonly cache?: { readonly hits: number; readonly misses: number; readonly l1Hits: number; readonly l1Misses: number }
    readonly compression?: {
      readonly requests: number
      readonly applied: number
      readonly skipped: number
      readonly degraded: number
      readonly tokensBefore: number
      readonly tokensAfter: number
    }
  }
}

/** Mutable per-hour KPI accumulator; ratios are derived once at read time. */
interface MutableKpiCounts {
  cacheHits: number
  cacheMisses: number
  l1Hits: number
  l1Misses: number
  compressionRequests: number
  compressionApplied: number
  compressionSkipped: number
  compressionDegraded: number
  tokensBefore: number
  tokensAfter: number
}

/** One phase's telemetry: lifetime totals plus the rolling window. */
export interface PhaseTelemetry extends PhaseWindow {
  /** The same counters over the last `windowSeconds`. */
  readonly window: PhaseWindow
  /**
   * Lifetime refusals by the producer's reason code, from the `reason` label of
   * `gateway_phase_refusal_total`. Absent when this phase refused nothing, so
   * "no reason" is never drawn as a zero. The verdict window stays aggregate —
   * this breakdown answers *why*, not *how recently*.
   */
  readonly byReason?: Readonly<Record<string, number>>
}

/** The cache snapshot shape shared by the lifetime and windowed views. */
export type CacheTelemetry = CacheStatus & { readonly l1?: CacheStatus }

/** The compression snapshot shape shared by the lifetime and windowed views. */
export interface CompressionTelemetry {
  readonly requests: number
  readonly applied: number
  readonly skipped: number
  readonly degraded: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly savedRatio: number | null
}

/**
 * The data plane's telemetry, reduced to what the console's Overview draws.
 *
 * Counters are cumulative since the process started (`startedAt`), so the
 * console can say *what the number covers*, not just when it was read. A
 * number that is absent from here was not measured — the panel names it rather
 * than printing a zero.
 */
export interface DataPlaneTelemetry {
  /** When the snapshot was computed. */
  readonly reportedAt: string
  /** When the counters began, ISO 8601. */
  readonly startedAt: string
  /** The rolling window the per-phase rates and verdicts use, in seconds. */
  readonly windowSeconds: number
  /**
   * Per-phase windows for the Overview's five selectable periods.
   *
   * A phase absent from a period's record was not observed in that window — it
   * is never a fabricated zero. A snapshot from a data plane that predates
   * this field omits it entirely; the consumer falls back to `phases[*].window`.
   */
  readonly windows: Readonly<Record<TelemetryPeriod, Readonly<Record<string, PhaseWindow>>>>
  /**
   * The same five periods for the two value KPIs. Absent on a data plane that
   * predates per-hour KPI bucketing; the console keeps its lifetime numbers
   * with an honest basis label rather than inventing a window.
   */
  readonly windowsCache?: Readonly<Record<TelemetryPeriod, CacheTelemetry>>
  readonly windowsCompression?: Readonly<Record<TelemetryPeriod, CompressionTelemetry>>
  /**
   * Ordered admitted/refused points per period, for the two headline cards'
   * trend lines. Absent on a data plane that predates bucketing; the console
   * then hides the line rather than inventing one.
   */
  readonly trend?: Readonly<Record<TelemetryPeriod, readonly TelemetryTrendPoint[]>>
  /** How many minute buckets and hour buckets the producer retains. */
  readonly retention: { readonly minuteBuckets: number; readonly hourBuckets: number }
  /**
   * Entries, refusals and faults at each gate, lifetime and windowed.
   *
   * A phase is present only when something was observed: no series means the
   * gate did not run, which is not the same as a measured zero (D-C10-8).
   */
  readonly phases: Readonly<Record<string, PhaseTelemetry>>
  /** Upstream failures by provider. */
  readonly providers: Readonly<Record<string, number>>
  /** The process-wide request latency; no per-provider split exists. */
  readonly latency: { readonly p50Ms: number | null; readonly samples: number }
  /** Contained plugin failures, all policies. */
  readonly plugins: { readonly failures: number }
  /** The reporting process, and what it is serving now. */
  readonly fleet: { readonly instances: number; readonly inFlight: number }
  /** L0 is the provider prompt cache; L1–L3 do not exist. The ratio comes from {@link cacheStatus}. */
  readonly cache: CacheTelemetry
  /**
   * What the `compress` phase saved, reduced from the two compression counters.
   *
   * `savedRatio` is `null` when nothing was observed or no tokens were measured
   * before the pass — a zero there would claim a measured saving that did not
   * happen. Requests with no compression facts never reach these counters,
   * so a data plane with no compressor reports zeros and a null ratio.
   */
  readonly compression: CompressionTelemetry
}

/** What one guardrail decision reported. */
export interface GuardrailDecision {
  /** The rule that decided, e.g. `tool-call-assembly`. */
  readonly rule: string
  /** What it decided; `degraded` means the decision policy threw. */
  readonly action: 'allow' | 'revise' | 'block' | 'degraded'
  /** The surface the decision ran in, e.g. `streamChunk`. */
  readonly surface: string
  /** How long the decision took. */
  readonly durationMs: number
  /** Whether the decision policy failed rather than decided. */
  readonly degraded?: boolean
}

/** The usage facts a settled request contributes. */
export interface UsageMetricFacts {
  /** The provider's usage block; absent when it never arrived. */
  readonly usage?: TokenUsage
  /** The tenant. */
  readonly tenant: string
  /**
   * The org unit the request was attributed to (D81).
   *
   * One node per request: under the open tree a "team" may not exist at all,
   * so the dimension is the node the credential named.
   */
  readonly orgUnit?: string
  /** The requested model. */
  readonly model: string
  /** The resolved provider. */
  readonly provider?: string
  /** The priced cost in micro-USD, when the request was priced. */
  readonly costMicros?: number
  /** What the provider cache saved, in micro-USD. */
  readonly cacheSavingsMicros?: number
  /** The cache layer that answered; `none` when the provider reported no cache read. */
  readonly cacheLayer?: string
  /** What the `compress` phase did, when a compressor ran on this request. */
  readonly compression?: UsageCompressionFacts
}

/** Options for the gateway's metrics. */
export interface GatewayMetricsOptions {
  /** The rolling window the gate rates and verdicts use, in seconds. Defaults to 300. */
  readonly windowSeconds?: number
  /** How many one-minute buckets stay in memory. Defaults to 60 (one hour). */
  readonly minuteBuckets?: number
  /** How many hour buckets stay in memory. Defaults to 168 (one week). */
  readonly hourBuckets?: number
  /** Hour rows loaded from the control plane, folded into the 1d/1w windows. */
  readonly hourRows?: readonly TelemetryHourRow[]
  /** The clock, injected so the window is testable. */
  readonly now?: () => number
}

/** A mutable per-phase window bucket. */
interface MutablePhaseCounts {
  entered: number
  refused: number
  faults: number
}

/**
 * The guardrail tally, incremented beside the registry counters.
 *
 * One decision updates both the series `/metrics` renders and this state, so
 * the console panel reads a typed value rather than re-parsing label strings
 * The label names live in {@link GatewayMetrics.decided} only.
 */
interface GuardrailTallyState {
  decided: number
  blocked: number
  revised: number
  degraded: number
  readonly bySurface: Record<string, number>
  readonly byRule: Record<string, number>
  /** Whether any decision has been observed; a measured zero is not "none". */
  seen: boolean
}

/** Add one counter sample to a phase's lifetime totals. */
function addPhaseCount(
  target: Record<string, MutablePhaseCounts>,
  phase: string,
  kind: keyof MutablePhaseCounts,
  value: number,
): void {
  const entry = target[phase] ?? { entered: 0, refused: 0, faults: 0 }
  entry[kind] += value
  target[phase] = entry
}

/** Fold a bucket's per-phase counts into an accumulator. */
function addCounts(
  target: Record<string, MutablePhaseCounts>,
  source: Iterable<readonly [string, MutablePhaseCounts | PhaseWindow]>,
): void {
  for (const [phase, counts] of source) {
    const entry = target[phase] ?? { entered: 0, refused: 0, faults: 0 }
    entry.entered += counts.entered
    entry.refused += counts.refused
    entry.faults += counts.faults
    target[phase] = entry
  }
}

/** Build a persistable row from one in-memory hour bucket. */
function hourRowOf(
  hourIndex: number,
  phases: Readonly<Record<string, MutablePhaseCounts>>,
  kpis?: MutableKpiCounts,
): TelemetryHourRow {
  const rows: Record<string, PhaseWindow> = {}
  for (const [phase, counts] of Object.entries(phases)) rows[phase] = { ...counts }
  return {
    hourStart: new Date(hourIndex * HOUR_MS).toISOString(),
    phases: rows,
    ...(kpis === undefined || !kpisObserved(kpis) ? {} : { kpis: kpiRowOf(kpis) }),
  }
}

function kpisObserved(kpis: MutableKpiCounts): boolean {
  return kpis.cacheHits + kpis.cacheMisses + kpis.l1Hits + kpis.l1Misses
    + kpis.compressionRequests + kpis.compressionApplied + kpis.compressionSkipped
    + kpis.compressionDegraded + kpis.tokensBefore + kpis.tokensAfter > 0
}

function emptyKpis(): MutableKpiCounts {
  return {
    cacheHits: 0, cacheMisses: 0, l1Hits: 0, l1Misses: 0,
    compressionRequests: 0, compressionApplied: 0, compressionSkipped: 0,
    compressionDegraded: 0, tokensBefore: 0, tokensAfter: 0,
  }
}

function addKpis(target: MutableKpiCounts, source: MutableKpiCounts): void {
  for (const key of Object.keys(emptyKpis()) as (keyof MutableKpiCounts)[]) target[key] += source[key]
}

function kpiRowOf(kpis: MutableKpiCounts): NonNullable<TelemetryHourRow['kpis']> {
  return {
    cache: {
      hits: kpis.cacheHits, misses: kpis.cacheMisses,
      l1Hits: kpis.l1Hits, l1Misses: kpis.l1Misses,
    },
    compression: {
      requests: kpis.compressionRequests, applied: kpis.compressionApplied,
      skipped: kpis.compressionSkipped, degraded: kpis.compressionDegraded,
      tokensBefore: kpis.tokensBefore, tokensAfter: kpis.tokensAfter,
    },
  }
}

function kpisFromRow(row: TelemetryHourRow | undefined): MutableKpiCounts | undefined {
  const cache = row?.kpis?.cache
  const compression = row?.kpis?.compression
  if (cache === undefined && compression === undefined) return undefined
  const kpis = emptyKpis()
  if (cache !== undefined) {
    kpis.cacheHits = cache.hits
    kpis.cacheMisses = cache.misses
    kpis.l1Hits = cache.l1Hits
    kpis.l1Misses = cache.l1Misses
  }
  if (compression !== undefined) {
    kpis.compressionRequests = compression.requests
    kpis.compressionApplied = compression.applied
    kpis.compressionSkipped = compression.skipped
    kpis.compressionDegraded = compression.degraded
    kpis.tokensBefore = compression.tokensBefore
    kpis.tokensAfter = compression.tokensAfter
  }
  return kpis
}

/**
 * A counter-derived hit ratio, or `null` when nothing was observed.
 *
 * One expression feeds both transports: `/metrics` leaves the gauge absent
 * when the ratio is null, and the typed telemetry reports null rather than a
 * measured zero. Every cache-status producer and renderer reads the
 * result of this one function; none derives a second ratio.
 */
export function ratioOrNull(hits: number, misses: number): number | null {
  const total = hits + misses
  return total === 0 ? null : hits / total
}

/**
 * The one cache-status shape every data-plane surface publishes.
 *
 * `hitRatio` is derived by {@link ratioOrNull} and is never re-derived by a
 * renderer. A publisher that did not observe the layer leaves both counts
 * `null`; one that observed it and saw no hit reports real zeros with a null
 * ratio. Either way "no observation" is null, never a measured 0%.
 */
export interface CacheStatus {
  readonly hits: number | null
  readonly misses: number | null
  readonly hitRatio: number | null
  /**
   * Whether this layer was observed at all.
   *
   * `not-observed` is distinct from a measured zero: a cache counter that was
   * never touched must not be drawn as 0 %, and a consumer that needs the block
   * can render it without guessing what absent means. A windowed block that was
   * not observed carries `null` counts; a lifetime counter that has not moved
   * may still carry zeros with `status: 'not-observed'`.
   */
  readonly status: 'observed' | 'not-observed'
}

/**
 * Build the one cache-status shape from one layer's two counters.
 *
 * The single ratio derivation for `/admin/api/status`, the typed telemetry and
 * the gauge renderer. A publisher with no observation passes `null` counts
 * rather than inventing zeros.
 */
export function cacheStatus(
  hits: number | null,
  misses: number | null,
  observed: boolean = hits !== null && misses !== null && hits + misses > 0,
): CacheStatus {
  return {
    hits,
    misses,
    hitRatio: observed && hits !== null && misses !== null ? ratioOrNull(hits, misses) : null,
    status: observed ? 'observed' : 'not-observed',
  }
}

/** The gateway's metrics. */
export class GatewayMetrics {
  /** The registry `/metrics` renders. */
  readonly registry: MetricRegistry

  private readonly phaseEnters: ReturnType<MetricRegistry['counter']>
  private readonly windowMs: number
  private readonly now: () => number
  private readonly minuteRetention: number
  private readonly hourRetention: number
  /** One-minute buckets, keyed by minute index: the source of 1m/5m/1h. */
  private readonly minuteBuckets = new Map<number, Map<string, MutablePhaseCounts>>()
  /** Folded hours still held in memory, keyed by hour index: part of 1d/1w. */
  private readonly hourBuckets = new Map<number, Record<string, MutablePhaseCounts>>()
  /** Hour rows loaded from the control plane, keyed by hour index. */
  private readonly externalHourRows = new Map<number, TelemetryHourRow>()
  /** Per-minute cache/compression counters, folded alongside phase buckets. */
  private readonly minuteKpis = new Map<number, MutableKpiCounts>()
  /** Folded hours' KPI counters, keyed by hour index. */
  private readonly hourKpis = new Map<number, MutableKpiCounts>()
  /** Completed hours waiting to be taken by the composition root and persisted. */
  private readonly retiredHourRows = new Map<number, TelemetryHourRow>()
  /** Last clock minute/hour rolled over; keeps the per-request path O(1). */
  private lastFoldedMinute = -Infinity
  private lastPrunedHour = -Infinity

  private readonly conversations: ReturnType<MetricRegistry['counter']>
  private readonly tokens: ReturnType<MetricRegistry['counter']>
  private readonly compression: ReturnType<MetricRegistry['counter']>
  private readonly compressionTokens: ReturnType<MetricRegistry['counter']>
  private readonly cost: ReturnType<MetricRegistry['counter']>
  private readonly cacheHits: ReturnType<MetricRegistry['counter']>
  private readonly cacheMisses: ReturnType<MetricRegistry['counter']>
  private readonly l1Lookups: ReturnType<MetricRegistry['counter']>
  private readonly cacheSavings: ReturnType<MetricRegistry['counter']>
  private readonly guardrail: ReturnType<MetricRegistry['counter']>
  private readonly guardrailDegraded: ReturnType<MetricRegistry['counter']>
  private readonly retries: ReturnType<MetricRegistry['counter']>
  private readonly budgetRejections: ReturnType<MetricRegistry['counter']>
  private readonly providerErrors: ReturnType<MetricRegistry['counter']>
  private readonly pluginErrors: ReturnType<MetricRegistry['counter']>
  private readonly phaseRefusals: ReturnType<MetricRegistry['counter']>
  private readonly ledgerRecords: ReturnType<MetricRegistry['counter']>
  private readonly ledgerFailures: ReturnType<MetricRegistry['counter']>
  private readonly budgetSnapshotFailures: ReturnType<MetricRegistry['counter']>
  private readonly policyVerificationFailures: ReturnType<MetricRegistry['counter']>
  private readonly degradedAllowed: ReturnType<MetricRegistry['counter']>
  /** Deferred-writer visibility: gauges plus drop counters (Envoy/Kong prior art). */
  private readonly auditDropped: ReturnType<MetricRegistry['counter']>
  private readonly cacheDropped: ReturnType<MetricRegistry['counter']>
  private readonly cacheHitRatio: ReturnType<MetricRegistry['gauge']>
  private readonly inFlight: ReturnType<MetricRegistry['gauge']>
  private readonly ledgerPending: ReturnType<MetricRegistry['gauge']>
  private readonly auditPendingRecords: ReturnType<MetricRegistry['gauge']>
  private readonly auditPendingBytes: ReturnType<MetricRegistry['gauge']>
  private readonly cachePendingRecords: ReturnType<MetricRegistry['gauge']>
  private readonly budgetSnapshotAge: ReturnType<MetricRegistry['gauge']>
  /** Structured logging's bounded-queue visibility. */
  private readonly logDroppedCounter: ReturnType<MetricRegistry['counter']>
  private readonly logQueueBytesGauge: ReturnType<MetricRegistry['gauge']>
  private readonly logSinkErrorsCounter: ReturnType<MetricRegistry['counter']>
  private readonly logFlushHistogram: ReturnType<MetricRegistry['histogram']>
  private readonly requestDuration: ReturnType<MetricRegistry['histogram']>
  private readonly ttft: ReturnType<MetricRegistry['histogram']>
  private readonly itl: ReturnType<MetricRegistry['histogram']>
  private readonly chunkOverhead: ReturnType<MetricRegistry['histogram']>
  private readonly phaseLatency: ReturnType<MetricRegistry['histogram']>
  /** Gateway self time — phase handlers except the upstream wait, per request. */
  private readonly gatewayLatency: ReturnType<MetricRegistry['histogram']>
  /** Upstream wait — from dispatch to the last upstream chunk, per request. */
  private readonly upstreamLatency: ReturnType<MetricRegistry['histogram']>
  /** Running self-time totals keyed by request id; bounded by in-flight requests. */
  private readonly phaseSelfTime = new Map<string, number>()
  /** The tally {@link guardrailSnapshot} reads, written only by {@link decided}. */
  private readonly tally: GuardrailTallyState = {
    decided: 0,
    blocked: 0,
    revised: 0,
    degraded: 0,
    bySurface: {},
    byRule: {},
    seen: false,
  }

  constructor(registry: MetricRegistry = new MetricRegistry(), options: GatewayMetricsOptions = {}) {
    this.registry = registry
    const windowSeconds = options.windowSeconds ?? 300
    if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) {
      throw new Error(`aifudogs: windowSeconds must be a positive integer, got ${String(windowSeconds)}`)
    }
    this.windowMs = windowSeconds * 1000
    const minuteRetention = options.minuteBuckets ?? 60
    if (!Number.isInteger(minuteRetention) || minuteRetention <= 0) {
      throw new Error(`aifudogs: minuteBuckets must be a positive integer, got ${String(minuteRetention)}`)
    }
    const hourRetention = options.hourBuckets ?? 168
    if (!Number.isInteger(hourRetention) || hourRetention <= 0) {
      throw new Error(`aifudogs: hourBuckets must be a positive integer, got ${String(hourRetention)}`)
    }
    this.minuteRetention = minuteRetention
    this.hourRetention = hourRetention
    this.now = options.now ?? Date.now
    if (options.hourRows !== undefined) this.setHourRows(options.hourRows)
    this.conversations = registry.counter('gateway_conversations_total', 'Chat requests that settled, by route and outcome.')
    this.tokens = registry.counter('gateway_tokens_total', 'Tokens by class, from the provider usage block.')
    this.compression = registry.counter('gateway_compression_total', 'Settled requests with compression facts, by outcome.')
    this.compressionTokens = registry.counter('gateway_compression_tokens_total', 'Live-zone token estimates from compression facts, by side.')
    this.cost = registry.counter('gateway_cost_usd', 'Priced spend in USD, by tenant, team and model.')
    this.cacheHits = registry.counter('gateway_cache_hits_total', 'Requests the provider reported a prompt-cache read for, by layer.')
    this.cacheMisses = registry.counter('gateway_cache_misses_total', 'Requests with no provider prompt-cache read, by layer.')
    this.l1Lookups = registry.counter('gateway_cache_l1_lookup_total', 'Gateway response-cache lookups, by result.')
    this.cacheSavings = registry.counter('gateway_cache_savings_usd_total', 'What the provider cache saved against billing the same tokens as input.')
    this.guardrail = registry.counter('gateway_guardrail_total', 'Guardrail decisions, by rule, action and surface.')
    this.guardrailDegraded = registry.counter('gateway_guardrail_degraded_total', 'Guardrail decisions that degraded, by surface.')
    this.retries = registry.counter('gateway_retry_total', 'Upstream retries, by failure class and outcome.')
    this.budgetRejections = registry.counter('gateway_budget_rejections_total', 'Budget-enforced rejections, by scope.')
    this.providerErrors = registry.counter('gateway_provider_error_total', 'Upstream errors, by provider and code.')
    this.pluginErrors = registry.counter('gateway_plugin_error_total', 'Contained plugin failures, by plugin, phase and policy.')
    this.phaseRefusals = registry.counter('gateway_phase_refusal_total', 'Requests a phase refused, by phase and reason.')
    this.phaseEnters = registry.counter('gateway_phase_entered_total', 'Requests that reached a gate, by phase.')
    this.ledgerRecords = registry.counter('gateway_ledger_records_total', 'Usage rows accepted by the ledger.')
    this.ledgerFailures = registry.counter('gateway_ledger_write_failures_total', 'Usage rows the ledger dropped after a write failure.')
    this.budgetSnapshotFailures = registry.counter('gateway_budget_snapshot_failures_total', 'Budget-snapshot loads that failed; the last good one stays.')
    this.policyVerificationFailures = registry.counter('gateway_policy_verification_failures_total', 'Policy or key bundles that failed verification.')
    this.degradedAllowed = registry.counter('gateway_plugin_degraded_allowed_total', 'Plugin failures a policy allowed through, by plugin.')
    this.auditDropped = registry.counter('gateway_audit_dropped_records_total', 'Audit records refused by the deferred writer; the loss is also reported to the error sink.')
    this.cacheDropped = registry.counter('gateway_cache_dropped_records_total', 'Response-cache writes evicted or refused by the deferred writer.')
    this.logDroppedCounter = registry.counter('gateway_log_dropped_total', 'Log records dropped by a per-sink queue, by sink and reason.')
    this.logQueueBytesGauge = registry.gauge('gateway_log_queue_bytes', 'Bytes of log records waiting in a per-sink queue.')
    this.logSinkErrorsCounter = registry.counter('gateway_log_sink_errors_total', 'Log sink drain or write failures, by sink.')
    this.logFlushHistogram = registry.histogram('gateway_log_flush_ms', 'Time spent draining a log sink, in milliseconds.')
    this.cacheHitRatio = registry.gauge('gateway_cache_hit_ratio', 'Provider prompt-cache hit rate, by layer.')
    this.inFlight = registry.gauge('gateway_requests_in_flight', 'Data-plane requests the process is serving now.')
    this.ledgerPending = registry.gauge('gateway_ledger_pending_records', 'Usage rows waiting in the ledger writer.')
    this.auditPendingRecords = registry.gauge('gateway_audit_pending_records', 'Audit records waiting for a durable write.')
    this.auditPendingBytes = registry.gauge('gateway_audit_pending_bytes', 'Bytes of audit records waiting for a durable write.')
    this.cachePendingRecords = registry.gauge('gateway_cache_pending_records', 'Response-cache writes waiting for the store.')
    this.budgetSnapshotAge = registry.gauge('gateway_budget_snapshot_age_seconds', 'Age of the budget snapshot the gateway is enforcing.')
    this.requestDuration = registry.histogram('gateway_request_duration_ms', 'End-to-end request latency in milliseconds.')
    this.ttft = registry.histogram('gateway_ttft_ms', 'Time to the first content chunk, in milliseconds.')
    this.itl = registry.histogram('gateway_itl_ms', 'Inter-token latency, the gap between content deltas.')
    this.chunkOverhead = registry.histogram('gateway_chunk_overhead_ms', 'Per-chunk inspection cost, in milliseconds.')
    // Keyed by phase only: the outcome belongs to the refusal/error counters
    // and the spans, and dropping it halves the phase-histogram series count.
    this.phaseLatency = registry.histogram('gateway_phase_latency_ms', 'Per-phase handler latency, by phase.')
    this.gatewayLatency = registry.histogram(
      'gateway_latency_ms',
      'Gateway self time: the sum of phase handlers except the upstream wait, in milliseconds.',
    )
    this.upstreamLatency = registry.histogram(
      'upstream_latency_ms',
      'Upstream wait: from dispatch to the last upstream chunk, in milliseconds.',
    )
  }

  /** One settled conversation. */
  conversation(route: string, outcome: string): void {
    this.conversations.inc({ route, outcome })
  }

  /** The token, cost and cache facts of one settled request. */
  usage(facts: UsageMetricFacts): void {
    const usage = facts.usage
    if (usage !== undefined) {
      if (usage.inputTokens > 0) this.tokens.inc({ class: 'input' }, usage.inputTokens)
      if (usage.outputTokens > 0) this.tokens.inc({ class: 'output' }, usage.outputTokens)
      if (usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) {
        this.tokens.inc({ class: 'cache_read' }, usage.cacheReadTokens)
      }
      if (usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens > 0) {
        this.tokens.inc({ class: 'cache_write' }, usage.cacheWriteTokens)
      }
      if (usage.reasoningTokens !== undefined && usage.reasoningTokens > 0) {
        this.tokens.inc({ class: 'reasoning' }, usage.reasoningTokens)
      }
    }
    if (facts.costMicros !== undefined) {
      this.cost.inc({
        tenant: facts.tenant,
        org_unit: facts.orgUnit ?? '',
        model: facts.model,
      }, microsToUsdFloat(facts.costMicros))
    }
    if (facts.cacheSavingsMicros !== undefined && facts.cacheSavingsMicros > 0) {
      this.cacheSavings.inc({}, microsToUsdFloat(facts.cacheSavingsMicros))
    }
    // These two counters are the L0 provider prompt-cache family: a provider
    // that reports a cache read is a hit, one that does not is a miss. An L1
    // gateway hit carries no provider cache-read tokens, so counting it here
    // would emit an L1 miss and corrupt the L0 ratio. observedL1Lookup() is
    // the only producer of L1 observations.
    const layer = facts.cacheLayer ?? 'L0'
    if (layer !== 'L1') {
      if (facts.usage?.cacheReadTokens !== undefined && facts.usage.cacheReadTokens > 0) {
        this.cacheHits.inc({ layer })
        this.bumpKpi(kpi => { kpi.cacheHits += 1 })
      } else {
        this.cacheMisses.inc({ layer })
        this.bumpKpi(kpi => { kpi.cacheMisses += 1 })
      }
    }
    // A request with no compression facts has no producer on this path, so it
    // increments nothing: a fabricated zero would claim the gate ran.
    // Degradation wins over application — a pass that fell back to the original
    // payload is not a saving, whatever its token estimates say.
    const compression = facts.compression
    if (compression !== undefined) {
      const outcome = compression.degraded === true
        ? 'degraded'
        : compression.applied === true ? 'applied' : 'skipped'
      this.compression.inc({ outcome })
      if (compression.tokensBefore > 0) this.compressionTokens.inc({ side: 'before' }, compression.tokensBefore)
      if (compression.tokensAfter > 0) this.compressionTokens.inc({ side: 'after' }, compression.tokensAfter)
      this.bumpKpi(kpi => {
        kpi.compressionRequests += 1
        kpi.compressionApplied += outcome === 'applied' ? 1 : 0
        kpi.compressionSkipped += outcome === 'skipped' ? 1 : 0
        kpi.compressionDegraded += outcome === 'degraded' ? 1 : 0
        kpi.tokensBefore += compression.tokensBefore
        kpi.tokensAfter += compression.tokensAfter
      })
    }
  }

  /**
   * One L1 response-cache lookup.
   *
   * Kept separate from the provider-cache counters: a gateway hit carries no
   * provider cache-read tokens, so counting it in `gateway_cache_hits_total`
   * would both lose the hit and corrupt the L0 ratio the console reports. The
   * HTTP route bumps this once, where it reads the `route` phase's decision.
   * @param result - `hit` or `miss`; a bypass made no lookup and is not counted.
   */
  observedL1Lookup(result: 'hit' | 'miss'): void {
    this.l1Lookups.inc({ result })
    this.bumpKpi(kpi => {
      if (result === 'hit') kpi.l1Hits += 1
      else kpi.l1Misses += 1
    })
  }

  /**
   * One guardrail decision.
   *
   * Records the same decision twice on purpose: into the registry, which is
   * what `/metrics` renders, and into the typed tally the console panel reads.
   * Both are written here so no other file has to know the label names.
   */
  decided(decision: GuardrailDecision): void {
    this.guardrail.inc({ rule: decision.rule, action: decision.action, surface: decision.surface })

    this.tally.seen = true
    this.tally.decided += 1
    if (decision.action === 'block') this.tally.blocked += 1
    if (decision.action === 'revise') this.tally.revised += 1
    this.tally.bySurface[decision.surface] = (this.tally.bySurface[decision.surface] ?? 0) + 1
    this.tally.byRule[decision.rule] = (this.tally.byRule[decision.rule] ?? 0) + 1
    if (decision.degraded === true || decision.action === 'degraded') {
      this.guardrailDegraded.inc({ surface: decision.surface })
      this.tally.degraded += 1
    }
  }

  /**
   * The guardrail tally the console panel reads.
   *
   * The both-sides count is a copy taken at read time, so a caller cannot
   * mutate the state through the returned record.
   * @returns the tally, or `undefined` when no decision has been observed.
   */
  guardrailSnapshot(): GuardrailTally | undefined {
    if (!this.tally.seen) return undefined
    return {
      decided: this.tally.decided,
      blocked: this.tally.blocked,
      revised: this.tally.revised,
      degraded: this.tally.degraded,
      bySurface: { ...this.tally.bySurface },
      byRule: { ...this.tally.byRule },
    }
  }

  /**
   * One upstream retry decision (D67).
   *
   * A retry is a control action, so it is counted: a deployment that is
   * silently retrying against a rate limit looks healthy on every other panel.
   * @param event - the failure class and what the executor did.
   */
  retried(event: { readonly failureClass: string; readonly outcome: string }): void {
    this.retries.inc({ failure_class: event.failureClass, outcome: event.outcome })
  }

  /** One budget rejection. */
  budgetRejected(scope: string): void {
    this.budgetRejections.inc({ scope })
  }

  /** One upstream failure. */
  providerFailed(provider: string, code: string): void {
    this.providerErrors.inc({ provider: provider.length === 0 ? 'unknown' : provider, code })
  }

  /**
   * One request that reached a gate.
   *
   * The denominator for the console's pass rate (D-C10-8). The composition
   * root wires it to the runtime's `onPhase` observer; the runtime itself stays
   * metric-free.
   * @param phase - the gate the request reached.
   */
  phaseEntered(phase: Phase): void {
    this.phaseEnters.inc({ phase })
    this.bump(phase, 'entered')
  }

  /**
   * One request a gate refused.
   *
   * The counter is keyed by the phase that refused and the stable reason code,
   * so the console's gate line and `/metrics` cannot disagree. Admission calls
   * this for a missing or invalid credential — a refusal that never throws, and
   * therefore never reaches {@link pluginFailed}.
   * @param phase - the gate that refused.
   * @param reason - the stable reason code.
   */
  phaseRefused(phase: Phase, reason: string): void {
    this.phaseRefusals.inc({ phase, reason: reason.length === 0 ? 'unknown' : reason })
    this.bump(phase, 'refused')
  }

  /**
   * One contained plugin failure.
   *
   * A `fail-closed` report is also a phase refusal: the phase refused the
   * request, which is the per-gate counter the console's gate line needs. A
   * **deliberate** error (a 403 from `authorize`, a 402 from `budget`) is a
   * decision, not a contained failure: it counts at its gate and leaves
   * `gateway_plugin_error_total` alone — and it is not a fault for the gate's
   * verdict (D-C10-8).
   */
  pluginFailed(report: PluginErrorReport): void {
    const code = typeof report.error === 'object' && report.error !== null && 'code' in report.error
      ? String((report.error as { code: unknown }).code)
      : 'plugin_failure'
    if (report.deliberate !== true) {
      this.pluginErrors.inc({ plugin: report.plugin, phase: report.phase, policy: report.policy })
      this.bump(report.phase, 'faults')
    }
    if (report.policy !== 'fail-closed') return
    this.phaseRefused(report.phase, code)
    if (code === 'budget_exceeded') {
      const details = (report.error as { details?: Record<string, unknown> }).details
      const scope = typeof details?.scope === 'string' ? details.scope : 'unknown'
      this.budgetRejected(scope)
    }
  }

  /**
   * Replace the hour rows supplied by the control plane for 1d/1w.
   *
   * Keyed by hour start, so a row upserted after a later read cannot be counted
   * twice: an hour held in memory always wins over its persisted copy. Invalid
   * starts are skipped — a row that cannot be placed in an hour is not a zero.
   */
  setHourRows(rows: readonly TelemetryHourRow[]): void {
    this.externalHourRows.clear()
    for (const row of rows) {
      const at = Date.parse(row.hourStart)
      if (!Number.isFinite(at)) continue
      this.externalHourRows.set(Math.floor(at / HOUR_MS), row)
    }
  }

  /**
   * Take the completed hour rows accumulated since the last call.
   *
   * The composition root posts these to the control plane; draining them here
   * stops one hour being published twice. A still-open hour that keeps folding
   * minutes produces an updated row next time — an upsert, not a new hour.
   */
  retiredHours(): TelemetryHourRow[] {
    const rows = [...this.retiredHourRows.values()].sort((a, b) => a.hourStart.localeCompare(b.hourStart))
    this.retiredHourRows.clear()
    return rows
  }

  /**
   * The still-open hour's counters, rebuilt from the minute ring on every call.
   * The bridge upserts this alongside retired hours so a restart mid-hour does
   * not lose the part of the trailing hour that was never retired.
   */
  openHourRow(): TelemetryHourRow | undefined {
    const now = this.now()
    const hourIndex = Math.floor(now / HOUR_MS)
    const firstMinute = hourIndex * 60
    const lastMinute = Math.floor(now / MINUTE_MS)
    const phases: Record<string, MutablePhaseCounts> = {}
    for (const [index, bucket] of this.minuteBuckets) {
      if (index < firstMinute || index > lastMinute) continue
      addCounts(phases, bucket)
    }
    const kpis = emptyKpis()
    for (const [index, bucket] of this.minuteKpis) {
      if (index < firstMinute || index > lastMinute) continue
      addKpis(kpis, bucket)
    }
    if (Object.keys(phases).length === 0 && !kpisObserved(kpis)) return undefined
    return hourRowOf(hourIndex, phases, kpis)
  }

  /** Add one observation to the current minute bucket. */
  private bump(phase: string, kind: keyof MutablePhaseCounts): void {
    const now = this.now()
    this.rollover(now)
    const index = Math.floor(now / MINUTE_MS)
    let bucket = this.minuteBuckets.get(index)
    if (bucket === undefined) {
      bucket = new Map()
      this.minuteBuckets.set(index, bucket)
    }
    const counts = bucket.get(phase) ?? { entered: 0, refused: 0, faults: 0 }
    counts[kind] += 1
    bucket.set(phase, counts)
  }

  /** Add cache/compression observations to the current minute's KPI bucket. */
  private bumpKpi(apply: (kpis: MutableKpiCounts) => void): void {
    const index = Math.floor(this.now() / MINUTE_MS)
    let bucket = this.minuteKpis.get(index)
    if (bucket === undefined) {
      bucket = emptyKpis()
      this.minuteKpis.set(index, bucket)
    }
    apply(bucket)
  }

  /** Merge a rebuilt hour row with one already waiting to be published. */
  private publishHourRow(hourIndex: number, phases: Readonly<Record<string, MutablePhaseCounts>>, kpis?: MutableKpiCounts): void {
    const row = hourRowOf(hourIndex, phases, kpis)
    const previous = this.retiredHourRows.get(hourIndex)
    if (previous === undefined) {
      this.retiredHourRows.set(hourIndex, row)
      return
    }
    const merged: Record<string, PhaseWindow> = { ...previous.phases, ...row.phases }
    for (const [phase, counts] of Object.entries(row.phases)) {
      const older = previous.phases[phase]
      if (older === undefined) continue
      merged[phase] = {
        entered: Math.max(older.entered, counts.entered),
        refused: Math.max(older.refused, counts.refused),
        faults: Math.max(older.faults, counts.faults),
      }
    }
    this.retiredHourRows.set(hourIndex, {
      ...row,
      phases: merged,
      ...(row.kpis === undefined ? {} : { kpis: row.kpis }),
    })
  }

  /** Fold aged minutes and completed hours into their hour buckets, and bound both in-memory sets. */
  private rollover(now: number): void {
    const currentMinute = Math.floor(now / MINUTE_MS)
    const currentHour = Math.floor(now / HOUR_MS)
    if (currentMinute > this.lastFoldedMinute) {
      const oldestMinute = currentMinute - this.minuteRetention + 1
      for (const [index, phases] of this.minuteBuckets) {
        const hourIndex = Math.floor(index * MINUTE_MS / HOUR_MS)
        // A minute is folded when it ages out of the ring, and always once its
        // hour is complete. With minuteBuckets > 60 the completed hour's minutes
        // are still inside the ring, and the window readers take only the
        // current hour from it, so an unfolded minute would disappear from
        // 1h/1d/1w until it finally aged out.
        if (index >= oldestMinute && hourIndex >= currentHour) continue
        let hourBucket = this.hourBuckets.get(hourIndex)
        if (hourBucket === undefined) {
          hourBucket = {}
          this.hourBuckets.set(hourIndex, hourBucket)
        }
        addCounts(hourBucket, phases)
        let hourKpi = this.hourKpis.get(hourIndex)
        if (hourKpi === undefined) {
          hourKpi = emptyKpis()
          this.hourKpis.set(hourIndex, hourKpi)
        }
        const minuteKpi = this.minuteKpis.get(index)
        if (minuteKpi !== undefined) {
          addKpis(hourKpi, minuteKpi)
          this.minuteKpis.delete(index)
        }
        // The row is rebuilt on every fold, so a still-open hour is upserted
        // with its latest tally rather than frozen at its first aged-out minute.
        this.publishHourRow(hourIndex, hourBucket, hourKpi)
        this.minuteBuckets.delete(index)
      }
      this.lastFoldedMinute = currentMinute
    }
    if (currentHour > this.lastPrunedHour) {
      const oldestHour = currentHour - this.hourRetention + 1
      for (const [hourIndex, phases] of this.hourBuckets) {
        if (hourIndex >= oldestHour) continue
        // Published once more before it leaves memory; the control plane upsert
        // makes a repeat harmless.
        this.publishHourRow(hourIndex, phases, this.hourKpis.get(hourIndex))
        this.hourBuckets.delete(hourIndex)
        this.hourKpis.delete(hourIndex)
      }
      this.lastPrunedHour = currentHour
    }
  }

  /**
   * The phases observed in a window. 1m/5m read the minute ring only; 1h reads
   * the current partial hour from that ring and the preceding hours from the
   * hour buckets and the rows restored from the control plane, so a restart
   * does not blank the trailing hour. Every window is anchored to now().
   */
  private phaseCountsForWindow(seconds: number): Record<string, MutablePhaseCounts> {
    const now = this.now()
    this.rollover(now)
    const result: Record<string, MutablePhaseCounts> = {}
    const currentMinute = Math.floor(now / MINUTE_MS)
    const currentHour = Math.floor(now / HOUR_MS)

    if (seconds <= 3600) {
      // For 1h only the current partial hour comes from minutes: earlier
      // minutes have already been folded into hours (or restored as rows).
      const minuteStart = seconds === 3600
        ? currentHour * 60
        : currentMinute - Math.ceil(seconds / 60) + 1
      for (const [index, phases] of this.minuteBuckets) {
        if (index < minuteStart || index > currentMinute) continue
        addCounts(result, phases)
      }
      if (seconds < 3600) return result
    }

    // 1h uses completed hours only; 1d/1w also fold in the current partial hour.
    const earliestHour = seconds === 3600
      ? Math.floor((now - seconds * 1000) / HOUR_MS)
      : currentHour - Math.ceil(seconds / 3600) + 1
    const lastHour = seconds === 3600 ? currentHour - 1 : currentHour
    // An hour already folded in memory is not counted twice from its row.
    const seen = new Set<number>()
    for (const [hourIndex, phases] of this.hourBuckets) {
      if (hourIndex < earliestHour || hourIndex > lastHour) continue
      seen.add(hourIndex)
      addCounts(result, Object.entries(phases))
    }
    for (const [hourIndex, row] of this.externalHourRows) {
      // The current hour may have been restored from a process that died before
      // the hour completed; its minutes are added separately below, but its
      // persisted part is not lost.
      if (hourIndex < earliestHour || hourIndex > currentHour || seen.has(hourIndex)) continue
      addCounts(result, Object.entries(row.phases))
    }
    // 1h sees the current partial hour from minutes; 1d/1w must too, or a
    // longer window can report fewer requests than a shorter one. Folded
    // minutes are removed from this map by rollover, so nothing is double-counted.
    if (seconds > 3600) {
      const open: Record<string, MutablePhaseCounts> = {}
      for (const [index, bucket] of this.minuteBuckets) {
        if (Math.floor(index / 60) !== currentHour) continue
        addCounts(open, bucket)
      }
      addCounts(result, Object.entries(open))
    }
    return result
  }

  /** Admitted (`auth.entered`) and refused (all phases) in one bucket. */
  private trendPairOf(
    phases: Iterable<readonly [string, { readonly entered: number; readonly refused: number; readonly faults: number }]>,
  ): { admitted: number; refused: number } {
    let admitted = 0
    let refused = 0
    for (const [name, counts] of phases) {
      if (name === 'auth') admitted += counts.entered
      refused += counts.refused
    }
    return { admitted, refused }
  }

  /**
   * An ordered series for the Overview's Admitted/Refused trend lines, one
   * point per bucket in timestamp order. 1m/5m/1h are minute buckets (2, 5 and
   * up to 60 points); 1d prints the last 24 hours and 1w groups those hours
   * into seven days. Buckets with no traffic are explicit zeros, so a gap in
   * the line is a real quiet interval rather than a compressed missing point.
   */
  private trendForPeriod(period: TelemetryPeriod): TelemetryTrendPoint[] {
    const now = this.now()
    this.rollover(now)
    const currentMinute = Math.floor(now / MINUTE_MS)
    const currentHour = Math.floor(now / HOUR_MS)
    const points: TelemetryTrendPoint[] = []

    if (period === '1m' || period === '5m' || period === '1h') {
      const count = period === '1m' ? 2 : period === '5m' ? 5 : 60
      for (let index = currentMinute - count + 1; index <= currentMinute; index++) {
        const bucket = this.minuteBuckets.get(index)
        points.push({
          at: new Date(index * MINUTE_MS).toISOString(),
          ...(bucket === undefined ? { admitted: 0, refused: 0 } : this.trendPairOf(bucket.entries())),
        })
      }
      return points
    }

    // Fold hours in index order. An hour already folded in memory wins over
    // its restored row; the current hour also carries this process's open
    // minutes (and a restored partial hour from a previous process).
    const hours = new Map<number, { admitted: number; refused: number }>()
    for (const [index, phases] of this.hourBuckets) {
      hours.set(index, this.trendPairOf(Object.entries(phases)))
    }
    for (const [index, row] of this.externalHourRows) {
      if (!hours.has(index)) hours.set(index, this.trendPairOf(Object.entries(row.phases)))
    }
    const openPhases = new Map<string, MutablePhaseCounts>()
    for (const [index, bucket] of this.minuteBuckets) {
      if (Math.floor(index / 60) !== currentHour) continue
      for (const [name, counts] of bucket) {
        const acc = openPhases.get(name) ?? { entered: 0, refused: 0, faults: 0 }
        acc.entered += counts.entered
        acc.refused += counts.refused
        acc.faults += counts.faults
        openPhases.set(name, acc)
      }
    }
    if (openPhases.size > 0) {
      const open = this.trendPairOf(openPhases.entries())
      const prior = hours.get(currentHour) ?? { admitted: 0, refused: 0 }
      hours.set(currentHour, {
        admitted: prior.admitted + open.admitted,
        refused: prior.refused + open.refused,
      })
    }

    if (period === '1d') {
      for (let index = currentHour - 23; index <= currentHour; index++) {
        points.push({
          at: new Date(index * HOUR_MS).toISOString(),
          ...(hours.get(index) ?? { admitted: 0, refused: 0 }),
        })
      }
      return points
    }

    const dayMs = 24 * HOUR_MS
    const currentDay = Math.floor(now / dayMs)
    for (let day = currentDay - 6; day <= currentDay; day++) {
      let admitted = 0
      let refused = 0
      for (let hour = day * 24; hour < day * 24 + 24; hour++) {
        const pair = hours.get(hour)
        if (pair === undefined) continue
        admitted += pair.admitted
        refused += pair.refused
      }
      points.push({ at: new Date(day * dayMs).toISOString(), admitted, refused })
    }
    return points
  }

  /**
   * The cache/compress counters for the same five periods, using the identical
   * minute/hour/restored-row sources as the phase windows. Ratios are derived
   * once by the shared helpers when the snapshot is built.
   */
  private kpisForWindow(seconds: number): MutableKpiCounts {
    const now = this.now()
    this.rollover(now)
    const result = emptyKpis()
    const currentMinute = Math.floor(now / MINUTE_MS)
    const currentHour = Math.floor(now / HOUR_MS)
    if (seconds <= 3600) {
      const minuteStart = seconds === 3600
        ? currentHour * 60
        : currentMinute - Math.ceil(seconds / 60) + 1
      for (const [index, bucket] of this.minuteKpis) {
        if (index < minuteStart || index > currentMinute) continue
        addKpis(result, bucket)
      }
      if (seconds < 3600) return result
    }
    const earliestHour = seconds === 3600
      ? Math.floor((now - seconds * 1000) / HOUR_MS)
      : currentHour - Math.ceil(seconds / 3600) + 1
    const lastHour = seconds === 3600 ? currentHour - 1 : currentHour
    const seen = new Set<number>()
    for (const [hourIndex, bucket] of this.hourKpis) {
      if (hourIndex < earliestHour || hourIndex > lastHour) continue
      seen.add(hourIndex)
      addKpis(result, bucket)
    }
    for (const [hourIndex, row] of this.externalHourRows) {
      if (hourIndex < earliestHour || hourIndex > currentHour || seen.has(hourIndex)) continue
      const fromRow = kpisFromRow(row)
      if (fromRow !== undefined) addKpis(result, fromRow)
    }
    // The open minutes of the current hour are not in an hour bucket yet;
    // keep the longer windows at least as large as the 1h KPI counters.
    if (seconds > 3600) {
      const open = emptyKpis()
      for (const [index, bucket] of this.minuteKpis) {
        if (Math.floor(index / 60) !== currentHour) continue
        addKpis(open, bucket)
      }
      addKpis(result, open)
    }
    return result
  }

  /**
   * One phase's counters over `seconds`.
   *
   * The legacy `phases[*].window` field is a required `PhaseWindow`, so an
   * unobserved phase reports measured zeros there; the new `windows` map omits
   * the phase entirely instead.
   */
  private windowOf(phase: string, seconds: number): PhaseWindow {
    const counts = this.phaseCountsForWindow(seconds)[phase]
    return counts === undefined ? { entered: 0, refused: 0, faults: 0 } : { ...counts }
  }

  /** Ledger rows accepted. */
  ledgerAccepted(rows: number): void {
    if (rows > 0) this.ledgerRecords.inc({}, rows)
  }

  /** Ledger rows dropped after a failed write. */
  ledgerDropped(rows: number): void {
    if (rows > 0) this.ledgerFailures.inc({}, rows)
  }

  /**
   * Set a plugin's allowed-degradation count.
   *
   * The runtime owns the count; the exporter sets it at scrape time, so the
   * series is the runtime's number and not a second tally that could drift.
   */
  pluginDegradedAllowed(plugin: string, count: number): void {
    const current = this.degradedAllowed.value({ plugin })
    if (count > current) this.degradedAllowed.inc({ plugin }, count - current)
  }

  /** A failed budget-snapshot load. */
  budgetSnapshotFailed(): void {
    this.budgetSnapshotFailures.inc({})
  }

  /** A policy bundle that failed verification. */
  policyVerificationFailed(): void {
    this.policyVerificationFailures.inc({})
  }

  /** End-to-end latency. */
  observedDuration(ms: number): void {
    if (ms >= 0) this.requestDuration.observe(ms)
  }

  /** Time to the first content chunk. */
  observedTtft(ms: number): void {
    if (ms >= 0) this.ttft.observe(ms)
  }

  /** The gap between two content deltas. */
  observedItl(ms: number): void {
    if (ms >= 0) this.itl.observe(ms)
  }

  /** The inspection cost of one chunk. */
  observedChunkOverhead(ms: number): void {
    if (ms >= 0) this.chunkOverhead.observe(ms)
  }

  /**
   * One phase span's execution time.
   *
   * The runtime stays metric-free: the composition root wires its `spanSink`
   * to this observer, so the same `PhaseSpan` that reaches the access log and
   * the span export also feeds the histogram. Keyed by phase and outcome,
   * never by plugin, to keep cardinality flat; the plugin detail stays in the
   * spans.
   * @param phase - the phase that ran.
   * @param outcome - how it ended (`ok`, `fail-closed`, `fail-open`, `skip`).
   * @param ms - the handler's execution time.
   * @param requestId - the request the span belongs to, so self time can be
   * accumulated per request without reading a global span window (which would
   * mix concurrent requests).
   */
  observedPhase(phase: string, _outcome: string, ms: number, requestId?: string): void {
    if (ms < 0) return
    this.phaseLatency.observe(ms, { phase })
    // `upstream` is the wait for the model, not gateway work. `streamChunk` is
    // not a per-request phase (it runs per delta), and its cost is already
    // reported by `gateway_chunk_overhead_ms`.
    if (requestId !== undefined && phase !== 'upstream' && phase !== 'streamChunk') {
      this.phaseSelfTime.set(requestId, (this.phaseSelfTime.get(requestId) ?? 0) + ms)
    }
  }

  /**
   * Settle one request's gateway self time. The route calls this from its
   * `finally` block, so every exit path contributes exactly once; the entry is
   * removed here, keeping the accumulator bounded by in-flight requests.
   * @param requestId - the request whose phase time should be published.
   */
  observedGatewayLatency(requestId?: string): void {
    if (requestId === undefined) return
    const ms = this.phaseSelfTime.get(requestId)
    if (ms === undefined) return
    this.phaseSelfTime.delete(requestId)
    this.gatewayLatency.observe(ms)
  }

  /**
   * One request's upstream wait. The route observes it after the upstream
   * iterator is exhausted, so a stream covers generation as well as the
   * initial prompt evaluation, not just the wait for the first byte.
   * @param ms - dispatch to the last upstream chunk.
   */
  observedUpstreamLatency(ms: number): void {
    if (ms >= 0) this.upstreamLatency.observe(ms)
  }

  /** The data-plane requests in flight. */
  setInFlight(value: number): void {
    this.inFlight.set(Math.max(0, value))
  }

  /** The current ledger queue depth. */
  setLedgerPending(rows: number): void {
    this.ledgerPending.set(Math.max(0, rows))
  }

  /** The current deferred audit backlog, in records and bytes. */
  setAuditBacklog(records: number, bytes: number): void {
    this.auditPendingRecords.set(Math.max(0, records))
    this.auditPendingBytes.set(Math.max(0, bytes))
  }

  /** An audit record the deferred writer refused. */
  recordAuditDropped(count: number): void {
    if (count > 0) this.auditDropped.inc({}, count)
  }

  /** The current deferred cache-write backlog. */
  setCacheBacklog(records: number): void {
    this.cachePendingRecords.set(Math.max(0, records))
  }

  /** A response-cache write the deferred writer refused or evicted. */
  recordCacheDropped(count: number): void {
    if (count > 0) this.cacheDropped.inc({}, count)
  }

  /**
   * Log records a sink's bounded queue shed.
   *
   * `reason` is the stable drop reason (`queue-full`, `shutdown`, ...), so an
   * operator can tell shedding under load from leftovers reported at close.
   * @param sink - the sink whose queue dropped the records.
   * @param reason - the stable reason they were dropped.
   * @param count - how many records were dropped; defaults to one.
   */
  logDropped(sink: string, reason: string, count = 1): void {
    if (count > 0) this.logDroppedCounter.inc({ sink, reason }, count)
  }

  /**
   * Set a logging sink's current queue depth in bytes.
   *
   * A gauge, not a counter: the caller sets it whenever the queue changes (or
   * at scrape time), so the value is the queue's depth now, not a total.
   * @param sink - the sink owning the queue.
   * @param bytes - bytes of records waiting to be drained.
   */
  logQueueBytes(sink: string, bytes: number): void {
    this.logQueueBytesGauge.set(Math.max(0, bytes), { sink })
  }

  /**
   * A logging sink failed to write, flush or close.
   *
   * Counted by sink so one broken sink cannot be mistaken for a process-wide
   * logging outage; the throttled health event carries the error detail.
   * @param sink - the sink that failed.
   * @param count - how many failures were observed; defaults to one.
   */
  logSinkError(sink: string, count = 1): void {
    if (count > 0) this.logSinkErrorsCounter.inc({ sink }, count)
  }

  /**
   * One completed logging flush, in milliseconds.
   *
   * The histogram lets an operator see a drain falling behind before its queue
   * starts dropping records.
   * @param sink - the sink that drained.
   * @param elapsedMs - how long the drain took.
   */
  logFlush(sink: string, elapsedMs: number): void {
    if (elapsedMs >= 0) this.logFlushHistogram.observe(elapsedMs, { sink })
  }

  /** The budget snapshot's age, or `undefined` before one loaded. */
  setBudgetSnapshotAge(seconds: number | undefined): void {
    if (seconds === undefined) return
    this.budgetSnapshotAge.set(Math.max(0, seconds))
  }

  /**
   * The telemetry the console's Overview reads.
   *
   * Reduced from the same registry that renders `/metrics`, so the panel and
   * the scrape cannot disagree about a number. The p50 is the first cumulative
   * bucket that covers half the observations — a bucket bound, not an
   * interpolated quantile, because the histogram keeps bounds and counts, not
   * samples.
   * @param startedAt - when the counters began.
   * @returns the snapshot.
   */
  telemetrySnapshot(startedAt: Date): DataPlaneTelemetry {
    const phases: Record<string, MutablePhaseCounts> = {}
    const refusalReasons: Record<string, Record<string, number>> = {}
    const providers: Record<string, number> = {}
    let pluginFailures = 0
    let cacheHits = 0
    let cacheMisses = 0
    let l1Hits = 0
    let l1Misses = 0
    let compressionRequests = 0
    let compressionApplied = 0
    let compressionSkipped = 0
    let compressionDegraded = 0
    let compressionTokensBefore = 0
    let compressionTokensAfter = 0
    let latencySamples = 0
    let p50Ms: number | null = null

    for (const sample of this.registry.samples()) {
      switch (sample.name) {
        case 'gateway_phase_entered_total': {
          const phase = sample.labels.phase ?? 'unknown'
          addPhaseCount(phases, phase, 'entered', sample.value ?? 0)
          break
        }
        case 'gateway_phase_refusal_total': {
          const phase = sample.labels.phase ?? 'unknown'
          addPhaseCount(phases, phase, 'refused', sample.value ?? 0)
          const reason = sample.labels.reason ?? 'unknown'
          const byPhase = refusalReasons[phase] ?? {}
          byPhase[reason] = (byPhase[reason] ?? 0) + (sample.value ?? 0)
          refusalReasons[phase] = byPhase
          break
        }
        case 'gateway_provider_error_total': {
          const provider = sample.labels.provider ?? 'unknown'
          providers[provider] = (providers[provider] ?? 0) + (sample.value ?? 0)
          break
        }
        case 'gateway_plugin_error_total': {
          pluginFailures += sample.value ?? 0
          const phase = sample.labels.phase ?? 'unknown'
          addPhaseCount(phases, phase, 'faults', sample.value ?? 0)
          break
        }
        case 'gateway_cache_hits_total':
          // The top-level cache is the L0 family; L1 lives under `cache.l1`.
          if ((sample.labels.layer ?? 'L0') === 'L0') cacheHits += sample.value ?? 0
          break
        case 'gateway_cache_misses_total':
          if ((sample.labels.layer ?? 'L0') === 'L0') cacheMisses += sample.value ?? 0
          break
        case 'gateway_cache_l1_lookup_total': {
          const result = sample.labels.result
          if (result === 'hit') l1Hits += sample.value ?? 0
          else if (result === 'miss') l1Misses += sample.value ?? 0
          break
        }
        case 'gateway_compression_total': {
          const outcome = sample.labels.outcome
          if (outcome === undefined) break
          const value = sample.value ?? 0
          compressionRequests += value
          if (outcome === 'applied') compressionApplied += value
          else if (outcome === 'skipped') compressionSkipped += value
          else if (outcome === 'degraded') compressionDegraded += value
          break
        }
        case 'gateway_compression_tokens_total': {
          const side = sample.labels.side
          if (side === 'before') compressionTokensBefore += sample.value ?? 0
          else if (side === 'after') compressionTokensAfter += sample.value ?? 0
          break
        }
        case 'gateway_request_duration_ms': {
          const count = sample.count ?? 0
          if (count === 0) break
          latencySamples += count
          if (p50Ms !== null) break
          const half = Math.ceil(count / 2)
          const bucket = sample.buckets?.find(entry => entry.count >= half)
          if (bucket !== undefined) p50Ms = bucket.le
          break
        }
        default:
          break
      }
    }

    const observed: Record<string, PhaseTelemetry> = {}
    for (const [phase, counts] of Object.entries(phases)) {
      const reasons = refusalReasons[phase]
      observed[phase] = {
        ...counts,
        window: this.windowOf(phase, this.windowMs / 1000),
        ...(reasons === undefined ? {} : { byReason: reasons }),
      }
    }

    // The five selectable periods are computed from the same buckets that feed
    // the legacy verdict window. A period's record holds only phases observed
    // inside it; nothing in here is a fabricated zero.
    const windows = {} as Record<TelemetryPeriod, Record<string, PhaseWindow>>
    const windowsCache = {} as Record<TelemetryPeriod, CacheTelemetry>
    const windowsCompression = {} as Record<TelemetryPeriod, CompressionTelemetry>
    const trend = {} as Record<TelemetryPeriod, readonly TelemetryTrendPoint[]>
    for (const period of TELEMETRY_PERIODS) {
      trend[period] = this.trendForPeriod(period)

      const counts = this.phaseCountsForWindow(PERIOD_SECONDS[period])
      const row: Record<string, PhaseWindow> = {}
      for (const [phase, value] of Object.entries(counts)) row[phase] = { ...value }
      windows[period] = row

      const kpis = this.kpisForWindow(PERIOD_SECONDS[period])
      const l0Observed = kpis.cacheHits + kpis.cacheMisses > 0
      const l1Observed = kpis.l1Hits + kpis.l1Misses > 0
      windowsCache[period] = {
        ...cacheStatus(l0Observed ? kpis.cacheHits : null, l0Observed ? kpis.cacheMisses : null),
        // Always publish the L1 block. A window with no lookups says
        // `not-observed` instead of omitting the layer entirely, so the UI can
        // distinguish "no lookups here" from "this window was never measured".
        l1: cacheStatus(
          l1Observed ? kpis.l1Hits : null,
          l1Observed ? kpis.l1Misses : null,
          l1Observed,
        ),
      }
      windowsCompression[period] = {
        requests: kpis.compressionRequests,
        applied: kpis.compressionApplied,
        skipped: kpis.compressionSkipped,
        degraded: kpis.compressionDegraded,
        tokensBefore: kpis.tokensBefore,
        tokensAfter: kpis.tokensAfter,
        savedRatio: kpis.compressionRequests === 0 || kpis.tokensBefore === 0
          ? null
          : (kpis.tokensBefore - kpis.tokensAfter) / kpis.tokensBefore,
      }
    }

    // Both ratios are derived from the same registry that renders `/metrics`,
    // so the panel and the scrape cannot disagree. A null — not a zero — is the
    // honest answer when nothing was observed or no before-estimate was made.
    const savedRatio = compressionRequests === 0 || compressionTokensBefore === 0
      ? null
      : (compressionTokensBefore - compressionTokensAfter) / compressionTokensBefore
    return {
      reportedAt: new Date().toISOString(),
      startedAt: startedAt.toISOString(),
      windowSeconds: this.windowMs / 1000,
      windows,
      windowsCache,
      windowsCompression,
      trend,
      retention: { minuteBuckets: this.minuteRetention, hourBuckets: this.hourRetention },
      phases: observed,
      providers,
      latency: { p50Ms, samples: latencySamples },
      plugins: { failures: pluginFailures },
      fleet: { instances: 1, inFlight: this.inFlight.value() },
      cache: {
        ...cacheStatus(cacheHits, cacheMisses, cacheHits + cacheMisses > 0),
        // The layer is present even with zero lookups, carrying an
        // explicit `not-observed` status. Absence used to make a deployment
        // with no L1 lookups indistinguishable from an older data plane that
        // never published the field at all.
        l1: l1Hits + l1Misses > 0 ? cacheStatus(l1Hits, l1Misses) : cacheStatus(null, null),
      },
      compression: {
        requests: compressionRequests,
        applied: compressionApplied,
        skipped: compressionSkipped,
        degraded: compressionDegraded,
        tokensBefore: compressionTokensBefore,
        tokensAfter: compressionTokensAfter,
        savedRatio,
      },
    }
  }

  /**
   * Recompute the derived gauges and render the registry.
   *
   * The ratios are derived from two counters at scrape time: a stored gauge
   * would need a write on every request to stay right, and a stale ratio is
   * the kind of number a dashboard believes.
   * @returns the exposition body.
   */
  render(): string {
    for (const layer of ['L0', 'L1', 'L2', 'L3']) {
      const hits = this.cacheHits.value({ layer })
      const misses = this.cacheMisses.value({ layer })
      const ratio = ratioOrNull(hits, misses)
      if (ratio === null) continue
      this.cacheHitRatio.set(ratio, { layer })
    }
    return this.registry.render()
  }
}
