// SPDX-License-Identifier: Apache-2.0
/**
 * The end-to-end load harness.
 *
 * The harness drives a **running** gateway over HTTP the way a client does:
 * real `fetch`, real SSE frames, real `AbortSignal` timeouts. It exists so a
 * load run produces two artefacts from the same observations — a JSON summary
 * the CI gate reads, and a Markdown table a human reads — without either one
 * being a second implementation of the measurements.
 *
 * Two properties are deliberate:
 *
 * - **Memory is O(rows × sampleLimit), never O(requests).** Phase and request
 *   latencies land in a bounded reservoir per row, so a ten-minute run against
 *   a million requests costs the same memory as the first thousand.
 * - **The reservoir is deterministic.** Each row's sampler is seeded from its
 *   `plugin|phase|outcome` key with a 32-bit LCG, so two runs fed the same
 *   spans retain the same samples and report the same percentiles.
 *
 * The self-test (`tests/integration/load-harness.spec.ts`) proves the harness
 * detects an injected per-phase regression without a model in the loop.
 */

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { PhaseSpan } from '@aifudogs/gateway-plugin'
import { createOracleParser } from '@aifudogs/gateway-provider'
import type { SSEEvent } from '@aifudogs/gateway-provider'

/** The configuration one load run needs. */
export interface LoadConfig {
  /** The gateway base, e.g. `http://127.0.0.1:PORT`. */
  readonly baseUrl: string
  /** The virtual key the gateway admitted for this run. */
  readonly apiKey: string
  /** The model the run requests. */
  readonly model: string
  /** How long to keep starting requests, in milliseconds. */
  readonly durationMs: number
  /** How many workers drive conversations concurrently. */
  readonly concurrency: number
  /** The acceptance floor: a run below this many completions has not loaded anything. */
  readonly minRequests: number
  /** Stop after this many started requests (the self-test uses it). */
  readonly maxRequests?: number
  /** The user turn every conversation sends; a stable prompt keeps cache effects constant. */
  readonly prompt?: string
}

/** One aggregated `plugin × phase × outcome` row. */
export interface PhaseStat {
  /** The contributing plugin's name. */
  plugin: string
  /** The phase it ran in. */
  phase: string
  /** How the executions ended (`ok`, `fail-open`, `fail-closed`, `skip`). */
  outcome: string
  /** Executions observed. */
  count: number
  /** Executions that did not end `ok`. */
  errors: number
  /** Nearest-rank p50 of the retained sample, in milliseconds. */
  p50: number
  /** Nearest-rank p90 of the retained sample, in milliseconds. */
  p90: number
  /** Nearest-rank p99 of the retained sample, in milliseconds. */
  p99: number
  /** The exact worst execution, in milliseconds. */
  max: number
}

/** The machine gate's view of one run. */
export interface LoadSummary {
  /** When the aggregator was created (ISO 8601). */
  startedAt: string
  /** When {@link PhaseAggregator.summary} ran (ISO 8601). */
  finishedAt: string
  /** Wall-clock window between the two, in milliseconds. */
  durationMs: number
  /** Requests whose outcome was recorded (completed + failed). */
  requests: number
  /** Requests that received an HTTP 200 response (validation failures included). */
  completed: number
  /** Requests that failed in transport or with a non-200 status. */
  failed: number
  /** HTTP-200 responses whose payload broke the wire contract. */
  validationFailures: number
  /**
   * The share of recorded requests that were HTTP 200 and passed validation:
   * `(completed - validationFailures) / requests`, `0` when no request ran.
   */
  cleanRate: number
  /** Recorded requests per second over the measured window. */
  throughputPerSec: number
  /** End-to-end request latency, in milliseconds. */
  requestLatency: { p50: number; p90: number; p99: number; max: number }
  /** Per-plugin, per-phase, per-outcome timings, sorted deterministically. */
  phases: PhaseStat[]
  /** The provider usage the harness itself observed on the wire. */
  usage: { records: number; totalTokens: number; estimated: number }
  /** `heapUsed` growth from aggregator construction to the summary, in bytes. */
  heapDeltaBytes: number
}

