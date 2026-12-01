// SPDX-License-Identifier: Apache-2.0
/**
 * The failover executor's edges.
 *
 * `failover.spec.ts` proves when a failure may move to the next candidate. This
 * file pins the walk cap (`maxAttempts`) and the attempt record itself: the
 * provider name a candidate may omit, the usage block an attempt may or may not
 * have produced, and the cancelled outcome an aborted caller sees.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { RouteDecision, StreamChunk } from '@aifudogs/gateway-core'
import { failoverDispatch } from '../src/index.ts'
import type { FailoverAttempt } from '../src/index.ts'

const candidates: RouteDecision[] = [
  { model: 'first', provider: 'one' },
  { model: 'second', provider: 'two' },
]

/** Drain an iterable into an array. */
async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

describe('the failover walk cap (model groups v2 §5.1)', () => {
  const three: RouteDecision[] = [
    { model: 'model', provider: 'one' },
    { model: 'model', provider: 'two' },
    { model: 'model', provider: 'three' },
  ]

  it('never attempts a candidate past the cap, and keeps the given order', async () => {
    const seen: string[] = []
    const attempts: unknown[] = []

    await expect(collect(failoverDispatch(three, candidate => (async function* () {
      seen.push(candidate.provider ?? 'unknown')
      throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
    })(), { maxAttempts: 2, onAttempt: attempt => attempts.push(attempt) })))
      .rejects.toMatchObject({ code: 'upstream_error' })

    expect(seen).toEqual(['one', 'two'])
    expect(attempts).toHaveLength(2)
  })

  it('walks every candidate when the cap exceeds the list', async () => {
    const seen: string[] = []

    await collect(failoverDispatch(three.slice(0, 2), candidate => (async function* () {
      seen.push(candidate.provider ?? 'unknown')
      if (candidate.provider === 'one') throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
      yield { type: 'finish', reason: 'stop' }
    })(), { maxAttempts: 5 }))

    expect(seen).toEqual(['one', 'two'])
  })

  it('treats a cap that cannot name a positive count as absent', async () => {
    for (const maxAttempts of [0, -1, 1.5]) {
      const seen: string[] = []

      await collect(failoverDispatch(three, candidate => (async function* () {
        seen.push(candidate.provider ?? 'unknown')
        if (candidate.provider !== 'three') {
          throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
        }
        yield { type: 'finish', reason: 'stop' }
      })(), { maxAttempts }))

      expect(seen).toEqual(['one', 'two', 'three'])
    }
  })
})

describe('failover attempt records', () => {
  it('refuses to run when there is no candidate to try', async () => {
    let called = false
    await expect(collect(failoverDispatch([], () => (async function* () {
      called = true
      yield { type: 'finish', reason: 'stop' }
    })()))).rejects.toThrow('no route candidates available')
    expect(called).toBe(false)
  })

  it('reports a candidate that declared no provider as unknown', async () => {
    const attempts: FailoverAttempt[] = []

    await collect(failoverDispatch([{ model: 'only' }], () => (async function* () {
      yield { type: 'finish', reason: 'stop' }
    })(), { onAttempt: attempt => attempts.push(attempt) }))

    expect(attempts).toEqual([{ model: 'only', provider: 'unknown', outcome: 'ok' }])
  })

  it('omits usage from an attempt that produced none', async () => {
    const attempts: FailoverAttempt[] = []

    await collect(failoverDispatch(candidates, () => (async function* () {
      yield { type: 'text-delta', index: 0, text: 'ok' }
    })(), { onAttempt: attempt => attempts.push(attempt) }))

    expect(attempts).toHaveLength(1)
    expect(attempts[0]).not.toHaveProperty('usage')
  })

  it('keeps the last usage block on an attempt that then failed', async () => {
    const attempts: FailoverAttempt[] = []

    await expect(collect(failoverDispatch(candidates, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
      throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
    })(), { onAttempt: attempt => attempts.push(attempt) }))).rejects.toMatchObject({
      code: 'upstream_error',
    })

    expect(attempts).toEqual([expect.objectContaining({
      outcome: 'error',
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    })])
  })

  it('records an aborted attempt as cancelled and rethrows', async () => {
    const controller = new AbortController()
    controller.abort('client')
    const attempts: FailoverAttempt[] = []

    await expect(collect(failoverDispatch(candidates, () => (async function* () {
      throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
    })(), { signal: controller.signal, onAttempt: attempt => attempts.push(attempt) })))
      .rejects.toMatchObject({ code: 'upstream_error' })

    expect(attempts[0]).toMatchObject({ model: 'first', outcome: 'cancelled', errorCode: 'server' })
  })
})
