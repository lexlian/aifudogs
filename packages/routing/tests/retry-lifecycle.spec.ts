// SPDX-License-Identifier: Apache-2.0
/**
 * The retry executor's lifecycle edges.
 *
 * `retry.spec.ts` proves the budget and the no-replay rule. This file pins what
 * happens to the retry *event* and to the backoff when the failure carries no
 * status, when the provider's `Retry-After` exceeds the configured cap, and
 * when the caller hangs up mid-backoff.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { retryDispatch, retryPolicies } from '../src/index.ts'
import type { RetryEvent } from '../src/index.ts'

/** A retry policy with millisecond delays, so the suite stays fast. */
function fastPolicies(attempts: number) {
  return retryPolicies({
    attempts,
    classes: { 'rate-limited': { attempts, initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
  })
}

/** Drain an iterable into an array. */
async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

describe('the retry executor lifecycle', () => {
  it('passes a disabled executor through when the source completes', async () => {
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      yield { type: 'finish', reason: 'stop' }
    })()

    expect(await collect(retryDispatch(source, { enabled: false }))).toEqual([
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('gives up without retrying when the caller already hung up', async () => {
    const controller = new AbortController()
    controller.abort('client')
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      throw new GatewayError('rate_limited', 'slow down', { class: 'rate-limited', status: 429 })
    })()

    await expect(collect(retryDispatch(source, { signal: controller.signal, policies: fastPolicies(5) })))
      .rejects.toMatchObject({ code: 'rate_limited' })
    expect(calls).toBe(1)
  })

  it('ends the backoff as soon as the caller hangs up, then takes the next attempt', async () => {
    const controller = new AbortController()
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      if (calls === 1) {
        throw new GatewayError('rate_limited', 'slow down', {
          class: 'rate-limited',
          status: 429,
          retryAfterMs: 5_000,
        })
      }
      yield { type: 'finish', reason: 'stop' }
    })()
    const events: RetryEvent[] = []

    const chunks = await collect(retryDispatch(source, {
      signal: controller.signal,
      maxRetryAfterMs: 5_000,
      totalTimeoutMs: 60_000,
      onRetry: (event) => {
        events.push(event)
        setTimeout(() => controller.abort('client'), 0)
      },
    }))

    expect(calls).toBe(2)
    expect(chunks).toEqual([{ type: 'finish', reason: 'stop' }])
    expect(events).toEqual([expect.objectContaining({ outcome: 'retry', delayMs: 5_000 })])
  })

  it('skips the wait when the retry callback already aborted the request', async () => {
    const controller = new AbortController()
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      if (calls === 1) {
        throw new GatewayError('rate_limited', 'slow down', {
          class: 'rate-limited',
          status: 429,
          retryAfterMs: 5_000,
        })
      }
      yield { type: 'finish', reason: 'stop' }
    })()

    const chunks = await collect(retryDispatch(source, {
      signal: controller.signal,
      maxRetryAfterMs: 5_000,
      totalTimeoutMs: 60_000,
      onRetry: () => controller.abort('client'),
    }))

    expect(calls).toBe(2)
    expect(chunks).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  it('records a retry event without a status when the error carried none', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      if (calls === 1) {
        throw new GatewayError('rate_limited', 'slow down', { class: 'rate-limited', retryAfterMs: 1 })
      }
      yield { type: 'finish', reason: 'stop' }
    })()
    const events: RetryEvent[] = []

    await collect(retryDispatch(source, {
      policies: fastPolicies(2),
      maxRetryAfterMs: 10,
      onRetry: (event) => {
        events.push(event)
      },
    }))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ outcome: 'retry', retryAfterMs: 1 })
    expect(events[0]).not.toHaveProperty('status')
  })

  it('records an exhausted event without a status when the budget runs out', async () => {
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      throw new GatewayError('rate_limited', 'slow down', { class: 'rate-limited' })
    })()
    const events: RetryEvent[] = []

    await expect(collect(retryDispatch(source, {
      policies: fastPolicies(1),
      maxRetryAfterMs: 10,
      onRetry: (event) => {
        events.push(event)
      },
    }))).rejects.toMatchObject({ code: 'rate_limited' })

    expect(events.at(-1)).toMatchObject({ outcome: 'exhausted', delayMs: 0 })
    expect(events.at(-1)).not.toHaveProperty('status')
  })

  it('caps a provider Retry-After at the configured maximum', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      if (calls === 1) {
        throw new GatewayError('rate_limited', 'slow down', {
          class: 'rate-limited',
          status: 429,
          retryAfterMs: 5_000,
        })
      }
      yield { type: 'finish', reason: 'stop' }
    })()
    const events: RetryEvent[] = []
    const policies = retryPolicies({
      attempts: 2,
      classes: { 'rate-limited': { attempts: 2, initialDelayMs: 10_000, maxDelayMs: 10_000, jitterRatio: 0 } },
    })

    await collect(retryDispatch(source, {
      policies,
      maxRetryAfterMs: 25,
      onRetry: (event) => {
        events.push(event)
      },
    }))

    expect(events[0]).toMatchObject({ outcome: 'retry', delayMs: 25, status: 429, retryAfterMs: 5_000 })
  })

  it('emits one event shape for every decision', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      if (calls === 1) {
        throw new GatewayError('rate_limited', 'slow down', {
          class: 'rate-limited',
          status: 429,
          retryAfterMs: 1,
        })
      }
      throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
    })()
    const events: RetryEvent[] = []

    await expect(collect(retryDispatch(source, {
      policies: fastPolicies(2),
      maxRetryAfterMs: 10,
      onRetry: (event) => {
        events.push(event)
      },
    }))).rejects.toMatchObject({ code: 'upstream_error' })

    expect(events).toEqual([
      { failureClass: 'rate-limited', attempt: 1, delayMs: 1, status: 429, retryAfterMs: 1, outcome: 'retry' },
      { failureClass: 'server', attempt: 1, delayMs: 0, status: 503, outcome: 'gave-up' },
    ])
  })
})