/** The run facts a report carries beside the measurements. */
export interface RunMetadata {
  /** When the report was written, ISO 8601. */
  readonly generatedAt: string
  /** The requested model id. */
  readonly model: string
  /** The gateway base the client dialled. */
  readonly baseUrl: string
  /** Workers that drove conversations. */
  readonly concurrency: number
  /** The requested run window, in milliseconds. */
  readonly requestedDurationMs: number
  /** The minimum completed chats the run was asked for. */
  readonly minRequests: number
  /** The early-stop cap, when one was set. */
  readonly maxRequests?: number
  /**
   * What the conversations' prompts were (D-PERF-4).
   *
   * This harness deliberately uses a stable prompt so its cache effects stay
   * constant; recording that fact keeps its numbers from being compared with
   * a run whose prompts varied.
   */
  readonly promptMode: 'fixed'
  /** The short commit the run was taken at, when git could report one. */
  readonly commit?: string
}

/** One usage observation the harness made from a response. */
export interface UsageObservation {
  /** The provider's `usage.total_tokens`, or 0 when it reported none. */
  readonly totalTokens?: number
  /** Whether the count was an estimate rather than the provider's own block (AP3). */
  readonly estimated?: boolean
}

/** The counters a run reports, independent of the aggregate. */
export interface LoadResult {
  /** Requests started (each has exactly one recorded outcome). */
  requests: number
  /** Requests that received an HTTP 200 response. */
  completed: number
  /** Requests that failed in transport or with a non-200 status. */
  failed: number
  /** HTTP-200 responses that broke the wire contract. */
  validationFailures: number
  /** Up to 20 distinct, short error strings for the run. */
  errors: string[]
}

/** How one recorded request ended. */
type RequestKind = 'completed' | 'failed' | 'validation'

/** A bounded reservoir plus the counters a percentile needs. */
interface Reservoir {
  readonly limit: number
  readonly samples: number[]
  /** The 32-bit LCG state; deterministic for a given seed and offer order. */
  state: number
  /** How many values were offered, not how many were retained. */
  offered: number
}

/** One aggregated phase row. */
interface PhaseRow extends Reservoir {
  readonly plugin: string
  readonly phase: string
  readonly outcome: string
  count: number
  errors: number
  sum: number
  min: number
  max: number
}

/** A deterministic 32-bit LCG (Numerical Recipes constants). */
const LCG_MULTIPLIER = 1_664_525
const LCG_INCREMENT = 1_013_904_223
const UINT32_RANGE = 4_294_967_296

/** The default reservoir size per row; 2048 samples keep p99 stable. */
const DEFAULT_SAMPLE_LIMIT = 2_048

/** At most this many distinct error strings survive a run. */
const MAX_ERRORS = 20

/** Longest error string the harness keeps; a stack trace is not an error message. */
const MAX_ERROR_TEXT = 240

/** The prompt a conversation uses when the config does not name one. */
const DEFAULT_PROMPT = 'Reply with exactly the word: pong'

/** One wire-shaped chat message. */
interface WireMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string
}

/** One wire-shaped choice, narrowed to the fields the harness validates. */
interface WireChoice {
  readonly message?: { readonly content?: unknown }
  readonly delta?: { readonly content?: unknown }
  readonly finish_reason?: unknown
}

/** The part of an OpenAI-compatible payload the harness validates. */
interface WirePayload {
  readonly choices?: readonly WireChoice[]
  readonly usage?: { readonly total_tokens?: unknown }
  readonly error?: { readonly message?: unknown }
}

/**
 * The nearest-rank percentile of a sample.
 *
 * The rank is `ceil(p / 100 × n)`, clamped to `[1, n]`, so `p0` is the minimum
 * and `p100` the maximum. The input is not mutated: a sorted copy is taken.
 * @param samples - the sample, in any order.
 * @param p - the percentile, 0 through 100.
 * @returns the value at that rank, or 0 for an empty sample.
 */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((left, right) => left - right)
  const bounded = Math.min(100, Math.max(0, Number.isFinite(p) ? p : 0))
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((bounded / 100) * sorted.length)))
  return sorted[rank - 1] ?? 0
}

