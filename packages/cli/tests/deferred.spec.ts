// SPDX-License-Identifier: Apache-2.0
/**
 * The deferred queue's contract, asserted with handshakes rather than sleeps.
 *
 * Every test that needs to know whether the drain has started waits on a
 * promise the `send` callback resolves. A push that secretly awaited the send
 * would hang instead of passing on a lucky timing. The byte, row, tail-drop,
 * retry and close assertions are all deterministic for the same reason.
 */

import { describe, expect, it } from 'vitest'
import { DeferredWork } from '../src/deferred.ts'
import type { DeferredDropPolicy } from '../src/deferred.ts'

/** A promise the test controls. */
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

/** Let already-resolved promise continuations run. */
function tick(): Promise<void> {
  return new Promise<void>(resolve => setImmediate(resolve))
}

function build<P extends DeferredDropPolicy = 'drop-tail'>(options: {
  maxBufferedRecords?: number
  maxBufferedBytes?: number
  maxBatch?: number
  dropPolicy?: P
  send?: (batch: readonly number[]) => Promise<void>
  isPermanent?: (error: unknown) => boolean
  onBacklog?: (high: boolean, records: number, bytes: number) => void
} = {}) {
  const sent: number[][] = []
  const errors: Array<{ dropped: number; message: string }> = []
  const queue = new DeferredWork<number, P>({
    send: async batch => {
      await options.send?.(batch)
      // Only a batch the receiver accepted is a batch that shipped.
      sent.push([...batch])
    },
    sizeOf: item => item,
    maxBufferedRecords: options.maxBufferedRecords ?? 100,
    maxBufferedBytes: options.maxBufferedBytes ?? 1000,
    maxBatch: options.maxBatch ?? 2,
    // The tests drive drains explicitly; an unref'd far-future timer is cover
    // for a missed flush, not part of the assertion.
    flushMs: 1_000_000,
    ...(options.dropPolicy === undefined ? {} : { dropPolicy: options.dropPolicy }),
    ...(options.isPermanent === undefined ? {} : { isPermanent: options.isPermanent }),
    ...(options.onBacklog === undefined ? {} : { onBacklog: options.onBacklog }),
    onError: (error, dropped) => errors.push({ dropped, message: (error as Error).message }),
  })
  return { queue, sent, errors }
}

describe('enqueue does not wait for the receiver', () => {
  it('returns while the first send is still blocked', async () => {
    const started = gate()
    const release = gate()
    const { queue, sent } = build({
      send: async () => {
        started.resolve()
        await release.promise
      },
    })
    expect(queue.push(1)).toBe(true)
    const drain = queue.flush()
    await started.promise
    expect(sent).toEqual([])
    expect(queue.pendingRecords).toBe(1)
    release.resolve()
    expect(await drain).toBe(true)
    expect(sent).toEqual([[1]])
  })
})

describe('the bound is both bytes and rows', () => {
  it('refuses an item that exceeds the byte budget even when rows fit', async () => {
    const { queue, sent, errors } = build({ maxBufferedBytes: 10, maxBufferedRecords: 100 })
    expect(queue.push(6)).toBe(true)
    expect(queue.push(5)).toBe(false)
    expect(queue.pendingBytes).toBe(6)
    expect(queue.pendingRecords).toBe(1)
    expect(queue.droppedItems).toBe(1)
    expect(errors).toEqual([{ dropped: 1, message: 'the deferred queue is full' }])
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([[6]])
  })

  it('refuses on rows when the byte budget is large', async () => {
    const { queue, sent } = build({ maxBufferedRecords: 2, maxBufferedBytes: 1000 })
    expect(queue.push(1)).toBe(true)
    expect(queue.push(2)).toBe(true)
    expect(queue.push(3)).toBe(false)
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([[1, 2]])
  })

  it('evicts the oldest work when the cache profile asks for it', async () => {
    const { queue, sent, errors } = build({
      maxBufferedBytes: 10,
      maxBufferedRecords: 10,
      dropPolicy: 'drop-oldest',
    })
    expect(queue.push(6)).toBe(true)
    expect(queue.push(5)).toBe(true)
    expect(queue.pendingRecords).toBe(1)
    expect(queue.pendingBytes).toBe(5)
    expect(queue.droppedItems).toBe(1)
    expect(errors).toEqual([{ dropped: 1, message: 'the deferred queue evicted its oldest item to admit a newer one' }])
    expect(await queue.flush()).toBe(true)
    // The newest response is the one worth caching; the stale one is gone.
    expect(sent).toEqual([[5]])
  })

  it('drops only the tail: the sent stream stays contiguous', async () => {
    const started = gate()
    const release = gate()
    const { queue, sent } = build({
      maxBatch: 1,
      maxBufferedRecords: 3,
      send: async () => {
        started.resolve()
        await release.promise
      },
    })
    expect(queue.push(1)).toBe(true)
    const drain = queue.flush()
    await started.promise
    expect(queue.push(2)).toBe(true)
    expect(queue.push(3)).toBe(true)
    expect(queue.push(4)).toBe(false)
    release.resolve()
    expect(await drain).toBe(true)
    expect(sent.flat()).toEqual([1, 2, 3])
  })
})

