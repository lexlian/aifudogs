// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteDatabase } from '../src/sql.ts'
import {
  DEFAULT_SESSION_TTL_SECONDS,
  MemorySessionStore,
  SqliteSessionStore,
} from '../src/session.ts'

/**
 * The admin session store.
 *
 * The acceptance criterion is operational: a login on one instance is visible
 * to another sharing the store, a restart preserves the session, a revoked
 * session is 401, and an expired one is not a stale 200. The tests drive the
 * store directly; `tests/integration/control-sessions.spec.ts` drives the same
 * store in process through `api.handle`, so the HTTP path is covered by neither.
 */

const cleanup: Array<() => Promise<void>> = []

/** Close a database once; a test may close it earlier than the cleanup. */
function track(database: SqliteDatabase): void {
  cleanup.push(async () => {
    try {
      await database.close()
    } catch {
      // already closed by the test
    }
  })
}

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

const claims = {
  principalId: 'admin@acme.test',
  principalType: 'user' as const,
  orgId: 'acme',
  roles: ['admin'],
}

describe('the admin session store', () => {
  it('resolves a session it minted', async () => {
    const store = new MemorySessionStore()
    const session = await store.create(claims)
    await expect(store.resolve(session.token)).resolves.toMatchObject({
      principalId: 'admin@acme.test',
      scope: { orgId: 'acme' },
      roles: ['admin'],
    })
  })

  it('consumes a one-time token only once (memory)', async () => {
    const store = new MemorySessionStore()
    const token = await store.create({ ...claims, roles: ['viewer'] }, 60)
    await expect(store.consume(token.token)).resolves.toMatchObject({ principalId: claims.principalId, roles: ['viewer'] })
    await expect(store.consume(token.token)).resolves.toBeUndefined()
    await expect(store.resolve(token.token)).resolves.toBeUndefined()
  })

  it('consumes a one-time token atomically (SQLite)', async () => {
    const database = new SqliteDatabase()
    track(database)
    const store = new SqliteSessionStore(database)
    const token = await store.create({ ...claims, roles: ['operator'] }, 60)
    const [first, second] = await Promise.all([store.consume(token.token), store.consume(token.token)])
    expect(first).toMatchObject({ principalId: claims.principalId, roles: ['operator'] })
    expect(second).toBeUndefined()
    await expect(store.resolve(token.token)).resolves.toBeUndefined()
  })

  it('redeems a one-time token into its session in one step (SQLite)', async () => {
    const database = new SqliteDatabase()
    track(database)
    const store = new SqliteSessionStore(database)
    const token = await store.create({ ...claims, roles: ['operator'] }, 60)

    const session = await store.redeem(token.token)
    expect(session).toBeDefined()
    expect(session!.token).not.toBe(token.token)
    // The one-time token is consumed, and the minted session is live.
    await expect(store.resolve(token.token)).resolves.toBeUndefined()
    await expect(store.resolve(session!.token)).resolves.toMatchObject({
      principalId: claims.principalId,
      roles: ['operator'],
    })
    await expect(store.redeem(token.token)).resolves.toBeUndefined()
  })

  it('does not redeem the token for a different named principal (SQLite)', async () => {
    const database = new SqliteDatabase()
    track(database)
    const store = new SqliteSessionStore(database)
    const token = await store.create({ ...claims, roles: ['operator'] }, 60)

    await expect(store.redeem(token.token, undefined, 'someone-else@acme.test')).resolves.toBeUndefined()
    // A named-principal mismatch burns the token, exactly as the old
    // consume-then-compare path did: the secret must not be replayable.
    await expect(store.redeem(token.token)).resolves.toBeUndefined()
  })

  it('cannot redeem a one-time token after the principal is revoked (SQLite)', async () => {
    const database = new SqliteDatabase()
    track(database)
    const store = new SqliteSessionStore(database)
    const token = await store.create({ ...claims, roles: ['operator'] }, 60)

    // Revocation deletes every stored token for the subject, including the
    // one-time token that has not been redeemed yet.
    await store.revokeAllForSubject(claims.principalId)
    await expect(store.redeem(token.token)).resolves.toBeUndefined()
  })

  it('redeems a one-time token into its session (memory)', async () => {
    const store = new MemorySessionStore()
    const token = await store.create({ ...claims, roles: ['viewer'] }, 60)
    const session = await store.redeem(token.token)
    expect(session).toBeDefined()
    await expect(store.resolve(token.token)).resolves.toBeUndefined()
    await expect(store.resolve(session!.token)).resolves.toMatchObject({ roles: ['viewer'] })
    await expect(store.redeem(token.token)).resolves.toBeUndefined()
  })

  it('carries the credential path into the subject scope', async () => {
    const store = new MemorySessionStore()
    const session = await store.create({
      ...claims,
      path: 'acme/eu/gateway',
    })
    // D26: a materialized path is the scope authority. Dropping it here made
    // the console authorize a different scope from the data plane.
    await expect(store.resolve(session.token)).resolves.toMatchObject({
      scope: { orgId: 'acme', path: 'acme/eu/gateway' },
    })
  })

  it('a shared SQLite store is visible to a second instance and survives a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-session-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')

    const first = new SqliteDatabase(path)
    track(first)
    const session = await new SqliteSessionStore(first).create(claims)

    // A second instance over the same file, in the shape of a load-balanced
    // pair.
    const second = new SqliteDatabase(path)
    track(second)
    await expect(new SqliteSessionStore(second).resolve(session.token))
      .resolves.toMatchObject({ principalId: 'admin@acme.test' })

    // A restart: close the file and open it again.
    await first.close()
    const restarted = new SqliteDatabase(path)
    track(restarted)
    await expect(new SqliteSessionStore(restarted).resolve(session.token))
      .resolves.toMatchObject({ principalId: 'admin@acme.test' })
  })

  it('revoking on one instance is a 401 on the other', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-session-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')
    const first = new SqliteDatabase(path)
    track(first)
    const second = new SqliteDatabase(path)
    track(second)
    const one = new SqliteSessionStore(first)
    const two = new SqliteSessionStore(second)
    const session = await one.create(claims)

    await one.revoke(session.token)
    await expect(two.resolve(session.token)).resolves.toBeUndefined()
  })


  it('touch slides the expiry forward', async () => {
    let now = 1_000_000
    const store = new MemorySessionStore(() => now)
    const session = await store.create(claims, 60)
    now += 50_000
    const touched = await store.touch(session.token, 60)
    expect(touched?.expiresAt).toBe(now + 60_000)
    now += 50_000
    // It would have expired without the touch.
    await expect(store.resolve(session.token)).resolves.toBeDefined()
  })

  it('revokeAllForSubject invalidates every session after a role change', async () => {
    const store = new SqliteSessionStore(new SqliteDatabase(':memory:'))
    const first = await store.create(claims)
    const second = await store.create({ ...claims, departmentId: 'eng' })
    const other = await store.create({ ...claims, principalId: 'other@acme.test' })

    await expect(store.revokeAllForSubject('admin@acme.test', 'acme')).resolves.toBe(2)
    await expect(store.resolve(first.token)).resolves.toBeUndefined()
    await expect(store.resolve(second.token)).resolves.toBeUndefined()
    await expect(store.resolve(other.token)).resolves.toBeDefined()
    await expect(store.revokeAllForSubject('nobody', 'acme')).resolves.toBe(0)
  })

  it('prune removes only expired rows', async () => {
    const database = new SqliteDatabase(':memory:')
    let now = 1_000_000
    const store = new SqliteSessionStore(database, { clock: () => now })
    const stale = await store.create(claims, 10)
    const live = await store.create(claims, DEFAULT_SESSION_TTL_SECONDS)
    now += 11_000
    await expect(store.prune()).resolves.toBe(1)
    await expect(store.resolve(stale.token)).resolves.toBeUndefined()
    await expect(store.resolve(live.token)).resolves.toBeDefined()
  })
})