/**
 * Advance a 32-bit LCG.
 * @param state - the current state.
 * @returns the next state, an unsigned 32-bit integer.
 */
function nextRandom(state: number): number {
  return (Math.imul(state, LCG_MULTIPLIER) + LCG_INCREMENT) >>> 0
}

/**
 * Derive a non-zero LCG seed from a key, so a row's sampling is stable.
 * @param key - the row key.
 * @returns the seed (FNV-1a, never zero).
 */
function seedFor(key: string): number {
  let hash = 0x811c_9dc5
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index)
    hash = Math.imul(hash, 0x0100_0193) >>> 0
  }
  return hash === 0 ? 0x9e37_79b9 : hash
}

/**
 * Offer one value to a reservoir.
 *
 * Until the reservoir is full the value is appended; afterwards it replaces a
 * uniformly chosen slot with a probability of `limit / offered` — the standard
 * Algorithm-R sample. The choice is drawn from the row's own LCG, so the same
 * offers in the same order retain the same sample.
 * @param reservoir - the reservoir and its counters.
 * @param value - the duration, in milliseconds.
 */
function offerSample(reservoir: Reservoir, value: number): void {
  reservoir.offered += 1
  if (reservoir.samples.length < reservoir.limit) {
    reservoir.samples.push(value)
    return
  }
  reservoir.state = nextRandom(reservoir.state)
  const index = Math.floor((reservoir.state / UINT32_RANGE) * reservoir.offered)
  if (index < reservoir.samples.length) reservoir.samples[index] = value
}

/**
 * Aggregate phase spans and request latencies into memory-bounded rows.
 *
 * The aggregator is fed live: the composition root hands
 * {@link PhaseAggregator.recordSpan} to `GatewayRuntime`'s `spanSink`, and
 * {@link runLoad} calls {@link PhaseAggregator.recordRequest} as each request
 * settles. It is not a tracer; it retains a bounded window, not a ledger.
 */
export class PhaseAggregator {
  private readonly sampleLimit: number
  private readonly rows = new Map<string, PhaseRow>()
  private readonly startedAtMs: number
  private readonly heapBaseline: number
  private readonly requestReservoir: Reservoir
  private requestMax = 0
  private requestCount = 0
  private completedCount = 0
  private failedCount = 0
  private validationCount = 0
  private usageRecords = 0
  private usageTokens = 0
  private usageEstimated = 0

  /**
   * @param sampleLimit - retained samples per row; defaults to 2048.
   */
  constructor(sampleLimit: number = DEFAULT_SAMPLE_LIMIT) {
    if (!Number.isInteger(sampleLimit) || sampleLimit <= 0) {
      throw new Error(`aifudogs: sampleLimit must be a positive integer, got ${String(sampleLimit)}`)
    }
    this.sampleLimit = sampleLimit
    this.startedAtMs = Date.now()
    this.heapBaseline = process.memoryUsage().heapUsed
    this.requestReservoir = {
      limit: sampleLimit,
      samples: [],
      state: seedFor('request-latency'),
      offered: 0,
    }
  }

  /** How many distinct `plugin × phase × outcome` rows have been seen. */
  get rowCount(): number {
    return this.rows.size
  }

  /**
   * The total number of retained **phase** durations.
   *
   * Request latencies use their own reservoir, so this value is at most
   * `rowCount × sampleLimit` — the proof the aggregator does not grow with the
   * number of requests.
   */
  get retainedSamples(): number {
    let retained = 0
    for (const row of this.rows.values()) retained += row.samples.length
    return retained
  }

