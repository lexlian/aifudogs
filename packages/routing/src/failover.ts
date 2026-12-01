// SPDX-License-Identifier: Apache-2.0
/**
 * Execute ordered route candidates without replaying a committed stream.
 *
 * The list is the registry's answer to a model address: a virtual model's ring,
 * or a provider pin of one. This module never reorders it — health and cooldown
 * are filters applied before the walk — and {@link FailoverOptions.maxAttempts}
 * only bounds how far down it walks.
 */

import type { RouteDecision, StreamChunk, TokenUsage, UsageAttempt } from '@aifudogs/gateway-core'
import { classifyFailure, nextHop } from './failures.ts'

/** One attempted pair, as the ledger and the audit trail record it. */
export interface FailoverAttempt extends UsageAttempt {
  /** The usage block the attempt produced, when the provider sent one. */
  readonly usage?: TokenUsage
}

/** How one failover walk is bounded and observed. */
export interface FailoverOptions {
  /** The caller's abort signal; an aborted walk rethrows instead of moving on. */
  readonly signal?: AbortSignal
  /** A 429 may move only when every remaining candidate is unhealthy. */
  readonly isHealthy?: (candidate: RouteDecision) => boolean
  /** Called before a candidate is attempted, with its position in the walk. */
  readonly onCandidate?: (candidate: RouteDecision, index: number) => void
  /** Called once per finished attempt, successful or not. */
  readonly onAttempt?: (attempt: FailoverAttempt) => void
  /**
   * The most distinct candidate pairs this walk may attempt.
   *
   * It truncates the walk: the first `maxAttempts` candidates of the list, in
   * order. It does not reorder, dedupe or skip, and it bounds distinct-provider
   * attempts, not retries inside one pair — D67 owns those, and the retry
   * scheduler sits inside each candidate's source.
   *
   * Absent means every candidate, which is the behaviour existing callers keep.
   * A value that cannot name a positive count (`0`, a negative number, a
   * non-integer) is also treated as absent: a malformed cap must not turn a
   * resolvable request into "no route candidates available".
   */
  readonly maxAttempts?: number
}

/**
 * Metadata key the walk's attempts are installed under.
 *
 * This is core's binding, not a second literal: the composition root writes
 * through this name, HTTP reads through core's `attemptsOf`, and the ledger
 * derives its hop count from the same typed shape. Re-exported here so every
 * existing `@aifudogs/gateway-routing` importer keeps working unchanged.
 */
export { FAILOVER_ATTEMPTS } from '@aifudogs/gateway-core'

/**
 * The candidates a walk may attempt, in the order they were given.
 * @param candidates - the ordered candidate list.
 * @param maxAttempts - the declared cap, when any.
 * @returns the first `maxAttempts` candidates, or all of them when the cap is
 * absent or cannot name a positive count.
 */
function walkOf(candidates: readonly RouteDecision[], maxAttempts: number | undefined): readonly RouteDecision[] {
  if (maxAttempts === undefined || !Number.isInteger(maxAttempts) || maxAttempts < 1) return candidates
  return candidates.slice(0, maxAttempts)
}

/**
 * Walk candidates in order. The source is invoked lazily for each candidate,
 * which keeps route selection compatible with streaming dispatch.
 *
 * A failure only moves to the next candidate **before the first emitted
 * chunk**; after that the candidate is committed and the error is rethrown
 * The attempt record is written for every candidate, whether it finished
 * or failed, so the ledger can name the served pair.
 * @param candidates - the ordered pairs to attempt, first choice first.
 * @param source - the provider call; invoked at most once per attempted pair.
 * @param options - the abort signal, hooks, and the walk cap.
 * @returns the chunks of the first candidate that completes.
 * @throws the last candidate's error when every attempted pair fails, and
 * `Error` when there is no candidate to attempt.
 */
export async function* failoverDispatch(
  candidates: readonly RouteDecision[],
  source: (candidate: RouteDecision, index: number) => AsyncIterable<StreamChunk>,
  options: FailoverOptions = {},
): AsyncGenerator<StreamChunk> {
  const walk = walkOf(candidates, options.maxAttempts)
  for (let index = 0; index < walk.length; index += 1) {
    const candidate = walk[index]!
    options.onCandidate?.(candidate, index)
    let emitted = false
    let usage: TokenUsage | undefined
    try {
      for await (const chunk of source(candidate, index)) {
        emitted = true
        if (chunk.type === 'usage') usage = chunk.usage
        yield chunk
      }
      options.onAttempt?.({ model: candidate.model, provider: candidate.provider ?? 'unknown', outcome: 'ok', ...(usage === undefined ? {} : { usage }) })
      return
    } catch (error) {
      const decision = classifyFailure(error)
      // The remaining window is what the cap still allows, not the tail of the
      // full list: a failure on the last permitted candidate has nowhere to go.
      const remaining = walk.slice(index + 1)
      const healthyAlternative = remaining.some(item => options.isHealthy?.(item) ?? true)
      // A chunk already emitted commits this candidate, so there is nothing
      // left to move to; `nextHop` then gives up and the error is rethrown.
      const hop = nextHop(decision, emitted ? 0 : remaining.length, healthyAlternative)
      options.onAttempt?.({
        model: candidate.model,
        provider: candidate.provider ?? 'unknown',
        outcome: options.signal?.aborted === true ? 'cancelled' : 'error',
        ...(usage === undefined ? {} : { usage }),
        errorCode: decision.failureClass,
      })
      if (hop !== 'failover' || options.signal?.aborted === true) throw error
    }
  }
  throw new Error('no route candidates available')
}
