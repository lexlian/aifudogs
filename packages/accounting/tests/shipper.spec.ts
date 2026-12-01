// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '../src/ledger.ts'
import { UsageShipper } from '../src/shipper.ts'

/** A minimal ledger row. */
function record(requestId: string): LedgerRecord {
  return {
    requestId,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 1, outputTokens: 1 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-11T00:00:00.000Z',
    completedAt: '2026-11-11T00:00:01.000Z',
    durationMs: 1,
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('the usage shipper (D39)', () => {
  it('sends queued rows in batches', async () => {
    const batches: string[][] = []
    const shipper = new UsageShipper({
      send: async (records) => {
        batches.push(records.map(entry => entry.requestId))
      },
      maxBatch: 2,
    })
    shipper.enqueue(record('a'))
    shipper.enqueue(record('b'))
    shipper.enqueue(record('c'))
    await shipper.flush()
    await shipper.flush()
    expect(batches).toEqual([['a', 'b'], ['c']])
    expect(shipper.buffered).toBe(0)
    await shipper.close()
  })

  it('keeps a failed batch and retries with backoff', async () => {
    let attempts = 0
    const errors: unknown[] = []
    const shipper = new UsageShipper({
      send: async () => {
        attempts++
        if (attempts < 2) throw new Error('the control plane is down')
      },
      retryDelayMs: 5,
      onError: error => errors.push(error),
    })
    shipper.enqueue(record('a'))
    await shipper.flush()
    expect(shipper.buffered).toBe(1)
    expect(errors).toHaveLength(1)
    await sleep(20)
    expect(attempts).toBe(2)
    expect(shipper.buffered).toBe(0)
    await shipper.close()
  })

  it('bounds the queue and reports the dropped oldest row', async () => {
    const dropped: number[] = []
    const shipper = new UsageShipper({
      send: async () => { /* accepted */ },
      maxBuffered: 2,
      onError: (_error, count) => dropped.push(count),
    })
    shipper.enqueue(record('a'))
    shipper.enqueue(record('b'))
    shipper.enqueue(record('c'))
    expect(shipper.buffered).toBe(2)
    expect(dropped).toEqual([1])
    await shipper.close()
  })

  it('flushes on close', async () => {
    const sent: string[] = []
    const shipper = new UsageShipper({
      send: async (records) => { sent.push(...records.map(entry => entry.requestId)) },
      retryDelayMs: 5,
    })
    shipper.enqueue(record('a'))
    await shipper.close()
    expect(sent).toEqual(['a'])
  })
})
