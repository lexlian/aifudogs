// SPDX-License-Identifier: Apache-2.0
/**
 * Rendering for the perf utility's two output modes.
 *
 * `renderEnvelope` is the machine contract: exactly one JSON document with a
 * fixed shape, emitted on stdout. `renderMarkdown` is the human table. Both
 * sort every collection so a given result always renders byte-for-byte the
 * same way.
 */

import type { UpstreamFallback } from './upstream.ts'
import type { UpstreamKind } from './types.ts'
import type { BudgetRefusal, BudgetWarning } from './budget-signal.ts'

export interface CallOutcome {
  id: string
  scenario: string
  session: string
  method: string
  path: string
  status: number
  ok: boolean
  latencyMs: number
  ttftMs?: number
  itlMs?: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  finishReason?: string
  wireValid: boolean
  error?: string
  /** Warning headers the gateway emitted before this response body. */
  budgetWarnings?: readonly BudgetWarning[]
  /** A 402/429 budget refusal parsed from the error envelope. */
  budgetRefusal?: BudgetRefusal
  /** True for a dry-run entry: no request was sent. */
  planned?: boolean
  stream?: boolean
  tags?: Record<string, string>
  /**
   * The gateway's L1 verdict for this response: `hit`, `miss`, `bypass` or
   * `off` (D-PERF-3).
   *
   * Read from `X-Gateway-Cache`, which the chat route sets. `bypass` is not
   * `miss` — it means a never-cache rule fired (tools, `temperature > 0`, a
   * guardrail termination), so the store was never consulted.
   */
  cacheState?: string
  /**
   * The L0 prefix identity for this response (D-PERF-3).
   *
   * Read from `X-Gateway-Cache-Plan` (`prefix=<12 hex>`). Two requests with
   * different prefix hashes cannot share a provider-side prefix cache entry.
   */
  cachePrefix?: string
}

export interface Percentiles {
  count: number
  p50: number
  p90: number
  p99: number
  max: number
}

/** The cache state a run observed on the wire (D-PERF-3). */
export interface CacheObservation {
  /** Responses whose `X-Gateway-Cache` was `hit` (L1 served the answer). */
  readonly hits: number
  /** Responses whose `X-Gateway-Cache` was `miss` (the store was consulted). */
  readonly misses: number
  /** Responses whose `X-Gateway-Cache` was `bypass` (a never-cache rule fired). */
  readonly bypasses: number
  /** Responses whose `X-Gateway-Cache` was `off` (the layer is disabled). */
  readonly off: number
  /** Distinct L0 prefix hashes observed. */
  readonly distinctPrefixes: number
  /**
   * The provider's own cache-read tokens, when the upstream reported them.
   *
   * `null` means the upstream does not report them (the inline stub does not),
   * which is not the same as zero.
   */
  readonly providerCachedTokens: number | null
}

export interface Summary {
  calls: number
  completed: number
  failed: number
  validationFailures: number
  cleanRate: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
  estimatedUsd: number
  throughputPerSec: number
  /** Budget facts observed on the wire, independent of the clean-rate gate. */
  budgetWarnings: number
  budgetRefusals: number
  budget402: number
  budget429: number
  /** L1 hits observed on the wire (D-PERF-3). */
  cacheHits: number
  /** L1 misses observed on the wire (D-PERF-3). */
  cacheMisses: number
  /** L1 bypasses observed on the wire (D-PERF-3). */
  cacheBypasses: number
  /** Responses where the L1 layer was disabled (D-PERF-3). */
  cacheOff: number
  /** Distinct L0 prefix hashes observed (D-PERF-3). */
  distinctPrefixes: number
  /** The provider's cache-read tokens, or `null` when unreported (D-PERF-3). */
  providerCachedTokens: number | null
  latency: Percentiles
  ttft: Percentiles
  itl: Percentiles
  stopReason?: string
}

export interface PhaseStat {
  phase: string
  count: number
  meanMs: number
  p50: number
  p90: number
  p99: number
}

export interface RunError {
  code: string
  message: string
  retryable: boolean
}

export interface RunResult {
  scenario: string
  seed: number
  durationMs: number
  upstreamKind: UpstreamKind | 'none'
  upstreamVersion: string
  fallback?: UpstreamFallback
  ok: boolean
  summary: Summary
  perCall?: CallOutcome[]
  phases?: PhaseStat[]
  error?: RunError
  next?: string[]
  /** The declared cache regime (D-PERF-1). */
  cacheRegime?: string
  /** The declared prefix shape (D-PERF-1). */
  prefixShape?: string
  /** The declared repeat rate, for the `mixed` regime (D-PERF-1). */
  cacheRepeatRate?: number
  /** How many corpus entries the plan drew on (D-PERF-2). */
  corpusSize?: number
  /** The corpus file the plan read, when one was supplied (D-PERF-2). */
  corpusPath?: string
}

