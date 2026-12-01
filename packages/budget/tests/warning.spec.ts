// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  createRedisOnceStore,
  MemoryOnceStore,
  onceWarningGate,
  WARNING_MARK_TTL_SECONDS,
} from '../src/warning.ts'
import type { BudgetOnceStore } from '../src/warning.ts'

/**
 * The warning-suppression seam (D28).
 *
 * The header is emitted once per `(target, window)`. The in-process store's
 * default clock is what a single-instance deployment runs with, and the Redis
 * adapter has to read the several "already marked" answers a real client may
 * return rather than only ioredis's `OK`.
 */

describe('the in-process warning mark', () => {
  it('suppresses a second warning with the wall clock', async () => {
    const store = new MemoryOnceStore()

    await expect(store.mark('acme|daily|batch|2026-11-11', 60)).resolves.toBe(true)
    await expect(store.mark('acme|daily|batch|2026-11-11', 60)).resolves.toBe(false)
  })

  it('lets a mark with no TTL be taken again', async () => {
    const store = new MemoryOnceStore()

    await expect(store.mark('expired', 0)).resolves.toBe(true)
    await expect(store.mark('expired', 0)).resolves.toBe(true)
  })
})

describe('the warning gate', () => {
  it('asks the store to keep the mark for the longest window', async () => {
    const seen: Array<{ key: string; ttlSeconds: number }> = []
    const store: BudgetOnceStore = {
      async mark(key, ttlSeconds) {
        seen.push({ key, ttlSeconds })
        return true
      },
    }

    await expect(onceWarningGate(store)('acme|monthly|unit|eng|2026-11')).resolves.toBe(true)

    expect(seen).toEqual([{ key: 'acme|monthly|unit|eng|2026-11', ttlSeconds: WARNING_MARK_TTL_SECONDS }])
  })
})

describe('the Redis warning mark', () => {
  it('sends the ioredis positional SET key value EX ttl NX, not the node-redis object form', async () => {
    const calls: Array<{ key: string; value: string; ex: string; ttlSeconds: number; nx: string }> = []
    const store = createRedisOnceStore({
      async set(key, value, ex, ttlSeconds, nx) {
        calls.push({ key, value, ex, ttlSeconds, nx })
        return 'OK'
      },
    })
    await expect(store.mark('acme|monthly|unit|eng|2026-11', 60)).resolves.toBe(true)

    // A recording client is required: ioredis-mock silently accepts the object
    // form, while a real ioredis rejects it as `SET key value [object Object]`.
    expect(calls).toEqual([{
      key: 'aifudogs:budget:warned:acme|monthly|unit|eng|2026-11',
      value: '1',
      ex: 'EX',
      ttlSeconds: 60,
      nx: 'NX',
    }])
  })

  it('reads every "set" answer a client may return', async () => {
    const answers: Array<{ answer: unknown; marked: boolean }> = [
      { answer: 'OK', marked: true },
      { answer: 1, marked: true },
      { answer: true, marked: true },
      { answer: 0, marked: false },
      { answer: '0', marked: false },
      { answer: null, marked: false },
    ]
    for (const { answer, marked } of answers) {
      const store = createRedisOnceStore({ set: async () => answer })
      await expect(store.mark('key', 60), String(answer)).resolves.toBe(marked)
    }
  })
})
