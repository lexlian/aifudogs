// SPDX-License-Identifier: Apache-2.0
/**
 * Shared types for the performance traffic utility and its mock upstreams.
 *
 * The utility drives a real gateway over HTTP. An `UpstreamHandle` is the mock
 * model server that gateway dispatches to; it is deliberately narrow so both
 * `llmsim` and the zero-dependency inline stub can satisfy it.
 */

/** The two mock-upstream implementations. */
export type UpstreamKind = 'llmsim' | 'inline'

/** Aggregate counters an upstream can report as an independent oracle. */
export interface UpstreamStats {
  readonly requests: number
  readonly promptTokens: number
  readonly completionTokens: number
  readonly totalTokens: number
  readonly errors: number
}

/** Options applied when an upstream server starts. */
export interface UpstreamStartOptions {
  /** Latency profile for non-scenario traffic (`instant`, `fast`, `gpt5`, ...). */
  readonly latency?: string
  /** Target response length in tokens. */
  readonly targetTokens?: number
  /** Error rates for the opt-in error mix. */
  readonly errorRates?: {
    readonly rateLimit?: number
    readonly serverError?: number
    readonly timeout?: number
  }
  /** Directory of scenario JSON files (llmsim only). */
  readonly scenariosPath?: string
  /** Emit malformed/hostile SSE frames (inline stub only). */
  readonly malformed?: boolean
  /**
   * Opt-in budget signals (inline stub only). Lets the perf driver exercise
   * the budget phase without a live gateway. Disabled entirely when absent.
   */
  readonly budgetSignals?: {
    /** Number of `scope=budget-tag/<id>; remaining=<n>; window=<start>` warning entries. */
    readonly warnings?: number
    /** Emit a structured refusal: 402 `budget_exceeded` or 429 `rate_limited`. */
    readonly refusal?: 'budget_exceeded' | 'rate_limited'
    /** Serve this many ordinary calls before signals start (default 0). */
    readonly afterCalls?: number
  }
}

/** A running mock upstream. */
export interface UpstreamHandle {
  readonly kind: UpstreamKind
  /** Package/tool version, recorded in reports. */
  readonly version: string
  /** Base URL the gateway's OpenAI-compatible provider must use. */
  readonly openaiBaseUrl: string
  /** Upstream model id the gateway target should request. */
  readonly upstreamModel: string
  /** Text appended to the first user message to select a scenario. */
  markerFor(scenario: string, options?: { seed?: number; speed?: number }): string
  /** Aggregate upstream counters, or zeroed counters when unsupported. */
  stats(): UpstreamStats
  /** Stop the server; idempotent. */
  close(): Promise<void>
}

/** Constructor for one upstream implementation. */
export interface UpstreamFactory {
  readonly kind: UpstreamKind
  /** Whether this implementation can start in the current environment. */
  available(): boolean
  start(options?: UpstreamStartOptions): Promise<UpstreamHandle>
}
