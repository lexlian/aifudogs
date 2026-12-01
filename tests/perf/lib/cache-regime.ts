// SPDX-License-Identifier: Apache-2.0
/**
 * The cache-regime gate (D-PERF-3).
 *
 * The driver **verifies** the regime it declared instead of assuming it. A run
 * whose observation contradicts its declaration is a failed run: a green load
 * test that quietly measured the cache would report the cache's throughput as
 * the gateway's capacity.
 *
 * The expectations come from the **plan**, not from a guess: the planner counts
 * how many requests repeat an earlier one byte-for-byte (the L1 hits a working
 * cache would produce) and how many distinct stable prefixes it carries. The
 * driver compares the observation against those counts.
 *
 * Two honest limits the gate must respect:
 *
 * 1. `bypass` is not `miss`. A request carrying tools, a `temperature > 0` or
 *    a guardrail termination never reaches the store
 *    (`packages/cache/src/policy.ts:105-115`), so the `agent` scenario
 *    legitimately bypasses. A bypass is counted and reported, not failed.
 * 2. With `--prefix-shape none` there is no stable prefix at all, so the L0
 *    layer is inert and there is nothing to bust. The L0 claim is asserted
 *    only when a prefix region exists.
 *
 * No response headers at all is **absence of evidence**, not a violation: an
 * older gateway, or a route without `X-Gateway-Cache`, cannot verify anything.
 * The report says the observation was empty; the gate does not fail on it.
 */

import type { TrafficPlan } from './scenarios.ts'

/** What a run observed on the wire. */
export interface RegimeObservation {
  /** Responses whose `X-Gateway-Cache` was `hit` (L1 served the answer). */
  readonly hits: number
  /** Responses whose `X-Gateway-Cache` was `miss`. */
  readonly misses: number
  /** Responses whose `X-Gateway-Cache` was `bypass`. */
  readonly bypasses: number
  /** Responses whose `X-Gateway-Cache` was `off`. */
  readonly off: number
  /** The distinct L0 prefix hashes observed. */
  readonly distinctPrefixes: number
  /** How many calls the run actually executed. */
  readonly calls: number
}

/** A regime violation, in the CLI's error shape. */
export interface RegimeViolation {
  readonly code: 'cache_regime_violated'
  readonly message: string
  readonly retryable: false
}

/**
 * Compare what a run observed against what its plan declared (D-PERF-3).
 * @param plan - the plan the run executed.
 * @param observed - what the run observed on the wire.
 * @returns the violation, or undefined when the observation matches.
 */
export function verifyCacheRegime(
  plan: TrafficPlan,
  observed: RegimeObservation,
): RegimeViolation | undefined {
  const calls = observed.calls
  if (calls === 0) return undefined
  const total = observed.hits + observed.misses + observed.bypasses + observed.off
  if (total === 0) return undefined

  // The expectation is per *plan*, but a run may execute fewer calls than the
  // plan holds (a deadline or a budget stop). Scale it so a short run is not
  // judged against a full plan's numbers.
  const executed = plan.calls.length === 0 ? 0 : calls / plan.calls.length
  const expectedHits = Math.round(plan.expectedCacheHits * executed)
  const hitTolerance = Math.max(1, Math.round(expectedHits * 0.15))

  if (Math.abs(observed.hits - expectedHits) > hitTolerance) {
    return {
      code: 'cache_regime_violated',
      message:
        `the ${plan.cacheRegime} regime expected about ${expectedHits} L1 hits `
        + `from the plan but ${observed.hits} of ${calls} responses were hits`,
      retryable: false,
    }
  }

  const expectedPrefixes = plan.expectedDistinctPrefixes
  if (expectedPrefixes !== undefined && observed.distinctPrefixes > 0) {
    const expectedScaled = Math.round(expectedPrefixes * executed)
    const tolerance = Math.max(1, Math.round(expectedScaled * 0.15))
    if (Math.abs(observed.distinctPrefixes - expectedScaled) > tolerance) {
      return {
        code: 'cache_regime_violated',
        message:
          `the ${plan.cacheRegime} regime with a ${plan.prefixShape} prefix expected `
          + `about ${expectedScaled} distinct L0 prefixes but ${observed.distinctPrefixes} were observed`,
        retryable: false,
      }
    }
  }
  return undefined
}

/**
 * Parse the L0 prefix hash out of `X-Gateway-Cache-Plan` (D-PERF-3).
 *
 * The header is `prefix=<12 hex>;stable=<n>;bp=<n>;eligible=<bool>` (rendered
 * by `packages/plugin/src/facts.ts:349-352`). Only the prefix identity
 * is needed here: it is what proves two requests could not share a
 * provider-side cache entry.
 * @param header - the raw header value, or null.
 * @returns the prefix hash, or undefined when the header is absent or `none`.
 */
export function parseCachePrefix(header: string | null): string | undefined {
  if (header === null || header === 'none') return undefined
  const match = /(?:^|;)prefix=([0-9a-f]{12})/.exec(header)
  return match?.[1]
}

/**
 * Classify a `X-Gateway-Cache` header into an observation field.
 *
 * `bypass` and `off` are counted apart from `miss`: a bypass means a
 * never-cache rule fired and the store was never consulted; `off` means the
 * layer is disabled. Neither is a miss (D-PERF-3).
 * @param state - the header value.
 * @returns the field name.
 */
export function cacheStateField(state: string): keyof Pick<
  RegimeObservation, 'hits' | 'misses' | 'bypasses' | 'off'
> | undefined {
  if (state === 'hit') return 'hits'
  if (state === 'miss') return 'misses'
  if (state === 'bypass') return 'bypasses'
  if (state === 'off') return 'off'
  return undefined
}
