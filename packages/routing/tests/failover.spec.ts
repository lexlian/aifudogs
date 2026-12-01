// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { RouteDecision, StreamChunk } from '@aifudogs/gateway-core'
import { failoverDispatch } from '../src/index.ts'

const candidates: RouteDecision[] = [
  { model: 'first', provider: 'one' },
  { model: 'second', provider: 'two' },
]

async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of source) result.push(chunk)
  return result
}

describe('failover executor (D73)', () => {
  it('moves a server failure to the next candidate and records both attempts', async () => {
    const attempts: unknown[] = []
    const chunks = await collect(failoverDispatch(candidates, candidate => (async function* () {
      if (candidate.model === 'first') throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
      yield { type: 'text-delta', index: 0, text: 'ok' }
    })(), { onAttempt: attempt => attempts.push(attempt) }))
    expect(chunks).toHaveLength(1)
    expect(attempts).toMatchObject([
      { model: 'first', outcome: 'error', errorCode: 'server' },
      { model: 'second', outcome: 'ok' },
    ])
  })

  it('never replays after a chunk has been emitted', async () => {
    let calls = 0
    await expect(collect(failoverDispatch(candidates, () => (async function* () {
      calls += 1
      yield { type: 'text-delta', index: 0, text: 'partial' }
      throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
    })()))).rejects.toMatchObject({ code: 'upstream_error' })
    expect(calls).toBe(1)
  })

  it('does not fail over a 429 while another candidate is healthy', async () => {
    let calls = 0
    await expect(collect(failoverDispatch(candidates, () => (async function* () {
      calls += 1
      throw new GatewayError('rate_limited', 'slow', { class: 'rate-limited', status: 429, retryAfterMs: 1 })
    })()))).rejects.toMatchObject({ code: 'rate_limited' })
    expect(calls).toBe(1)
  })

  it('can move a 429 only when all remaining candidates are unhealthy', async () => {
    const seen: string[] = []
    await collect(failoverDispatch(candidates, candidate => (async function* () {
      seen.push(candidate.model)
      if (candidate.model === 'first') throw new GatewayError('rate_limited', 'slow', { class: 'rate-limited', status: 429 })
      yield { type: 'finish', reason: 'stop' }
    })(), { isHealthy: () => false }))
    expect(seen).toEqual(['first', 'second'])
  })
})