  /**
   * Record one executed phase handler.
   * @param span - the runtime's span, straight from `spanSink`.
   */
  recordSpan(span: PhaseSpan): void {
    const key = `${span.plugin}\u0000${span.phase}\u0000${span.outcome}`
    let row = this.rows.get(key)
    if (row === undefined) {
      row = {
        plugin: span.plugin,
        phase: span.phase,
        outcome: span.outcome,
        limit: this.sampleLimit,
        samples: [],
        state: seedFor(key),
        offered: 0,
        count: 0,
        errors: 0,
        sum: 0,
        min: Number.POSITIVE_INFINITY,
        max: 0,
      }
      this.rows.set(key, row)
    }
    const durationMs = Number.isFinite(span.durationMs) && span.durationMs > 0 ? span.durationMs : 0
    row.count += 1
    row.sum += durationMs
    row.min = Math.min(row.min, durationMs)
    row.max = Math.max(row.max, durationMs)
    if (span.outcome !== 'ok') row.errors += 1
    offerSample(row, durationMs)
  }

  /**
   * Record one settled request's end-to-end latency.
   * @param ms - send to final byte, in milliseconds.
   * @param kind - whether the request completed, failed, or broke validation.
   */
  recordRequest(ms: number, kind: RequestKind = 'completed'): void {
    const durationMs = Number.isFinite(ms) && ms > 0 ? ms : 0
    this.requestCount += 1
    if (kind === 'failed') this.failedCount += 1
    else this.completedCount += 1
    if (kind === 'validation') this.validationCount += 1
    this.requestMax = Math.max(this.requestMax, durationMs)
    offerSample(this.requestReservoir, durationMs)
  }

  /**
   * Record one usage block the harness observed on the wire.
   * @param observation - the provider's total and whether it was an estimate.
   */
  recordUsage(observation: UsageObservation): void {
    this.usageRecords += 1
    this.usageTokens += Number.isFinite(observation.totalTokens) ? Math.max(0, observation.totalTokens ?? 0) : 0
    if (observation.estimated === true) this.usageEstimated += 1
  }