describe('block mode holds the caller until there is room', () => {
  it('resolves a waiter in arrival order once a batch is sent', async () => {
    const release = gate()
    const { queue, sent } = build<'block'>({
      dropPolicy: 'block',
      maxBufferedRecords: 1,
      maxBatch: 1,
      send: async () => { await release.promise },
    })
    expect(queue.push(1)).toBe(true)
    const waiting = queue.push(2)
    let settled = false
    void waiting.then(() => { settled = true })
    await tick()
    expect(settled).toBe(false)
    expect(queue.pendingRecords).toBe(1)
    expect(queue.pendingBytes).toBe(1)
    release.resolve()
    expect(await queue.flush()).toBe(true)
    expect(await waiting).toBe(true)
    expect(settled).toBe(true)
    expect(sent.flat()).toEqual([1, 2])
  })

  it('refuses an item larger than the whole budget instead of waiting forever', () => {
    const { queue } = build<'block'>({
      dropPolicy: 'block',
      maxBufferedBytes: 4,
      maxBufferedRecords: 10,
    })
    expect(queue.push(9)).toBe(false)
    expect(queue.droppedItems).toBe(1)
  })
})

describe('a failed batch stays at the front', () => {
  it('retries with backoff and resets after success', async () => {
    let failures = 1
    const { queue, sent, errors } = build({
      send: async () => {
        if (failures > 0) {
          failures--
          throw new Error('503')
        }
      },
    })
    expect(queue.push(7)).toBe(true)
    expect(await queue.flush()).toBe(false)
    expect(queue.pendingRecords).toBe(1)
    expect(errors.map(error => error.dropped)).toEqual([0])
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([[7]])
    expect(queue.pendingRecords).toBe(0)
  })

  it('drops a permanent refusal once and lets the work behind it ship', async () => {
    const { queue, sent, errors } = build({
      maxBatch: 2,
      isPermanent: error => (error as { status?: number }).status === 400,
      send: async batch => {
        if (batch.includes(1)) throw Object.assign(new Error('400'), { status: 400 })
      },
    })
    queue.push(1)
    queue.push(2)
    queue.push(3)
    queue.push(4)
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([[3, 4]])
    expect(errors).toEqual([{ dropped: 2, message: '400' }])
    expect(queue.droppedItems).toBe(2)
  })
})

describe('flush and close', () => {
  it('drains everything and stops accepting at close', async () => {
    const { queue, sent } = build()
    for (const item of [1, 2, 3, 4, 5]) queue.push(item)
    expect(await queue.flush()).toBe(true)
    expect(sent.flat()).toEqual([1, 2, 3, 4, 5])
    queue.push(6)
    queue.push(7)
    await queue.close()
    expect(sent.flat()).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(queue.isClosed).toBe(true)
    expect(queue.push(8)).toBe(false)
  })

  it('reports what it could not send and does not pin it in memory', async () => {
    const { queue, errors } = build({
      send: async () => { throw new Error('the disk is gone') },
    })
    queue.push(1)
    await queue.close()
    expect(queue.pendingRecords).toBe(0)
    expect(queue.pendingBytes).toBe(0)
    expect(errors.at(-1)).toEqual({ dropped: 1, message: 'deferred work remains unsent at close' })
  })

  it('keeps FIFO order when pushes arrive during an in-flight send', async () => {
    const started = gate()
    const release = gate()
    const { queue, sent } = build({
      maxBatch: 2,
      send: async () => {
        started.resolve()
        await release.promise
      },
    })
    queue.push(1)
    queue.push(2)
    const drain = queue.flush()
    await started.promise
    queue.push(3)
    queue.push(4)
    queue.push(5)
    release.resolve()
    expect(await drain).toBe(true)
    expect(sent.flat()).toEqual([1, 2, 3, 4, 5])
  })
})

describe('backlog visibility', () => {
  it('reports the crossing with the backlog it measured', async () => {
    const events: Array<{ high: boolean; records: number; bytes: number }> = []
    const queue = new DeferredWork<number>({
      send: async () => {},
      sizeOf: item => item,
      maxBufferedRecords: 2,
      maxBufferedBytes: 1000,
      highWaterRatio: 0.5,
      flushMs: 1_000_000,
      onBacklog: (high, records, bytes) => events.push({ high, records, bytes }),
    })
    queue.push(1)
    queue.push(2)
    expect(events).toEqual([{ high: true, records: 1, bytes: 1 }])
    expect(await queue.flush()).toBe(true)
    expect(events).toEqual([
      { high: true, records: 1, bytes: 1 },
      { high: false, records: 0, bytes: 0 },
    ])
  })

  it('counts records a caller refuses after latching its own gate', () => {
    const errors: Array<{ message: string; dropped: number }> = []
    const queue = new DeferredWork<number>({
      send: async () => {},
      maxBufferedRecords: 1,
      onError: (error, dropped) => errors.push({ message: (error as Error).message, dropped }),
    })
    queue.push(1)
    expect(queue.push(2)).toBe(false)
    // A seq-ordered writer refuses the rest itself so it cannot create a hole;
    // those records still have to appear in the counter and the error sink.
    queue.noteDropped(2)
    expect(queue.droppedItems).toBe(3)
    expect(errors.map(event => event.dropped)).toEqual([1, 2])
  })

  it('feeds a gauge on every change, not only on the two crossings', async () => {
    const levels: Array<{ records: number; bytes: number }> = []
    const queue = new DeferredWork<number>({
      send: async () => {},
      sizeOf: () => 10,
      maxBufferedRecords: 10,
      maxBufferedBytes: 1_000,
      flushMs: 1_000_000,
      onBacklogChange: (records, bytes) => levels.push({ records, bytes }),
    })
    queue.push(1)
    queue.push(2)
    expect(await queue.flush()).toBe(true)
    expect(levels).toEqual([
      { records: 1, bytes: 10 },
      { records: 2, bytes: 20 },
      { records: 0, bytes: 0 },
    ])
  })
})
