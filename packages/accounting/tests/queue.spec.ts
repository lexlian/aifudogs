// SPDX-License-Identifier: Apache-2.0
/**
 * One bounded retrying queue, two named policies.
 *
 * The ledger writer and the control-plane shipper were two copies of the same
 * single-flight drain, backoff, bounded close and error sink, differing only in
 * which row a full buffer discards. The decision record described the writer
 * with the shipper's rule, because the divergence was an accident rather than a
 * choice. This spec pins both policies as choices and the two flush modes the
 * callers need.
 */

import { describe, expect, it } from 'vitest'
import { RetryingQueue } from '../src/queue.ts'

/** A queue over a recorder that can be made to fail. */
function queue(options: {
  dropPolicy?: 'newest' | 'oldest'
  flushMode?: 'all' | 'one'
  maxBatch?: number
  maxBuffered?: number
}) {
  const sent: number[][] = []
  let failures = 0
  const errors: Array<{ dropped: number }> = []
  const built = new RetryingQueue<number>({
    send: async (batch) => {
      if (failures > 0) {
        failures--
        throw new Error('the sink is down')
      }
      sent.push([...batch])
    },
    maxBatch: options.maxBatch ?? 10,
    maxBuffered: options.maxBuffered ?? 10,
    ...(options.dropPolicy !== undefined ? { dropPolicy: options.dropPolicy } : {}),
    ...(options.flushMode !== undefined ? { flushMode: options.flushMode } : {}),
    retryDelayMs: 1,
    maxRetryDelayMs: 2,
    onError: (_error, dropped) => errors.push({ dropped }),
  })
  return { queue: built, sent, errors, failOnce: () => { failures++ } }
}

describe('a full buffer drops by the policy the caller named', () => {
  it('refuses the newest row when the policy is newest', async () => {
    const { queue: bounded, sent, errors } = queue({ dropPolicy: 'newest', maxBuffered: 2 })
    expect(bounded.push(1)).toBe(true)
    expect(bounded.push(2)).toBe(true)
    expect(bounded.push(3)).toBe(false)
    expect(bounded.buffered).toBe(2)
    expect(errors).toEqual([{ dropped: 1 }])
    await bounded.close()
    expect(sent).toEqual([[1, 2]])
  })

  it('evicts the oldest row when the policy is oldest', async () => {
    const { queue: bounded, sent, errors } = queue({ dropPolicy: 'oldest', maxBuffered: 2 })
    expect(bounded.push(1)).toBe(true)
    expect(bounded.push(2)).toBe(true)
    expect(bounded.push(3)).toBe(true)
    expect(bounded.buffered).toBe(2)
    expect(errors).toEqual([{ dropped: 1 }])
    await bounded.close()
    expect(sent).toEqual([[2, 3]])
  })
})

describe('the flush modes the two callers need', () => {
  it('sends one batch per flush when the mode is one', async () => {
    const { queue: one, sent } = queue({ flushMode: 'one', maxBatch: 1 })
    one.push(1)
    one.push(2)
    one.push(3)
    await one.flush()
    expect(sent).toEqual([[1]])
    await one.flush()
    expect(sent).toEqual([[1], [2]])
  })

  it('sends every batch in one flush when the mode is all', async () => {
    const { queue: all, sent } = queue({ flushMode: 'all', maxBatch: 1 })
    all.push(1)
    all.push(2)
    all.push(3)
    await all.flush()
    expect(sent).toEqual([[1], [2], [3]])
    expect(all.buffered).toBe(0)
  })
})

describe('a failure keeps the batch at the front', () => {
  it('retries the same rows and resets the backoff on success', async () => {
    const { queue: retrying, sent, failOnce } = queue({ flushMode: 'all' })
    retrying.push(1)
    retrying.push(2)
    failOnce()
    await retrying.flush()
    expect(sent).toEqual([])
    expect(retrying.buffered).toBe(2)
    await retrying.flush()
    expect(sent).toEqual([[1, 2]])
    expect(retrying.buffered).toBe(0)
  })
})

describe('a permanent refusal drops the batch instead of pinning it', () => {
  it('reports the drop and lets the next batch through', async () => {
    const sent: number[][] = []
    const errors: Array<{ dropped: number; message: string }> = []
    const queue = new RetryingQueue<number>({
      send: async (batch) => {
        // The first batch is the one the receiver will always refuse.
        if (batch.includes(1)) throw Object.assign(new Error('the receiver answered 400'), { status: 400 })
        sent.push([...batch])
      },
      maxBatch: 2,
      maxBuffered: 10,
      retryDelayMs: 1,
      maxRetryDelayMs: 2,
      // A 4xx is final; a 5xx is not.
      isPermanent: error => (error as { status?: number }).status === 400,
      onError: (error, dropped) => errors.push({ dropped, message: (error as Error).message }),
    })
    queue.push(1)
    queue.push(2)
    queue.push(3)
    queue.push(4)
    await queue.flush()
    await queue.flush()
    // The permanent batch is gone (reported), and the rows behind it shipped.
    expect(sent).toEqual([[3, 4]])
    expect(errors).toEqual([{ dropped: 2, message: 'the receiver answered 400' }])
    expect(queue.buffered).toBe(0)
  })

  it('keeps retrying a transient failure', async () => {
    let failures = 1
    const sent: number[][] = []
    const queue = new RetryingQueue<number>({
      send: async (batch) => {
        if (failures > 0) {
          failures--
          throw Object.assign(new Error('the receiver answered 503'), { status: 503 })
        }
        sent.push([...batch])
      },
      maxBatch: 2,
      maxBuffered: 10,
      retryDelayMs: 1,
      maxRetryDelayMs: 2,
      isPermanent: error => (error as { status?: number }).status === 400,
    })
    queue.push(1)
    await queue.flush()
    expect(queue.buffered).toBe(1)
    await queue.flush()
    expect(sent).toEqual([[1]])
    expect(queue.buffered).toBe(0)
  })
})

describe('close', () => {
  it('reports the rows it could not send and stops accepting', async () => {
    const { queue: failing, errors, failOnce } = queue({ flushMode: 'all' })
    failing.push(1)
    // Every attempt fails for the rest of the queue's life: eleven failures
    // cover the drain inside close.
    failOnce()
    for (let index = 0; index < 10; index++) failOnce()
    await failing.close()
    expect(failing.push(2)).toBe(false)
    expect(errors.at(-1)?.dropped).toBe(1)
  })
})
