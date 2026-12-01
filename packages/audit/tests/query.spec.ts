// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { AuditChain, InMemoryAuditStore, fromNdjson, rebuild, toNdjson } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** The index is rebuilt from the ledger, not maintained as the truth. */

function ledger(): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  chain.append(event({ actor: 'admin:alice', action: 'delegation.create' }))
  chain.append(event({ actor: 'admin:bob', action: 'key.issue', type: 'identity.action' }))
  chain.append(event({ actor: 'admin:alice', action: 'key.revoke', type: 'identity.action' }))
  chain.append(event({ actor: 'system:ledger', action: 'chain.verify', type: 'system.action', outcome: 'error' }))
  return chain
}

describe('the rebuildable index', () => {
  it('rebuilds from the ledger and reports its size and head', () => {
    const chain = ledger()
    const index = rebuild(chain.records())

    expect(index.size).toBe(4)
    expect(index.head).toEqual(chain.head())
  })

  it('queries by actor', () => {
    const index = rebuild(ledger().records())
    expect(index.query({ actor: 'admin:alice' }).map(record => record.seq)).toEqual([1, 3])
  })

  it('queries by action and by type', () => {
    const index = rebuild(ledger().records())
    expect(index.query({ action: 'key.issue' }).map(record => record.seq)).toEqual([2])
    expect(index.query({ type: 'identity.action' }).map(record => record.seq)).toEqual([2, 3])
  })

  it('queries by since, inclusively', () => {
    const index = rebuild(ledger().records())
    expect(index.query({ since: '2026-11-11T00:00:02.000Z' }).map(record => record.seq)).toEqual([3, 4])
    expect(index.query({ until: '2026-11-11T00:00:01.000Z' }).map(record => record.seq)).toEqual([1, 2])
  })

  it('combines filters and limits the result', () => {
    const index = rebuild(ledger().records())
    expect(index.query({ actor: 'admin:alice', action: 'key.revoke' }).map(record => record.seq)).toEqual([3])
    expect(index.query({ actor: 'admin:alice', limit: 1 }).map(record => record.seq)).toEqual([1])
  })

  it('returns nothing for an actor with no events and everything for an empty filter', () => {
    const index = rebuild(ledger().records())
    expect(index.query({ actor: 'admin:nobody' })).toEqual([])
    expect(index.query()).toHaveLength(4)
  })

  it('rejects an invalid time bound instead of comparing NaN', () => {
    const index = rebuild(ledger().records())
    expect(() => index.query({ since: 'yesterday' })).toThrow(RangeError)
  })

  it('rebuilds identically from an NDJSON ledger', () => {
    const chain = ledger()
    const restored = fromNdjson(toNdjson(chain.records()))

    const original = rebuild(chain.records())
    const rebuilt = rebuild(restored)

    expect(rebuilt.size).toBe(original.size)
    expect(rebuilt.head).toEqual(original.head)
    expect(rebuilt.query({ actor: 'admin:alice' })).toEqual(original.query({ actor: 'admin:alice' }))
  })
})

describe('the in-memory store', () => {
  it('appends and invalidates the cached index', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    const store = new InMemoryAuditStore()
    store.append(chain.append(event({ actor: 'admin:alice' })))

    const first = store.index()
    expect(first.size).toBe(1)

    store.append(chain.append(event({ actor: 'admin:bob' })))

    expect(first.size).toBe(1)
    expect(store.index().size).toBe(2)
    expect(store.records()).toHaveLength(2)
    expect(store.head()).toEqual(chain.head())
  })

  it('starts from restored records and answers the same query', () => {
    const chain = ledger()
    const store = new InMemoryAuditStore(fromNdjson(toNdjson(chain.records())))

    expect(store.query({ actor: 'admin:alice' }).map(record => record.seq)).toEqual([1, 3])
  })
})
