// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  SqliteAdminAudit,
  SqliteDatabase,
  SqliteSessionStore,
} from '@aifudogs/gateway-control'

/**
 * The admin session across instances and restarts.
 *
 * Two `ControlPlaneApi` instances share one `control.sqlite`, in the shape of a
 * load-balanced pair. A session minted by one is authorized by the other; a
 * revocation on one is a 401 on the other; a restart preserves a live session
 * and refuses an expired one.
 */

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** The policy: an org admin for acme. */
function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** One instance over a database file. */
async function instance(path: string, clock: () => number): Promise<{
  api: ControlPlaneApi
  sessions: SqliteSessionStore
  database: SqliteDatabase
}> {
  const database = new SqliteDatabase(path)
  cleanup.push(() => database.close())
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const signer = createHmacSigner('session-test')
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new SqliteSessionStore(database, { clock })
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions, database }
}

const claims = {
  principalId: 'admin@acme',
  principalType: 'user' as const,
  orgId: 'acme',
  roles: ['admin'],
}

describe('the admin API over a shared session store', () => {
  it('the admin API maps a session minted by another instance to 200 and a revoked one to 401', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-sessions-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')
    const now = () => Date.now()
    const first = await instance(path, now)
    const second = await instance(path, now)

    const session = await first.sessions.create(claims)
    const read = { method: 'GET' as const, path: '/admin/org', headers: { authorization: `Bearer ${session.token}` } }
    await expect(second.api.handle(read)).resolves.toMatchObject({ status: 200 })

    await first.sessions.revoke(session.token)
    await expect(second.api.handle(read)).resolves.toMatchObject({ status: 401 })
  })

  it('a live session survives a restart of the shared store and an expired one does not resolve', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-sessions-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')
    let now = 1_000_000
    const first = await instance(path, () => now)
    const live = await first.sessions.create(claims, 8 * 60 * 60)
    const stale = await first.sessions.create(claims, 60)
    await first.database.close()
    cleanup.pop()

    now += 61_000
    const restarted = await instance(path, () => now)
    await expect(restarted.sessions.resolve(live.token)).resolves.toMatchObject({ principalId: 'admin@acme' })
    await expect(restarted.sessions.resolve(stale.token)).resolves.toBeUndefined()
  })

  it('revokeAllForSubject ends every session for a principal across instances', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-sessions-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')
    const first = await instance(path, () => Date.now())
    const second = await instance(path, () => Date.now())
    const one = await first.sessions.create(claims)
    const two = await first.sessions.create({ ...claims, departmentId: 'eng' })

    await expect(second.sessions.revokeAllForSubject('admin@acme', 'acme')).resolves.toBe(2)
    await expect(first.sessions.resolve(one.token)).resolves.toBeUndefined()
    await expect(second.sessions.resolve(two.token)).resolves.toBeUndefined()
  })
})
