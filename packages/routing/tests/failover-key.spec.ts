// SPDX-License-Identifier: Apache-2.0
/**
 * Routing writes through core's key and the walk's attempts are readable
 * by core's typed reader. No mirrored string or shadow decoder in this package.
 */

import { describe, expect, it } from 'vitest'
import { FAILOVER_ATTEMPTS as CORE_KEY, attemptsOf, hopsOf } from '@aifudogs/gateway-core'
import { GatewayError } from '@aifudogs/gateway-core'
import type { RouteDecision, StreamChunk } from '@aifudogs/gateway-core'
import { FAILOVER_ATTEMPTS, failoverDispatch } from '../src/index.ts'

const candidates: RouteDecision[] = [
  { model: 'first', provider: 'one' },
  { model: 'second', provider: 'two' },
]

async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of source) result.push(chunk)
  return result
}

describe('one failover key', () => {
  it('re-exports core\'s key under the old public name', () => {
    expect(FAILOVER_ATTEMPTS).toBe(CORE_KEY)
  })

  it('feeds the real walk\'s attempts into the typed reader and one hop rule', async () => {
    const metadata = new Map<string, unknown>()
    await collect(failoverDispatch(candidates, candidate => (async function* () {
      if (candidate.model === 'first') throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
      yield { type: 'finish', reason: 'stop' }
    })(), {
      onAttempt: attempt => {
        const recorded = metadata.get(FAILOVER_ATTEMPTS)
        const list: unknown[] = Array.isArray(recorded) ? recorded : []
        list.push(attempt)
        metadata.set(FAILOVER_ATTEMPTS, list)
      },
    }))

    const attempts = attemptsOf(metadata)
    expect(attempts.map(attempt => attempt.outcome)).toEqual(['error', 'ok'])
    expect(attempts[0]?.errorCode).toBe('server')
    expect(hopsOf(attempts)).toBe(1)
  })

  it('agrees on one hop for an all-fail walk (D2)', async () => {
    const metadata = new Map<string, unknown>()
    await expect(collect(failoverDispatch(candidates, () => (async function* () {
      throw new GatewayError('upstream_error', 'down', { class: 'server', status: 503 })
    })(), {
      onAttempt: attempt => {
        const recorded = metadata.get(FAILOVER_ATTEMPTS)
        const list: unknown[] = Array.isArray(recorded) ? recorded : []
        list.push(attempt)
        metadata.set(FAILOVER_ATTEMPTS, list)
      },
    }))).rejects.toMatchObject({ code: 'upstream_error' })

    const attempts = attemptsOf(metadata)
    expect(attempts.map(attempt => attempt.outcome)).toEqual(['error', 'error'])
    // The old http counter would have said 2 here; the ledger rule says 1.
    expect(hopsOf(attempts)).toBe(1)
  })
})