  /**
   * Build the immutable summary.
   *
   * Percentiles come from the bounded reservoir; `max` is exact because it is
   * tracked as a counter rather than recovered from the sample.
   * @returns the summary for the JSON gate and the Markdown table.
   */
  summary(): LoadSummary {
    const finishedAtMs = Date.now()
    const durationMs = Math.max(0, finishedAtMs - this.startedAtMs)
    const phases = [...this.rows.values()]
      .map<PhaseStat>(row => ({
        plugin: row.plugin,
        phase: row.phase,
        outcome: row.outcome,
        count: row.count,
        errors: row.errors,
        p50: percentile(row.samples, 50),
        p90: percentile(row.samples, 90),
        p99: percentile(row.samples, 99),
        max: row.max,
      }))
      .sort((left, right) =>
        left.plugin.localeCompare(right.plugin)
        || left.phase.localeCompare(right.phase)
        || left.outcome.localeCompare(right.outcome))
    const requestMax = this.requestCount === 0 ? 0 : this.requestMax
    return {
      startedAt: new Date(this.startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs,
      requests: this.requestCount,
      completed: this.completedCount,
      failed: this.failedCount,
      validationFailures: this.validationCount,
      cleanRate: this.requestCount === 0
        ? 0
        : (this.completedCount - this.validationCount) / this.requestCount,
      throughputPerSec: durationMs > 0 ? this.requestCount / (durationMs / 1000) : 0,
      requestLatency: {
        p50: percentile(this.requestReservoir.samples, 50),
        p90: percentile(this.requestReservoir.samples, 90),
        p99: percentile(this.requestReservoir.samples, 99),
        max: requestMax,
      },
      phases,
      usage: {
        records: this.usageRecords,
        totalTokens: this.usageTokens,
        estimated: this.usageEstimated,
      },
      heapDeltaBytes: process.memoryUsage().heapUsed - this.heapBaseline,
    }
  }
}

/** Render a millisecond value for the human table. */
function formatMs(value: number): string {
  return `${value.toFixed(2)} ms`
}

/**
 * Render the human-facing report.
 *
 * The JSON summary is the gate; this table is what a reviewer reads when the
 * gate goes red. Rows are sorted by plugin, phase, then outcome so two runs
 * diff cleanly.
 * @param summary - the aggregate.
 * @param config - the run's configuration.
 * @returns the Markdown document.
 */
export function renderMarkdown(summary: LoadSummary, config: LoadConfig): string {
  const lines: string[] = [
    '# Gateway load report',
    '',
    '| Setting | Value |',
    '| --- | --- |',
    `| Base URL | ${config.baseUrl} |`,
    `| Model | ${config.model} |`,
    `| Requested duration | ${config.durationMs} ms |`,
    `| Concurrency | ${config.concurrency} |`,
    `| Minimum requests | ${config.minRequests} |`,
    `| Started | ${summary.startedAt} |`,
    `| Finished | ${summary.finishedAt} |`,
    '',
    '## Totals',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Requests | ${summary.requests} |`,
    `| Completed | ${summary.completed} |`,
    `| Failed | ${summary.failed} |`,
    `| Validation failures | ${summary.validationFailures} |`,
    `| Throughput | ${summary.throughputPerSec.toFixed(2)} req/s |`,
    `| Usage records | ${summary.usage.records} |`,
    `| Total tokens | ${summary.usage.totalTokens} |`,
    `| Estimated usage records | ${summary.usage.estimated} |`,
    `| Heap delta | ${(summary.heapDeltaBytes / (1024 * 1024)).toFixed(2)} MiB |`,
    '',
    '## Request latency',
    '',
    '| p50 | p90 | p99 | max |',
    '| --- | --- | --- | --- |',
    `| ${formatMs(summary.requestLatency.p50)} | ${formatMs(summary.requestLatency.p90)} `
      + `| ${formatMs(summary.requestLatency.p99)} | ${formatMs(summary.requestLatency.max)} |`,
    '',
    '## Phase timings',
    '',
    '| Plugin | Phase | Outcome | Count | Errors | p50 | p90 | p99 | max |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const row of summary.phases) {
    lines.push(
      `| ${row.plugin} | ${row.phase} | ${row.outcome} | ${row.count} | ${row.errors} `
      + `| ${formatMs(row.p50)} | ${formatMs(row.p90)} | ${formatMs(row.p99)} | ${formatMs(row.max)} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}

/** Narrow an unknown to an indexable record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Compare the current run's per-phase p90 against a recorded baseline.
 *
 * The baseline shape is `{ phases: [{ plugin, phase, p90 }] }`. A row is a
 * regression only when it is both proportionally and absolutely worse — more
 * than 1.5× the baseline **and** more than 5 ms slower — so jitter on a
 * sub-millisecond phase cannot fail a run.
 * @param summary - the current run.
 * @param baseline - the parsed baseline file, or anything else.
 * @returns one message per regression; empty when the baseline is unusable.
 */
export function compareToBaseline(summary: LoadSummary, baseline: unknown): string[] {
  if (!isRecord(baseline) || !Array.isArray(baseline.phases)) return []
  const current = new Map<string, number>()
  for (const row of summary.phases) {
    const key = `${row.plugin}\u0000${row.phase}`
    current.set(key, Math.max(current.get(key) ?? 0, row.p90))
  }
  const regressions: string[] = []
  for (const entry of baseline.phases) {
    if (!isRecord(entry)) continue
    const { plugin, phase, p90 } = entry
    if (typeof plugin !== 'string' || typeof phase !== 'string') continue
    if (typeof p90 !== 'number' || !Number.isFinite(p90) || p90 < 0) continue
    const observed = current.get(`${plugin}\u0000${phase}`)
    if (observed === undefined) continue
    if (observed > p90 * 1.5 && observed > p90 + 5) {
      regressions.push(`${plugin}/${phase}: p90 ${observed.toFixed(2)} ms vs baseline ${p90.toFixed(2)} ms`)
    }
  }
  return regressions
}

/**
 * Write the two artefacts of a run.
 *
 * The JSON file is the machine gate; the Markdown file is the human table. The
 * caller supplies the base path so the default stays a run-specific file rather
 * than overwriting the last one.
 * @param summary - the aggregate.
 * @param config - the run's configuration.
 * @param basePath - the path without an extension; defaults to `data/load-omlx-<ISO>`.
 * @returns the two written paths.
 */
export async function writeReport(
  summary: LoadSummary,
  config: LoadConfig,
  basePath?: string,
): Promise<{ json: string; markdown: string }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const base = basePath ?? `data/load-omlx-${stamp}`
  const jsonPath = `${base}.json`
  const markdownPath = `${base}.md`
  const commit = resolveCommit()
  const run: RunMetadata = {
    generatedAt: new Date().toISOString(),
    model: config.model,
    baseUrl: config.baseUrl,
    concurrency: config.concurrency,
    requestedDurationMs: config.durationMs,
    minRequests: config.minRequests,
    ...(config.maxRequests !== undefined ? { maxRequests: config.maxRequests } : {}),
    // Deliberately fixed: a stable prompt keeps cache effects constant here.
    // Recorded so this run is not compared against one with varied prompts.
    promptMode: 'fixed',
    ...(commit !== undefined ? { commit } : {}),
  }
  await mkdir(dirname(jsonPath), { recursive: true })
  await writeFile(jsonPath, `${JSON.stringify({ ...summary, run }, null, 2)}\n`, 'utf8')
  await writeFile(markdownPath, renderMarkdown(summary, config), 'utf8')
  return { json: jsonPath, markdown: markdownPath }
}

/** The short commit the run was taken at, or `undefined` outside a checkout. */
function resolveCommit(): string | undefined {
  if (process.env.GIT_COMMIT !== undefined && process.env.GIT_COMMIT.length > 0) {
    return process.env.GIT_COMMIT
  }
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * Render the one-screen console summary a run prints.
 *
 * The slowest five rows by p90 are the answer to "which plugin is the
 * bottleneck"; the rest is the health line a reviewer checks first.
 * @param summary - the aggregate.
 * @returns the summary text, without a trailing newline.
 */
export function renderConsoleSummary(summary: LoadSummary): string {
  const slowest = [...summary.phases]
    .sort((left, right) => right.p90 - left.p90)
    .slice(0, 5)
    .map(row => `${row.plugin}/${row.phase} ${row.p90.toFixed(2)} ms`)
  return [
    `load: ${summary.completed}/${summary.requests} completed, ${summary.failed} failed, `
    + `${(summary.cleanRate * 100).toFixed(1)}% clean, ${summary.throughputPerSec.toFixed(2)} req/s`,
    `latency: p50 ${summary.requestLatency.p50.toFixed(2)} ms, p90 ${summary.requestLatency.p90.toFixed(2)} ms, `
    + `p99 ${summary.requestLatency.p99.toFixed(2)} ms, max ${summary.requestLatency.max.toFixed(2)} ms`,
    `heap delta: ${(summary.heapDeltaBytes / (1024 * 1024)).toFixed(1)} MiB`,
    `slowest phases by p90: ${slowest.length === 0 ? 'none' : slowest.join(', ')}`,
  ].join('\n')
}

/** Truncate an error string to the harness's cap. */
function truncate(text: string, limit: number = MAX_ERROR_TEXT): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** Turn any thrown value into a short, name-preserving message. */
function describeError(error: unknown): string {
  if (error instanceof Error) return truncate(`${error.name}: ${error.message}`)
  return truncate(String(error))
}

/** Read `usage.total_tokens` from a payload, or 0 when it is absent or invalid. */
function totalTokensOf(payload: WirePayload): number {
  const total = payload.usage?.total_tokens
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0
}

/** The result of one HTTP exchange. */
type TurnResult =
  | { readonly status: 'failed'; readonly ms: number; readonly message: string }
  | {
    readonly status: 'ok'
    readonly ms: number
    readonly assistant: string | undefined
    readonly totalTokens: number
    readonly validation: readonly string[]
  }

/** Validate a non-streaming completion body. */
function validateCompletion(payload: WirePayload): {
  assistant: string | undefined
  totalTokens: number
  validation: string[]
} {
  const validation: string[] = []
  const choice = payload.choices?.[0]
  const content = choice?.message?.content
  const assistant = typeof content === 'string' && content.length > 0 ? content : undefined
  if (assistant === undefined) validation.push('choices[0].message.content is empty')
  if (typeof choice?.finish_reason !== 'string') validation.push('choices[0].finish_reason is not a string')
  const totalTokens = totalTokensOf(payload)
  if (totalTokens === 0) validation.push('usage.total_tokens is missing or not positive')
  return { assistant, totalTokens, validation }
}

/**
 * Drive one conversation turn over HTTP.
 *
 * A streaming worker parses the SSE with `eventsource-parser`'s `createParser`,
 * through the provider package's oracle wrapper; a non-streaming worker reads
 * the single JSON body. Both measure send → final byte.
 */
async function sendTurn(
  config: LoadConfig,
  streaming: boolean,
  history: readonly WireMessage[],
  signal: AbortSignal | undefined,
): Promise<TurnResult> {
  const startedAt = performance.now()
  const requestId = randomUUID()
  const timeout = AbortSignal.timeout(60_000)
  const composed = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
  const url = `${config.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
        'x-request-id': requestId,
        accept: streaming ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify({
        model: config.model,
        messages: history,
        ...(streaming ? { stream: true } : {}),
      }),
      signal: composed,
    })
  } catch (error) {
    return {
      status: 'failed',
      ms: performance.now() - startedAt,
      message: truncate(`[${requestId}] ${describeError(error)}`),
    }
  }

  if (response.status !== 200) {
    let detail = ''
    try {
      detail = truncate((await response.text()).trim())
    } catch {
      detail = ''
    }
    return {
      status: 'failed',
      ms: performance.now() - startedAt,
      message: truncate(`[${requestId}] http ${response.status}${detail.length > 0 ? `: ${detail}` : ''}`),
    }
  }

  try {
    if (!streaming) {
      const text = await response.text()
      const ms = performance.now() - startedAt
      let payload: WirePayload
      try {
        payload = JSON.parse(text) as WirePayload
      } catch {
        return {
          status: 'ok',
          ms,
          assistant: undefined,
          totalTokens: 0,
          validation: ['the response body is not JSON'],
        }
      }
      return { status: 'ok', ms, ...validateCompletion(payload) }
    }
    return await readStream(response, startedAt)
  } catch (error) {
    return { status: 'failed', ms: performance.now() - startedAt, message: describeError(error) }
  }
}

/** Read and validate an SSE completion body. */
async function readStream(response: Response, startedAt: number): Promise<TurnResult> {
  const body = response.body
  if (body === null) {
    return {
      status: 'ok',
      ms: performance.now() - startedAt,
      assistant: undefined,
      totalTokens: 0,
      validation: ['the response carried no body'],
    }
  }
  const parser = createOracleParser()
  const decoder = new TextDecoder()
  let content = ''
  let finishReason: string | undefined
  let totalTokens = 0
  let sawDone = false
  let streamError: string | undefined

  const ingest = (events: readonly SSEEvent[]): void => {
    for (const event of events) {
      const data = event.data.trim()
      if (data === '[DONE]') {
        sawDone = true
        continue
      }
      if (data.length === 0) continue
      let payload: WirePayload
      try {
        payload = JSON.parse(data) as WirePayload
      } catch {
        streamError = 'a malformed SSE frame arrived'
        continue
      }
      const choice = payload.choices?.[0]
      const delta = choice?.delta?.content
      if (typeof delta === 'string' && delta.length > 0) content += delta
      if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
      const frameTotal = totalTokensOf(payload)
      if (frameTotal > 0) totalTokens = frameTotal
      if (payload.error !== undefined) {
        streamError = typeof payload.error.message === 'string'
          ? payload.error.message
          : 'the stream carried an error frame'
      }
    }
  }

  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined) ingest(parser.push(decoder.decode(value, { stream: true })))
    }
  } finally {
    reader.releaseLock()
  }
  ingest(parser.push(decoder.decode()))
  ingest(parser.end())

  const ms = performance.now() - startedAt
  const validation: string[] = []
  if (content.length === 0) validation.push('the stream carried no text delta')
  if (finishReason === undefined) validation.push('the stream carried no finish frame')
  if (totalTokens === 0) validation.push('usage.total_tokens is missing or not positive')
  if (!sawDone) validation.push('the stream did not end with [DONE]')
  if (streamError !== undefined) validation.push(truncate(streamError))
  return {
    status: 'ok',
    ms,
    assistant: content.length > 0 ? content : undefined,
    totalTokens,
    validation,
  }
}

/**
 * Run the load.
 *
 * `concurrency` workers each drive conversations of 2–4 turns; a worker's
 * parity decides whether it streams. Workers stop starting new requests when
 * `durationMs` has elapsed, when `maxRequests` requests have started, or when
 * the caller's signal aborts — in-flight requests are always allowed to finish,
 * so `completed + failed === requests` holds for every run.
 * @param config - the run configuration.
 * @param aggregator - the sink for spans made through the gateway's `spanSink`.
 * @param options - an optional external abort signal.
 * @returns the run's counters and deduplicated error strings.
 */
export async function runLoad(
  config: LoadConfig,
  aggregator: PhaseAggregator,
  options: { signal?: AbortSignal } = {},
): Promise<LoadResult> {
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1) {
    throw new Error(`aifudogs: load concurrency must be a positive integer, got ${String(config.concurrency)}`)
  }
  if (!Number.isFinite(config.durationMs) || config.durationMs < 0) {
    throw new Error(`aifudogs: load durationMs must be a non-negative number, got ${String(config.durationMs)}`)
  }
  if (
    config.maxRequests !== undefined
    && (!Number.isInteger(config.maxRequests) || config.maxRequests < 0)
  ) {
    throw new Error(`aifudogs: maxRequests must be a non-negative integer, got ${String(config.maxRequests)}`)
  }

  const prompt = config.prompt ?? DEFAULT_PROMPT
  const deadline = Date.now() + config.durationMs
  const errors = new Set<string>()
  let started = 0
  let completed = 0
  let failed = 0
  let validationFailures = 0

  const addError = (message: string): void => {
    if (errors.size >= MAX_ERRORS) return
    errors.add(truncate(message))
  }
  const reachedLimit = (): boolean => config.maxRequests !== undefined && started >= config.maxRequests
  const shouldStop = (): boolean =>
    Date.now() >= deadline || reachedLimit() || options.signal?.aborted === true

  const worker = async (index: number): Promise<void> => {
    const streaming = index % 2 === 1
    let conversation = 0
    while (!shouldStop()) {
      const turns = 2 + ((index + conversation) % 3)
      let history: WireMessage[] = []
      for (let turn = 0; turn < turns; turn += 1) {
        if (shouldStop()) return
        started += 1
        const nextHistory: WireMessage[] = [...history, { role: 'user', content: prompt }]
        const result = await sendTurn(config, streaming, nextHistory, options.signal)
        if (result.status === 'failed') {
          failed += 1
          addError(result.message)
          aggregator.recordRequest(result.ms, 'failed')
          continue
        }
        completed += 1
        const invalid = result.validation.length > 0
        if (invalid) {
          validationFailures += 1
          for (const message of result.validation) addError(message)
        }
        aggregator.recordUsage({ totalTokens: result.totalTokens, estimated: false })
        aggregator.recordRequest(result.ms, invalid ? 'validation' : 'completed')
        history = result.assistant === undefined
          ? nextHistory
          : [...nextHistory, { role: 'assistant', content: result.assistant }]
      }
      conversation += 1
    }
  }

  await Promise.all(Array.from({ length: config.concurrency }, (_, index) => worker(index)))

  return {
    requests: started,
    completed,
    failed,
    validationFailures,
    errors: [...errors],
  }
}
