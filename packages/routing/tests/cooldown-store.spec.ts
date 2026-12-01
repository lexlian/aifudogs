// SPDX-License-Identifier: Apache-2.0
/**
 * The cooldown store's own contract.
 *
 * `cooldown.spec.ts` drives `TargetCooldown` over `MemoryCooldownStore`, which
 * prunes an expired key on read. A remote store may not — it returns the
 * absolute deadline and expects the caller to prune — so the cooldown's own
 * expiry path and the store's clear/size surface are pinned here.
 */

import { describe, expect, it } from 'vitest'
import { MemoryCooldownStore, TargetCooldown } from '../src/index.ts'
import type { CooldownStore } from '../src/index.ts'

describe('the in-memory cooldown store', () => {
  it('evaluates expiry against the system clock by default and can be cleared', () => {
    const store = new MemoryCooldownStore()
    const now = Date.now()

    store.set('live', now + 60_000, 60_000)
    store.set('stale', now - 1, 1)

    expect(store.get('live')).toBeGreaterThan(now)
    expect(store.get('stale')).toBeNull()
    expect(store.size).toBe(1)

    store.clear()
    expect(store.size).toBe(0)
    expect(store.get('live')).toBeNull()
  })
})

describe('the cooldown over a store that does not prune on read', () => {
  it('prunes an entry whose deadline has passed and reports no remaining time', async () => {
    const deletes: string[] = []
    let deadline: number | null = 1_000
    const store: CooldownStore = {
      get: () => deadline,
      set: () => undefined,
      delete: (targetId) => {
        deletes.push(targetId)
        deadline = null
      },
    }
    const cooldown = new TargetCooldown({ store, now: () => 2_000 })

    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(0)
    expect(await cooldown.isCooling('openai:gpt-4o')).toBe(false)
    expect(deletes).toEqual(['openai:gpt-4o'])
  })

  it('selects from an empty candidate list without consulting the store', async () => {
    let reads = 0
    const store: CooldownStore = {
      get: () => {
        reads += 1
        return null
      },
      set: () => undefined,
      delete: () => undefined,
    }
    const cooldown = new TargetCooldown({ store, now: () => 0 })

    expect(await cooldown.selectable([])).toEqual([])
    expect(reads).toBe(0)
  })
})