export interface Envelope {
  schemaVersion: 1
  ok: boolean
  data: {
    scenario: string
    summary: Summary
    perCall?: CallOutcome[]
    phases?: PhaseStat[]
    fallback?: UpstreamFallback
  }
  meta: {
    seed: number
    durationMs: number
    upstreamKind: UpstreamKind | 'none'
    upstreamVersion: string
    cacheRegime?: string
    prefixShape?: string
    cacheRepeatRate?: number
    corpusSize?: number
    corpusPath?: string
  }
  error?: RunError
  next?: string[]
}

/** Sort a copy of a per-call collection by id, then session, for stable output. */
function sortedCalls(calls: readonly CallOutcome[]): CallOutcome[] {
  return calls
    .map(call => ({ ...call }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.session.localeCompare(b.session))
}

/** Percentiles from a bounded sample array (callers keep the array sorted). */
export function summariseSamples(samples: readonly number[]): Percentiles {
  const sorted = [...samples].sort((a, b) => a - b)
  if (sorted.length === 0) return { count: 0, p50: 0, p90: 0, p99: 0, max: 0 }
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0
  return {
    count: sorted.length,
    p50: at(0.5),
    p90: at(0.9),
    p99: at(0.99),
    max: sorted.at(-1) ?? 0,
  }
}

/** Build the exact machine envelope from a run result. */
export function renderEnvelope(result: RunResult): Envelope {
  const data: Envelope['data'] = {
    scenario: result.scenario,
    summary: result.summary,
  }
  if (result.perCall !== undefined) data.perCall = sortedCalls(result.perCall)
  if (result.phases !== undefined) {
    data.phases = [...result.phases]
      .map(phase => ({ ...phase }))
      .sort((a, b) => a.phase.localeCompare(b.phase))
  }
  if (result.fallback !== undefined) data.fallback = result.fallback

  const envelope: Envelope = {
    schemaVersion: 1,
    ok: result.ok,
    data,
    meta: {
      seed: result.seed,
      durationMs: result.durationMs,
      upstreamKind: result.upstreamKind,
      upstreamVersion: result.upstreamVersion,
      ...(result.cacheRegime !== undefined ? { cacheRegime: result.cacheRegime } : {}),
      ...(result.prefixShape !== undefined ? { prefixShape: result.prefixShape } : {}),
      ...(result.cacheRepeatRate !== undefined ? { cacheRepeatRate: result.cacheRepeatRate } : {}),
      ...(result.corpusSize !== undefined ? { corpusSize: result.corpusSize } : {}),
      ...(result.corpusPath !== undefined ? { corpusPath: result.corpusPath } : {}),
    },
  }
  if (result.error !== undefined) envelope.error = result.error
  if (result.next !== undefined) envelope.next = [...result.next].sort((a, b) => a.localeCompare(b))
  return envelope
}

function fmt(value: number, digits = 2): string {
  return value.toFixed(digits)
}

function percentileRow(label: string, stats: Percentiles): string {
  return `| ${label} | ${stats.count} | ${fmt(stats.p50)} | ${fmt(stats.p90)} | ${fmt(stats.p99)} | ${fmt(stats.max)} |`
}

/** Build a human-readable Markdown report (also usable as plain text). */
export function renderMarkdown(result: RunResult): string {
  const envelope = renderEnvelope(result)
  const { data, meta } = envelope
  const { summary } = data
  const lines: string[] = [
    '# perf-traffic report',
    '',
    '| Setting | Value |',
    '| --- | --- |',
    `| Scenario | ${data.scenario} |`,
    `| Seed | ${meta.seed} |`,
    `| Upstream | ${meta.upstreamKind} (${meta.upstreamVersion}) |`,
    `| Duration | ${fmt(meta.durationMs, 0)} ms |`,
    ...(meta.cacheRegime !== undefined ? [`| Cache regime | ${meta.cacheRegime} |`] : []),
    ...(meta.prefixShape !== undefined ? [`| Prefix shape | ${meta.prefixShape} |`] : []),
    ...(meta.cacheRepeatRate !== undefined
      ? [`| Repeat rate | ${fmt(meta.cacheRepeatRate * 100)}% |`]
      : []),
    ...(meta.corpusSize !== undefined ? [`| Corpus entries | ${meta.corpusSize} |`] : []),
    ...(meta.corpusPath !== undefined ? [`| Corpus | ${meta.corpusPath} |`] : []),
    ...(data.fallback !== undefined
      ? [`| Upstream fallback | ${data.fallback.from} → ${data.fallback.to}: ${data.fallback.reason} |`]
      : []),
    ...(summary.stopReason !== undefined ? [`| Stop reason | ${summary.stopReason} |`] : []),
    '',
    '## Summary',
    '',
    '| Metric | Value |',
    '| --- | ---: |',
    `| Calls | ${summary.calls} |`,
    `| Completed | ${summary.completed} |`,
    `| Failed | ${summary.failed} |`,
    `| Wire-validation failures | ${summary.validationFailures} |`,
    `| Clean rate | ${fmt(summary.cleanRate * 100)}% |`,
    `| Total tokens | ${summary.totalTokens} |`,
    `| Prompt tokens | ${summary.promptTokens} |`,
    `| Completion tokens | ${summary.completionTokens} |`,
    `| Estimated USD | ${fmt(summary.estimatedUsd, 4)} |`,
    `| Throughput | ${fmt(summary.throughputPerSec)} req/s |`,
    '',
  ]

  if (summary.budgetWarnings > 0 || summary.budgetRefusals > 0) {
    lines.push(
      '## Budget signals',
      '',
      '| Signal | Count |',
      '| --- | ---: |',
      `| Warnings | ${summary.budgetWarnings} |`,
      `| Refusals | ${summary.budgetRefusals} |`,
      `| 402 budget_exceeded | ${summary.budget402} |`,
      `| 429 rate_limited | ${summary.budget429} |`,
      '',
    )
  }

  // The cache state is always shown: a run whose cache behaviour is unknown
  // is not comparable with another (D-PERF-3).
  lines.push(
    '## Cache observation',
    '',
    '| Signal | Count |',
    '| --- | ---: |',
    `| L1 hits | ${summary.cacheHits} |`,
    `| L1 misses | ${summary.cacheMisses} |`,
    `| L1 bypasses | ${summary.cacheBypasses} |`,
    `| L1 off | ${summary.cacheOff} |`,
    `| Distinct L0 prefixes | ${summary.distinctPrefixes} |`,
    `| Provider cached tokens | ${summary.providerCachedTokens ?? 'not reported'} |`,
    '',
  )

  lines.push(
    '## Latency (ms)',
    '',
    '| Metric | count | p50 | p90 | p99 | max |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    percentileRow('E2E', summary.latency),
    percentileRow('TTFT', summary.ttft),
    percentileRow('ITL', summary.itl),
    '',
  )

  if (data.phases !== undefined && data.phases.length > 0) {
    lines.push(
      '## Phases',
      '',
      '| Phase | count | mean ms | p50 | p90 | p99 |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...data.phases.map(phase =>
        `| ${phase.phase} | ${phase.count} | ${fmt(phase.meanMs, 4)} | ${fmt(phase.p50)} | `
        + `${fmt(phase.p90)} | ${fmt(phase.p99)} |`),
      '',
    )
  }

  if (data.perCall !== undefined && data.perCall.length > 0) {
    lines.push(
      '## Calls (up to 20, sorted by id)',
      '',
      '| id | scenario | session | method | path | status | ms | TTFT | wire | cache |',
      '| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |',
      ...sortedCalls(data.perCall).slice(0, 20).map(call =>
        `| ${call.id} | ${call.scenario} | ${call.session} | ${call.method} | ${call.path} | `
        + `${call.status} | ${fmt(call.latencyMs)} | ${call.ttftMs === undefined ? '-' : fmt(call.ttftMs)} | `
        + `${call.wireValid ? 'ok' : 'FAIL'} | ${call.cacheState ?? '-'} |`),
      '',
    )
  }

  if (envelope.error !== undefined) {
    lines.push(
      '## Error',
      '',
      `- code: \`${envelope.error.code}\``,
      `- message: ${envelope.error.message}`,
      `- retryable: ${envelope.error.retryable}`,
      '',
    )
  }

  if (envelope.next !== undefined && envelope.next.length > 0) {
    lines.push('## Next', '', ...envelope.next.map(item => `- ${item}`), '')
  }

  return lines.join('\n')
}
