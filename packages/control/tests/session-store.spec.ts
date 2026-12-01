// SPDX-License-Identifier: Apache-2.0
/**
 * The in-memory admin session store.
 *
 * A session is a store record rather than a signed cookie, so expiry is
 * enforced by the store: resolving a token past its TTL must fail even while
 * the record is still in the map, and the expired record is dropped.
 */

import { describe, expect, it } from 'vitest'
import { MemorySessionStore } from '@aifudogs/gateway-control'

const claims = {
  principalId: 'admin@acme',
  principalType: 'user' as const,
  orgId: 'acme',
  roles: [] as string[],
}

describe('the in-memory session store', () => {
  it('resolves a live session and refuses one past its TTL', async () => {
    let now = 1_000_000
    const store = new MemorySessionStore(() => now)
    const session = await store.create(claims, 60)

    await expect(store.resolve(session.token)).resolves.toMatchObject({ principalId: 'admin@acme' })

    now += 60_001
    await expect(store.resolve(session.token)).resolves.toBeUndefined()
  })

  it('returns undefined for a token it never minted', async () => {
    const store = new MemorySessionStore(() => 1_000_000)
    await expect(store.resolve('sess_unknown')).resolves.toBeUndefined()
  })
})
