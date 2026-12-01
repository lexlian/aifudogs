// SPDX-License-Identifier: Apache-2.0
/**
 * equivalence gate. The two pre-refactor builders in `serve.ts` — the
 * plain `retrying` wrapper and the per-candidate builder inside
 * `dispatchWithFailover` — are transcribed here as the reference. The one
 * startup-built factory must produce option objects deep-equal to both over a
 * representative `retryConfig` matrix, including the failover-only
 * `enabled: false` and the route each `onRetry` callback attributes.
 *
 * Callbacks are compared by wiring (the `(event, route)` pair they forward),
 * not by function identity: each builder necessarily closes over a fresh
 * arrow function, but the observable behaviour is the forwarded pair.
 */

import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_RETRY_AFTER_MS, DEFAULT_RETRY_TOTAL_TIMEOUT_MS, retryPolicies } from '@aifudogs/gateway-routing'
import type { RetryDispatchOptions, RetryEvent } from '@aifudogs/gateway-routing'
import type { RouteDecision } from '@aifudogs/gateway-core'
import type { RetryConfig } from '../src/config.ts'
import { retryOptionsFactory } from '../src/serve.ts'

type Sink = (event: RetryEvent, route?: RouteDecision) => void

/** The earlier plain-wrapper builder (`request.route`, never `enabled: false`). */
function oldPlainOptions(
  settings: RetryConfig | undefined,
  signal: AbortSignal | undefined,
  route: RouteDecision | undefined,
  sink: Sink,
): RetryDispatchOptions {
  return {
    policies: retryPolicies({
      ...(settings?.attempts !== undefined ? { attempts: settings.attempts } : {}),
      ...(settings?.classes !== undefined ? { classes: settings.classes } : {}),
    }),
    totalTimeoutMs: settings?.totalTimeoutMs ?? DEFAULT_RETRY_TOTAL_TIMEOUT_MS,
    maxRetryAfterMs: settings?.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS,
    ...(signal !== undefined ? { signal } : {}),
    onRetry: event => sink(event, route),
  }
}

/** The earlier failover-candidate builder (`candidate`, plus `enabled: false`). */
function oldCandidateOptions(
  settings: RetryConfig | undefined,
  signal: AbortSignal | undefined,
  candidate: RouteDecision,
  sink: Sink,
): RetryDispatchOptions {
  return {
    ...(settings?.enabled === false ? { enabled: false } : {}),
    policies: retryPolicies({
      ...(settings?.attempts !== undefined ? { attempts: settings.attempts } : {}),
      ...(settings?.classes !== undefined ? { classes: settings.classes } : {}),
    }),
    totalTimeoutMs: settings?.totalTimeoutMs ?? DEFAULT_RETRY_TOTAL_TIMEOUT_MS,
    maxRetryAfterMs: settings?.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS,
    ...(signal !== undefined ? { signal } : {}),
    onRetry: event => sink(event, candidate),
  }
}

/** Drop only the callback, whose identity is compared by wiring below. */
function structural(options: RetryDispatchOptions): Omit<RetryDispatchOptions, 'onRetry'> {
  const { onRetry: _onRetry, ...rest } = options
  return rest
}

const route: RouteDecision = { model: 'served', provider: 'p1', targetId: 'p1:served' }
const candidate: RouteDecision = { model: 'served', provider: 'p2', targetId: 'p2:served' }
const event: RetryEvent = {
  failureClass: 'rate-limited',
  attempt: 2,
  delayMs: 250,
  status: 429,
  outcome: 'retry',
}

const matrix: ReadonlyArray<{ name: string; settings: RetryConfig | undefined }> = [
  { name: 'undefined (defaults)', settings: undefined },
  { name: 'enabled true', settings: { enabled: true } },
  { name: 'enabled false', settings: { enabled: false } },
  { name: 'attempts 0', settings: { attempts: 0 } },
  { name: 'attempts 1', settings: { attempts: 1 } },
  { name: 'attempts 7 with budgets', settings: { attempts: 7, totalTimeoutMs: 9_000, maxRetryAfterMs: 1_200 } },
  {
    name: 'per-class delay/backoff',
    settings: {
      classes: {
        'rate-limited': { attempts: 2, initialDelayMs: 50, maxDelayMs: 500, jitterRatio: 0.25 },
      },
    },
  },
  {
    name: 'mixed disabled + overrides',
    settings: {
      enabled: false,
      attempts: 3,
      totalTimeoutMs: 1_234,
      maxRetryAfterMs: 99,
      classes: {
        timeout: { attempts: 4, initialDelayMs: 10 },
        'local-loading': { maxDelayMs: 250, jitterRatio: 0 },
      },
    },
  },
  { name: 'jitter only', settings: { classes: { 'rate-limited': { jitterRatio: 1 } } } },
]

describe('retryOptionsFactory equivalence', () => {
  describe.each(matrix)('$name', ({ settings }) => {
    it.each([
      ['no signal', undefined],
      ['with signal', new AbortController().signal],
    ] as const)('matches both old builders — %s', (_label, signal) => {
      const newSink = vi.fn<Sink>()
      const oldSink = vi.fn<Sink>()
      const optionsFor = retryOptionsFactory(settings, newSink)

      const actualPlain = optionsFor(route, signal, false)
      const actualCandidate = optionsFor(candidate, signal, true)

      expect(structural(actualPlain)).toEqual(structural(oldPlainOptions(settings, signal, route, oldSink)))
      expect(structural(actualCandidate)).toEqual(structural(oldCandidateOptions(settings, signal, candidate, oldSink)))

      // Callback wiring: both forward the same (event, route) pair to their sink.
      actualPlain.onRetry?.(event)
      oldPlainOptions(settings, signal, route, oldSink).onRetry?.(event)
      actualCandidate.onRetry?.(event)
      oldCandidateOptions(settings, signal, candidate, oldSink).onRetry?.(event)
      expect(newSink.mock.calls).toEqual([
        [event, route],
        [event, candidate],
      ])
      expect(newSink.mock.calls).toEqual(oldSink.mock.calls)
    })
  })

  it('builds one policy table shared by the plain and candidate wrappers', () => {
    const optionsFor = retryOptionsFactory({ attempts: 3, classes: { timeout: { initialDelayMs: 25 } } }, () => {})
    const plain = optionsFor(route, undefined, false)
    const firstCandidate = optionsFor(candidate, undefined, true)
    const secondCandidate = optionsFor(candidate, undefined, true)
    expect(plain.policies).toBe(firstCandidate.policies)
    expect(firstCandidate.policies).toBe(secondCandidate.policies)
  })
})
