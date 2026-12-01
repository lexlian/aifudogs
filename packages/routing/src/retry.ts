// SPDX-License-Identifier: Apache-2.0
/**
 * The retry executor (D67).
 *
 * The failure table says a 429 is a **retry**, not a failover. This module is
 * the piece that makes that true in the shipped path: it wraps the provider
 * dispatch and re-invokes it while the classification table says `retry`.
 *
 * Three invariants make the wrapper safe:
 *
 * 1. **Never retry after the first chunk.** A streamed response is committed
 *    the moment a `text-delta` reaches the client; re-sending it would duplicate
 *    content. The retry decision is only available before any yield.
 * 2. **A 429 never fails over.** `shouldFailover()` is false for `rate-limited`,
 *    so an exhausted budget returns the 429 to the caller, with the provider's
 *    last `Retry-After` intact.
 * 3. **The budget is bounded twice** — by the class's attempt count and by a
 *    wall-clock cap — so a provider that asks for a two-minute pause cannot
 *    park a socket. The cap is configuration (D67).
 */

import type { StreamChunk } from '@aifudogs/gateway-core'
import type { UpstreamFailureClass } from '@aifudogs/gateway-provider'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { classifyFailure, nextRetryDelay } from './failures.ts'

/** What happened on one retry decision, for the metric and the log. */
export interface RetryEvent {
  /** The failure class that triggered the decision. */
  readonly failureClass: UpstreamFailureClass
  /** The retry number (1-based); `0` when the failure was not retryable. */
  readonly attempt: number
  /** The delay before the next attempt, in milliseconds. */
  readonly delayMs: number
  /** The provider's HTTP status, when one arrived. */
  readonly status?: number
  /** Provider-requested rate-limit delay, when supplied. */
  readonly retryAfterMs?: number
  /** What the executor did. */
  readonly outcome: 'retry' | 'exhausted' | 'gave-up'
}

/** The options the retry executor takes. */
export interface RetryDispatchOptions {
  /** `false` returns the source unchanged. Defaults to enabled. */
  readonly enabled?: boolean
  /** The per-class policies, after the deployment's tuning. */
  readonly policies?: Partial<Record<UpstreamFailureClass, RetryPolicyConfig>>
  /** The wall-clock budget across every attempt; defaults to 30 s. */
  readonly totalTimeoutMs?: number
  /** The largest provider `Retry-After` the executor will honour; defaults to 30 s. */
  readonly maxRetryAfterMs?: number
  /** The request's abort signal; a client hang-up ends the backoff. */
  readonly signal?: AbortSignal
  /** Receives every decision, including exhaustion and a give-up. */
  readonly onRetry?: (event: RetryEvent) => void | Promise<void>
}

/** The default wall-clock retry budget. */
export const DEFAULT_RETRY_TOTAL_TIMEOUT_MS = 30_000

/** The default cap on a provider's `Retry-After`. */
export const DEFAULT_MAX_RETRY_AFTER_MS = 30_000

/**
 * Wrap a dispatch so a retryable failure is retried before the stream commits.
 * @param source - a factory that starts one upstream attempt.
 * @param options - the budget, the policies, and the abort signal.
 * @returns the chunks of the attempt that succeeded, or the last failure.
 */
export async function* retryDispatch(
  source: () => AsyncIterable<StreamChunk>,
  options: RetryDispatchOptions = {},
): AsyncGenerator<StreamChunk> {
  if (options.enabled === false) {
    yield* source()
    return
  }
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_RETRY_TOTAL_TIMEOUT_MS
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
  const startedAt = performance.now()
  let attempts = 0

  for (;;) {
    let emitted = false
    try {
      for await (const chunk of source()) {
        emitted = true
        yield chunk
      }
      return
    } catch (error) {
      // A committed stream and a cancelled request are never retried: the
      // first would duplicate content, the second has no client to answer.
      if (emitted || options.signal?.aborted === true) throw error

      const decision = classifyFailure(error, options.policies)
      const status = decision.status
      // One event shape for every decision: the field set, the presence rules,
      // and the ordering are written once.
      const emit = async (outcome: RetryEvent['outcome'], delayMs: number): Promise<void> => {
        await options.onRetry?.({
          failureClass: decision.failureClass,
          attempt: attempts,
          delayMs,
          ...(status !== undefined ? { status } : {}),
          ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
          outcome,
        })
      }
      if (decision.action !== 'retry' || decision.policy === undefined || decision.policy.mode !== 'normal') {
        await emit('gave-up', 0)
        throw error
      }
      if (attempts >= decision.policy.maxRetries) {
        await emit('exhausted', 0)
        throw error
      }

      attempts += 1
      const delay = nextRetryDelay(decision, attempts)
      const capped = delay === undefined ? undefined : Math.min(delay, maxRetryAfterMs)
      if (capped === undefined || performance.now() - startedAt + capped > totalTimeoutMs) {
        await emit('exhausted', capped ?? 0)
        throw error
      }

      await emit('retry', Math.round(capped))
      await sleep(capped, options.signal)
    }
  }
}

/** Wait, unless the request is aborted first. */
async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
