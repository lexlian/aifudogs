// SPDX-License-Identifier: Apache-2.0
/**
 * The policy-bundle revision outlives the process.
 *
 * A data plane keeps the last verified bundle in its cache and refuses a
 * revision that is not newer (`distribution/src/index.ts`). The control plane's
 * counter used to be in memory only, so a restart began again at 1 and the data
 * plane ignored every key and policy change until the counter caught up — a
 * freshly issued key was refused 401, silently. These cases pin the durable
 * half: the revision is read from the store and written back on every publish.
 */

import { describe, expect, it } from 'vitest'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'

/** A migrated in-memory database. */
async function database(): Promise<SqliteDatabase> {
  const db = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(db)
  return db
}

const scope = { orgId: 'acme' }

describe('the policy-bundle revision', () => {
  it('starts at zero on a fresh database', async () => {
    const store = new ControlPlaneStore(await database())
    expect(await store.policyVersion(scope)).toBe(0)
  })

  it('reads back the revision that was published', async () => {
    const store = new ControlPlaneStore(await database())
    await store.savePolicyVersion(scope, 9)
    expect(await store.policyVersion(scope)).toBe(9)
    await store.savePolicyVersion(scope, 10)
    expect(await store.policyVersion(scope)).toBe(10)
  })

  it('survives a restart, so the next publish continues above it', async () => {
    const db = await database()
    const before = new ControlPlaneStore(db, { now: () => new Date('2026-11-15T00:00:00.000Z') })
    await before.savePolicyVersion(scope, 12)
    // A second store over the same database is the next process.
    const after = new ControlPlaneStore(db)
    expect(await after.policyVersion(scope)).toBe(12)
  })

  it('keeps one revision per organization', async () => {
    const store = new ControlPlaneStore(await database())
    await store.savePolicyVersion({ orgId: 'acme' }, 3)
    await store.savePolicyVersion({ orgId: 'globex' }, 7)
    expect(await store.policyVersion({ orgId: 'acme' })).toBe(3)
    expect(await store.policyVersion({ orgId: 'globex' })).toBe(7)
  })
})
