// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { AuditChain } from '../src/chain.ts'
import type { AuditRecord } from '../src/chain.ts'
import { WindowedAuditStore } from '../src/query.ts'
import { event } from './helpers.ts'

/** The online window is bounded by seq order, but the head stays live. */

/** One record per UTC day, starting 2026-11-11. */
function dailyChain(count: number): AuditChain {
  let tick = 0
  const chain = new AuditChain({ clock: () => new Date(Date.UTC(2026, 10, 11 + tick++, 0, 0, 0)) })
  for (let index = 0; index < count; index++) chain.append(event({ action: `action-${String(index)}` }))
  return chain
}

describe('WindowedAuditStore', () => {
  it('trims records beyond queryWindowDays but keeps the chain head', () => {
    const chain = dailyChain(10)
    const now = new Date('2026-11-20T00:00:00.000Z')
    const store = new WindowedAuditStore({ queryWindowDays: 7, now: () => now })
    for (const record of chain.records()) store.append(record)

    expect(store.records().map(record => record.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
    expect(store.earliestSeq).toBe(3)
    expect(store.trimmedThrough).toBe(2)
    expect(store.head()).toEqual(chain.head())
    expect(store.query().map(record => record.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
  })

  it('reports the window boundary explicitly', () => {
    const chain = dailyChain(10)
    const now = new Date('2026-11-20T00:00:00.000Z')
    const store = new WindowedAuditStore({ queryWindowDays: 7, now: () => now })
    for (const record of chain.records()) store.append(record)

    expect(store.queryWindowDays).toBe(7)
    expect(store.retainSince).toBe('2026-11-13T00:00:00.000Z')
    expect(store.boundary()).toEqual({
      queryWindowDays: 7,
      retainSince: '2026-11-13T00:00:00.000Z',
      earliestSeq: 3,
      trimmedThrough: 2,
    })
  })

  it('keeps an out-of-order record that was appended at the tail', () => {
    const chain = dailyChain(10)
    const now = new Date('2026-11-20T00:00:00.000Z')
    const store = new WindowedAuditStore({ queryWindowDays: 7, now: () => now })
    for (const record of chain.records()) store.append(record)

    const late: AuditRecord = {
      ...chain.append(event({ action: 'late' })),
      at: '2026-11-01T00:00:00.000Z', // wall-clock at append, but recorded late
    }
    store.append(late)
    expect(store.records().map(record => record.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(store.head()).toEqual({ seq: 11, hash: late.hash })
  })

  it('is unbounded when queryWindowDays is zero', () => {
    const chain = dailyChain(10)
    const now = new Date('2026-11-20T00:00:00.000Z')
    const store = new WindowedAuditStore({ queryWindowDays: 0, now: () => now, records: chain.records() })

    expect(store.retainSince).toBeNull()
    expect(store.records()).toHaveLength(10)
    expect(store.earliestSeq).toBe(1)
    expect(store.trimmedThrough).toBe(0)
    expect(store.boundary().queryWindowDays).toBe(0)
  })

  it('seeds from a durable tail and invalidates the cached index on append', () => {
    const chain = dailyChain(3)
    const now = new Date('2026-11-12T00:00:00.000Z')
    const store = new WindowedAuditStore({ queryWindowDays: 7, now: () => now })
    for (const record of chain.records()) store.append(record)

    expect(store.index().size).toBe(3)
    expect(store.query({ action: 'action-2' })).toHaveLength(1)

    const next = chain.append(event({ action: 'action-3' }))
    store.append(next)
    expect(store.index().size).toBe(4)
    expect(store.head()).toEqual(chain.head())
  })

  it('rejects a negative window', () => {
    expect(() => new WindowedAuditStore({ queryWindowDays: -1 })).toThrow(RangeError)
  })
})
