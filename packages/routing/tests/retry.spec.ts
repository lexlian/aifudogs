// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { retryDispatch, retryPolicies } from '../src/index.ts'
import type { RetryEvent } from '../src/index.ts'

/**
 * The retry executor (D67).
 *
 * The table says a 429 is a retry on the same candidate, never a failover.
 * These tests exercise the executor that makes that true — including the two
 * invariants that make retrying safe: it never re-sends a committed stream, and
 * it is bounded by both an attempt count and a wall-clock cap.
 */

/** A 429 as the provider adapter raises it. */
function rateLimited(retryAfterMs = 1): GatewayError {
  return new GatewayError('rate_limited', 'slow down', { class: 'rate-limited', status: 429, retryAfterMs })
}

/** A retry policy with millisecond delays, so the suite stays fast. */
function fastPolicies(attempts = 2) {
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

describe('the retry executor (D67)', () => {
  it('retries a 429 and returns the successful attempt', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      if (calls <= 2) throw rateLimited()
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: 'stop' }
    })()
    const chunks = await collect(retryDispatch(source, { policies: fastPolicies(2), maxRetryAfterMs: 10 }))
    expect(calls).toBe(3)
    expect(chunks.map(chunk => chunk.type)).toEqual(['text-delta', 'finish'])
  })

  it('gives up after the attempt budget and rethrows the 429', async () => {
    let calls = 0
    const events: RetryEvent[] = []
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      throw rateLimited()
    })()
    await expect(collect(retryDispatch(source, {
      policies: fastPolicies(2),
      maxRetryAfterMs: 10,
      onRetry: event => events.push(event),
    }))).rejects.toMatchObject({ code: 'rate_limited' })
    expect(calls).toBe(3)
    expect(events.at(-1)).toMatchObject({ outcome: 'exhausted' })
    expect(events.filter(event => event.outcome === 'retry')).toHaveLength(2)
  })

  it('never re-sends a stream that already committed a chunk', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      yield { type: 'text-delta', index: 0, text: 'partial' }
      throw rateLimited()
    })()
    await expect(collect(retryDispatch(source, { policies: fastPolicies(5), maxRetryAfterMs: 10 })))
      .rejects.toMatchObject({ code: 'rate_limited' })
    expect(calls).toBe(1)
  })

  it('does not retry a class whose action is failover', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      throw new GatewayError('upstream_error', 'boom', { class: 'server', status: 503 })
    })()
    await expect(collect(retryDispatch(source, { policies: fastPolicies(5) })))
      .rejects.toMatchObject({ code: 'upstream_error' })
    expect(calls).toBe(1)
  })

  it('stops at the wall-clock cap rather than parking the request', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      throw rateLimited(5_000)
    })()
    const policies = retryPolicies({
      attempts: 5,
      classes: { 'rate-limited': { attempts: 5, initialDelayMs: 5_000, maxDelayMs: 5_000, jitterRatio: 0 } },
    })
    await expect(collect(retryDispatch(source, {
      policies,
      maxRetryAfterMs: 5_000,
      totalTimeoutMs: 10,
    }))).rejects.toMatchObject({ code: 'rate_limited' })
    expect(calls).toBe(1)
  })

  it('passes through unchanged when disabled', async () => {
    let calls = 0
    const source = (): AsyncIterable<StreamChunk> => (async function* () {
      calls += 1
      throw rateLimited()
    })()
    await expect(collect(retryDispatch(source, { enabled: false }))).rejects.toMatchObject({ code: 'rate_limited' })
    expect(calls).toBe(1)
  })
})

describe('configurable retry policies (D67)', () => {
  it('applies a global attempt count while keeping the class delays', () => {
    const policies = retryPolicies({ attempts: 3 })
    expect(policies['rate-limited']).toMatchObject({ mode: 'normal', maxRetries: 3, backoff: { initialDelayMs: 500 } })
    expect(policies['local-loading']).toMatchObject({ maxRetries: 3, backoff: { initialDelayMs: 1_000 } })
  })

  it('lets a class override the global count', () => {
    const policies = retryPolicies({ attempts: 3, classes: { 'rate-limited': { attempts: 1 } } })
    expect(policies['rate-limited']).toMatchObject({ maxRetries: 1 })
    expect(policies['local-loading']).toMatchObject({ maxRetries: 3 })
  })
})
