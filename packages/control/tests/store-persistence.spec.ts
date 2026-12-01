// SPDX-License-Identifier: Apache-2.0
/**
 * The control-plane store's persistence properties.
 *
 * These are the miss paths the happy-path suites never reach: a migration run
 * twice over the same file, a row that survives a close and re-open, a unique
 * constraint that rolls its transaction back, an update or delete that names
 * no row, a price write held by the reconciliation freeze, and the SQL seam's
 * own error paths. Every test drives the store directly against a temporary
 * `node:sqlite` database; no listener is started.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CatalogFrozenError,
  ControlPlaneStore,
  MemorySessionStore,
  POSTGRES_DIALECT,
  PostgresDatabase,
  SQLITE_DIALECT,
  SqliteDatabase,
  SqliteSessionStore,
} from '@aifudogs/gateway-control'
import type { PostgresDriver } from '@aifudogs/gateway-control'
import { systemTimezone } from '@aifudogs/gateway-budget'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import type { VirtualKeyRecord } from '@aifudogs/gateway-identity'
import type { AbacRule } from '@aifudogs/gateway-policy'

/** The instant the store's clock is pinned to. */
const NOW = new Date('2026-11-13T09:00:00.000Z')

const scope = { orgId: 'acme' }

const claims = {
  principalId: 'admin@acme.test',
  principalType: 'user' as const,
  orgId: 'acme',
  roles: ['admin'],
}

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

/** A migrated store with deterministic ids and clock. */
async function migrated(path = ':memory:'): Promise<{ database: SqliteDatabase; store: ControlPlaneStore }> {
  const database = new SqliteDatabase(path)
  track(database)
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database, {
    id: (() => {
      let counter = 0
      return () => `id-${++counter}`
    })(),
    now: () => NOW,
  })
  return { database, store }
}

/** One shipped usage row. */
function row(overrides: Partial<LedgerRecord> & { requestId: string; completedAt: string }): LedgerRecord {
  return {
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: overrides.completedAt,
    durationMs: 1,
    costMicros: 0,
    ...overrides,
  } as LedgerRecord
}

describe('the control-plane schema migration', () => {
  it('runs twice without disturbing a committed row', async () => {
    const { database, store } = await migrated()
    const created = await store.createOrganization('Acme')
    await ControlPlaneStore.migrate(database)
    await expect(store.getOrganization(created.id)).resolves.toEqual(created)
    await expect(store.listOrganizations()).resolves.toHaveLength(1)
  })

  it('checks the Postgres information schema before altering a column', async () => {
    const execs: string[] = []
    const driver: PostgresDriver = {
      async query<T>(_sql: string, params: readonly unknown[]): Promise<T[]> {
        const table = params[0]
        return (table === 'admin_audit' ? [{ column_name: 'scope' }] : [{ column_name: 'id' }]) as unknown as T[]
      },
      async exec(sql: string): Promise<void> {
        execs.push(sql)
      },
      async close(): Promise<void> {},
    }
    await ControlPlaneStore.migrate(new PostgresDatabase(driver))
    expect(execs.some(sql => sql.includes('CREATE TABLE IF NOT EXISTS admin_audit'))).toBe(true)
    // The reported column is present, so the table is left alone.
    expect(execs.some(sql => sql.includes('ALTER TABLE admin_audit'))).toBe(false)
    expect(execs.some(sql => sql.includes('ALTER TABLE delegations ADD COLUMN project_id TEXT'))).toBe(true)
  })

  it('migrates a legacy application and skips one whose project is gone', async () => {
    const database = new SqliteDatabase(':memory:')
    track(database)
    await ControlPlaneStore.migrate(database)
    await database.run("INSERT INTO departments (id, org_id, name) VALUES ('eng', 'acme', 'Engineering')")
    await database.run("INSERT INTO teams (id, org_id, department_id, name) VALUES ('platform', 'acme', 'eng', 'Platform')")
    await database.run("INSERT INTO projects (id, org_id, department_id, team_id, name) VALUES ('gateway', 'acme', 'eng', 'platform', 'Gateway')")
    await database.run("INSERT INTO applications (id, org_id, department_id, team_id, project_id, name) VALUES ('console', 'acme', 'eng', 'platform', 'gateway', 'Console')")
    await database.run("INSERT INTO applications (id, org_id, department_id, team_id, project_id, name) VALUES ('orphan', 'acme', 'eng', 'platform', 'ghost', 'Orphan')")

    const store = new ControlPlaneStore(database)
    await store.listDepartments(scope)

    // The backfill replaces the legacy id with a UUID and rebuilds the paired
    // path, so the row is found by name and its path ends with `<slug>/<uuid>`.
    const consoleUnit = await database.get<{ path: string; id: string }>(
      'SELECT path, id FROM org_unit WHERE org_id = ? AND name = ?',
      ['acme', 'Console'],
    )
    expect(consoleUnit?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    expect(consoleUnit?.path).toMatch(
      /^acme\/engineering\/[0-9a-f-]+\/platform\/[0-9a-f-]+\/gateway\/[0-9a-f-]+\/console\/[0-9a-f-]+$/,
    )
    expect(consoleUnit?.path?.endsWith(`/console/${consoleUnit?.id}`)).toBe(true)
    // The orphan names a project that does not exist; it is skipped, not written
    // under a path that would never resolve.
    const orphan = await database.get<{ id: string }>(
      'SELECT id FROM org_unit WHERE org_id = ? AND id = ?',
      ['acme', 'orphan'],
    )
    expect(orphan).toBeUndefined()
  })
})

describe('the organization rows', () => {
  it('creates, reads, and lists organizations in name order', async () => {
    const { store } = await migrated()
    const globex = await store.createOrganization('Globex')
    const acme = await store.createOrganization('Acme')
    expect(acme).toEqual({ id: 'id-2', name: 'Acme', createdAt: NOW.toISOString() })
    expect(globex.id).toBe('id-1')
    expect((await store.listOrganizations()).map(org => org.name)).toEqual(['Acme', 'Globex'])
    await expect(store.getOrganization(acme.id)).resolves.toEqual(acme)
    await expect(store.getOrganization('missing')).resolves.toBeUndefined()
  })

  it('keeps a committed row across a close and re-open', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-store-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')
    const first = new SqliteDatabase(path)
    track(first)
    await ControlPlaneStore.migrate(first)
    const created = await new ControlPlaneStore(first, { id: () => 'org-1', now: () => NOW })
      .createOrganization('Acme')
    await first.close()

    const reopened = new SqliteDatabase(path)
    track(reopened)
    await ControlPlaneStore.migrate(reopened)
    await expect(new ControlPlaneStore(reopened).getOrganization(created.id)).resolves.toEqual(created)
  })
})

describe('the org tree and delegation lookups', () => {
  it('filters applications to the project it names', async () => {
    const { store } = await migrated()
    await store.createDepartment(scope, { id: 'eng', name: 'Engineering' })
    await store.createTeam(scope, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await store.createProject(scope, { id: 'gateway', departmentId: 'eng', teamId: 'platform', name: 'Gateway' })
    await store.createProject(scope, { id: 'infra', departmentId: 'eng', teamId: 'platform', name: 'Infra' })
    await store.createApplication(scope, {
      id: 'console', departmentId: 'eng', teamId: 'platform', projectId: 'gateway', name: 'Console',
    })
    await store.createApplication(scope, {
      id: 'ops', departmentId: 'eng', teamId: 'platform', projectId: 'infra', name: 'Ops',
    })

    await expect(store.listApplications(scope, 'gateway')).resolves.toMatchObject([{ id: 'console' }])
    await expect(store.listApplications(scope, 'infra')).resolves.toMatchObject([{ id: 'ops' }])
    await expect(store.listApplications(scope, 'missing')).resolves.toEqual([])
  })

  it('reports whether a tenant row exists', async () => {
    const { store } = await migrated()
    await store.createDelegation(scope, { id: 'd1', principalId: 'u1', role: 'admin' })
    await expect(store.exists('delegations', 'acme', 'd1')).resolves.toBe(true)
    await expect(store.exists('delegations', 'globex', 'd1')).resolves.toBe(false)
    await expect(store.exists('delegations', 'acme', 'missing')).resolves.toBe(false)
  })




})

describe('the budget configuration', () => {
  it('stores an IANA timezone and moves the config version', async () => {
    const { store } = await migrated()
    await expect(store.budgetVersion(scope)).resolves.toBe(0)
    await expect(store.setBudgetTimezone(scope, 'Europe/Berlin')).resolves.toBe(1)
    await expect(store.budgetTimezone(scope)).resolves.toBe('Europe/Berlin')
    await expect(store.setBudgetTimezone(scope, 'Asia/Tokyo')).resolves.toBe(2)
    await expect(store.budgetTimezone(scope)).resolves.toBe('Asia/Tokyo')
  })

  it('refuses an unknown timezone without writing a row', async () => {
    const { store } = await migrated()
    await expect(store.setBudgetTimezone(scope, 'Mars/Olympus')).rejects.toThrow(/IANA timezone/)
    await expect(store.budgetVersion(scope)).resolves.toBe(0)
    // Decision 3 (2026-11-14): an organization with no setting of its own
    // inherits the host's zone, not UTC.
    await expect(store.budgetTimezone(scope)).resolves.toBe(systemTimezone())
    await expect(store.budgetSnapshot(scope)).resolves.toMatchObject({
      timezones: { [scope.orgId]: systemTimezone() },
    })
  })

  it('falls back to the gateway timezone, while an org override still wins', async () => {
    const database = new SqliteDatabase(':memory:')
    track(database)
    await ControlPlaneStore.migrate(database)
    // Deliberately not the host zone (this runner is Asia/Shanghai): a fallback
    // equal to the host would pass even if the option were ignored.
    const store = new ControlPlaneStore(database, { timezone: 'America/New_York' })

    await expect(store.budgetTimezone(scope)).resolves.toBe('America/New_York')
    await expect(store.budgetSnapshot(scope)).resolves.toMatchObject({
      timezones: { [scope.orgId]: 'America/New_York' },
    })

    await store.setBudgetTimezone(scope, 'Europe/Berlin')
    await expect(store.budgetTimezone(scope)).resolves.toBe('Europe/Berlin')
    await expect(store.budgetSnapshot(scope)).resolves.toMatchObject({
      timezones: { [scope.orgId]: 'Europe/Berlin' },
    })
  })

  it('refuses a budget tag with no name', async () => {
    const { store } = await migrated()
    await expect(store.createBudgetTag(scope, { name: '' })).rejects.toThrow(/needs a name/)
    await expect(store.listBudgetTags(scope)).resolves.toEqual([])
  })

  it('deletes a tag and bumps the version only when a row was removed', async () => {
    const { store } = await migrated()
    const tag = await store.createBudgetTag(scope, { id: 'bt', name: 'Batch' })
    await expect(store.budgetVersion(scope)).resolves.toBe(1)
    await expect(store.deleteBudgetTag(scope, 'missing')).resolves.toBe(false)
    await expect(store.budgetVersion(scope)).resolves.toBe(1)
    await expect(store.deleteBudgetTag(scope, tag.id)).resolves.toBe(true)
    await expect(store.budgetVersion(scope)).resolves.toBe(2)
  })
})

describe('the budget limits', () => {
  it('refuses a limit with neither threshold', async () => {
    const { store } = await migrated()
    await expect(store.createBudgetLimit(scope, {
      targetKind: 'principal',
      targetId: 'svc-1',
      window: 'daily',
    })).rejects.toThrow(/warning or a hard threshold/)
  })

  it('refuses a threshold that is not a non-negative safe integer', async () => {
    const { store } = await migrated()
    await expect(store.createBudgetLimit(scope, {
      targetKind: 'principal', targetId: 'svc-1', window: 'daily', warnMicros: -1, hardMicros: 10,
    })).rejects.toThrow(/non-negative integer/)
    await expect(store.createBudgetLimit(scope, {
      targetKind: 'principal', targetId: 'svc-1', window: 'daily', hardMicros: 1.5,
    })).rejects.toThrow(/non-negative integer/)
  })

  it('refuses a limit over a key that does not exist', async () => {
    const { store } = await migrated()
    await expect(store.createBudgetLimit(scope, {
      targetKind: 'key', targetId: 'missing-key', window: 'daily', hardMicros: 1_000,
    })).rejects.toThrow(/no virtual key/)
  })

  it('refuses a duplicate target and window and rolls the write back', async () => {
    const { store } = await migrated()
    await store.createBudgetLimit(scope, {
      id: 'l1', targetKind: 'principal', targetId: 'svc-1', window: 'daily', hardMicros: 1_000,
    })
    const version = await store.budgetVersion(scope)
    await expect(store.createBudgetLimit(scope, {
      id: 'l2', targetKind: 'principal', targetId: 'svc-1', window: 'daily', hardMicros: 2_000,
    })).rejects.toThrow()
    await expect(store.budgetVersion(scope)).resolves.toBe(version)
    await expect(store.listBudgetLimits(scope)).resolves.toHaveLength(1)
  })

  it('removes a threshold in an update and reports a missing limit', async () => {
    const { store } = await migrated()
    await store.createBudgetLimit(scope, {
      id: 'l1', targetKind: 'principal', targetId: 'svc-1', window: 'daily', warnMicros: 100, hardMicros: 1_000,
    })
    const updated = await store.updateBudgetLimit(scope, 'l1', { hardMicros: null })
    expect(updated).toMatchObject({ id: 'l1', warnMicros: 100 })
    expect(updated?.hardMicros).toBeUndefined()
    await expect(store.updateBudgetLimit(scope, 'missing', { hardMicros: 1 })).resolves.toBeUndefined()
  })

  it('refuses an update that would remove every threshold', async () => {
    const { store } = await migrated()
    await store.createBudgetLimit(scope, {
      id: 'l1', targetKind: 'principal', targetId: 'svc-1', window: 'daily', hardMicros: 1_000,
    })
    await expect(store.updateBudgetLimit(scope, 'l1', { hardMicros: null }))
      .rejects.toThrow(/warning or a hard threshold/)
  })

  it('refuses an updated threshold that is not a non-negative safe integer', async () => {
    const { store } = await migrated()
    await store.createBudgetLimit(scope, {
      id: 'l1', targetKind: 'principal', targetId: 'svc-1', window: 'daily', warnMicros: 100, hardMicros: 1_000,
    })
    await expect(store.updateBudgetLimit(scope, 'l1', { warnMicros: -5 })).rejects.toThrow(/non-negative integer/)
  })

  it('refuses an updated warning at or above the hard threshold', async () => {
    const { store } = await migrated()
    await store.createBudgetLimit(scope, {
      id: 'l1', targetKind: 'principal', targetId: 'svc-1', window: 'daily', warnMicros: 100, hardMicros: 1_000,
    })
    await expect(store.updateBudgetLimit(scope, 'l1', { warnMicros: 1_000 }))
      .rejects.toThrow(/warning threshold must be below/)
  })
})

describe('the rate limits', () => {
  it('refuses a rate limit whose value is not positive', async () => {
    const { store } = await migrated()
    await expect(store.createRateLimit(scope, {
      targetKind: 'principal', targetId: 'svc-1', rpm: 0,
    })).rejects.toThrow(/positive integer/)
    await expect(store.createRateLimit(scope, {
      targetKind: 'principal', targetId: 'svc-1', tpm: -5,
    })).rejects.toThrow(/positive integer/)
  })

  it('refuses a rate limit with neither an RPM nor a TPM value', async () => {
    const { store } = await migrated()
    await expect(store.createRateLimit(scope, {
      targetKind: 'principal', targetId: 'svc-1',
    })).rejects.toThrow(/needs an RPM or a TPM/)
  })

  it('updates and clears a rate-limit value in place', async () => {
    const { store } = await migrated()
    const created = await store.createRateLimit(scope, {
      id: 'rl1', targetKind: 'principal', targetId: 'svc-1', rpm: 60,
    })
    expect(created).toMatchObject({ id: 'rl1', rpm: 60 })
    expect(created.tpm).toBeUndefined()

    const updated = await store.updateRateLimit(scope, 'rl1', { tpm: 1_000 })
    expect(updated).toMatchObject({ id: 'rl1', rpm: 60, tpm: 1_000 })

    const cleared = await store.updateRateLimit(scope, 'rl1', { rpm: null })
    expect(cleared).toMatchObject({ id: 'rl1', tpm: 1_000 })
    expect(cleared?.rpm).toBeUndefined()

    const version = await store.budgetVersion(scope)
    await store.updateRateLimit(scope, 'rl1', { tpm: 2_000 })
    await expect(store.budgetVersion(scope)).resolves.toBe(version + 1)
  })

  it('reports a missing rate limit on update and on delete', async () => {
    const { store } = await migrated()
    await expect(store.updateRateLimit(scope, 'missing', { rpm: 10 })).resolves.toBeUndefined()
    await expect(store.deleteRateLimit(scope, 'missing')).resolves.toBe(false)

    const created = await store.createRateLimit(scope, {
      id: 'rl1', targetKind: 'principal', targetId: 'svc-1', rpm: 60,
    })
    const version = await store.budgetVersion(scope)
    await expect(store.deleteRateLimit(scope, created.id)).resolves.toBe(true)
    await expect(store.budgetVersion(scope)).resolves.toBe(version + 1)
    await expect(store.listRateLimits(scope)).resolves.toEqual([])
  })

  it('refuses an update that leaves no rate-limit value', async () => {
    const { store } = await migrated()
    await store.createRateLimit(scope, { id: 'rl1', targetKind: 'principal', targetId: 'svc-1', rpm: 60 })
    await expect(store.updateRateLimit(scope, 'rl1', { rpm: null }))
      .rejects.toThrow(/needs an RPM or a TPM/)
    await expect(store.updateRateLimit(scope, 'rl1', { tpm: 0 })).rejects.toThrow(/positive integer/)
  })
})

describe('the budget exceptions', () => {
  it('refuses an exception whose amount is not positive', async () => {
    const { store } = await migrated()
    await expect(store.createBudgetException(scope, {
      targetKind: 'principal', targetId: 'svc-1', window: 'daily', extraMicros: 0, expiresAt: '2026-12-01T00:00:00.000Z',
    })).rejects.toThrow(/positive amount/)
    await expect(store.createBudgetException(scope, {
      targetKind: 'principal', targetId: 'svc-1', window: 'daily', extraMicros: -100, expiresAt: '2026-12-01T00:00:00.000Z',
    })).rejects.toThrow(/positive amount/)
  })

  it('refuses an exception with a malformed expiry', async () => {
    const { store } = await migrated()
    await expect(store.createBudgetException(scope, {
      targetKind: 'principal', targetId: 'svc-1', window: 'daily', extraMicros: 500, expiresAt: 'tomorrow',
    })).rejects.toThrow(/ISO 8601 expiry/)
  })

  it('stores, lists, and deletes an exception', async () => {
    const { store } = await migrated()
    const created = await store.createBudgetException(scope, {
      id: 'ex1',
      targetKind: 'principal',
      targetId: 'svc-1',
      window: 'daily',
      extraMicros: 500,
      expiresAt: '2026-12-01T00:00:00.000Z',
    })
    expect(created).toMatchObject({ id: 'ex1', extraMicros: 500 })
    await expect(store.listBudgetExceptions(scope)).resolves.toHaveLength(1)
    await expect(store.deleteBudgetException(scope, 'missing')).resolves.toBe(false)
    await expect(store.deleteBudgetException(scope, 'ex1')).resolves.toBe(true)
    await expect(store.listBudgetExceptions(scope)).resolves.toEqual([])
  })
})

describe('the durable service-account revocations', () => {
  it('refuses an incomplete revocation', async () => {
    const { store } = await migrated()
    await expect(store.revokeServiceAccount(scope, {
      jti: '', principalId: 'svc-1', expiresAt: '2026-12-01T00:00:00.000Z',
    })).rejects.toThrow(/needs a jti/)
    await expect(store.revokeServiceAccount(scope, {
      jti: 'j1', principalId: '', expiresAt: '2026-12-01T00:00:00.000Z',
    })).rejects.toThrow(/needs a principal id/)
    await expect(store.revokeServiceAccount(scope, {
      jti: 'j1', principalId: 'svc-1', expiresAt: 'soon',
    })).rejects.toThrow(/ISO 8601 expiry/)
  })

  it('records, lists, and prunes a revocation', async () => {
    const { store } = await migrated()
    await store.revokeServiceAccount(scope, {
      jti: 'j1', principalId: 'svc-1', expiresAt: '2026-12-01T00:00:00.000Z', reason: 'rotated',
    })
    await store.revokeServiceAccount(scope, {
      jti: 'j2', principalId: 'svc-1', expiresAt: '2026-11-01T00:00:00.000Z',
    })

    await expect(store.isServiceAccountRevoked(scope, 'j1')).resolves.toBe(true)
    await expect(store.isServiceAccountRevoked(scope, 'missing')).resolves.toBe(false)
    const rows = await store.listServiceAccountRevocations(scope)
    expect(rows.find(entry => entry.jti === 'j1')?.reason).toBe('rotated')
    expect(rows.find(entry => entry.jti === 'j2')?.reason).toBeUndefined()

    // The pinned clock is 2026-11-13: j2's assertion has expired, j1's has not.
    await expect(store.pruneServiceAccountRevocations(scope)).resolves.toBe(1)
    await expect(store.isServiceAccountRevoked(scope, 'j2')).resolves.toBe(false)
    await expect(store.isServiceAccountRevoked(scope, 'j1')).resolves.toBe(true)
  })
})

describe('the shipped usage rows', () => {
  it('rolls back every row when one row is invalid', async () => {
    const { store } = await migrated()
    const valid = row({ requestId: 'r1', completedAt: '2026-11-13T08:00:00.000Z' })

    await expect(store.upsertUsage(scope, [valid, { ...valid, requestId: '' }]))
      .rejects.toThrow(/request id/)
    await expect(store.usageCount(scope)).resolves.toBe(0)

    await expect(store.upsertUsage(scope, [valid, { ...valid, requestId: 'r2', completedAt: 'not-an-instant' }]))
      .rejects.toThrow(/completion instant/)
    await expect(store.usageCount(scope)).resolves.toBe(0)
  })

  it('upserts a retried request id instead of duplicating it', async () => {
    const { store } = await migrated()
    await store.upsertUsage(scope, [row({ requestId: 'r1', completedAt: '2026-11-13T08:00:00.000Z', costMicros: 1 })])
    await store.upsertUsage(scope, [row({ requestId: 'r1', completedAt: '2026-11-13T08:00:00.000Z', costMicros: 2 })])

    await expect(store.usageCount(scope)).resolves.toBe(1)
    const records = await store.usageRecords(scope, '2026-11-13T00:00:00.000Z', '2026-11-14T00:00:00.000Z')
    expect(records).toHaveLength(1)
    expect(records[0]?.costMicros).toBe(2)
  })

  it('sums the exact serialized byte length of the ledger', async () => {
    const { store } = await migrated()
    const first = row({ requestId: 'r1', completedAt: '2026-11-13T08:00:00.000Z' })
    const second = row({ requestId: 'r2', completedAt: '2026-11-13T09:00:00.000Z' })
    await store.upsertUsage(scope, [first, second])
    const expected = [first, second].reduce(
      (sum, record) => sum + Buffer.byteLength(JSON.stringify(record), 'utf8'), 0,
    )
    await expect(store.usageSummary(scope)).resolves.toMatchObject({ count: 2, sizeBytes: expected })
  })

  it('backfills byte lengths for rows written before the column existed', async () => {
    const { database, store } = await migrated()
    const legacy = row({ requestId: 'legacy', completedAt: '2026-11-13T08:00:00.000Z' })
    await store.upsertUsage(scope, [legacy])
    await database.exec("UPDATE usage_record SET payload_bytes = 0 WHERE request_id = 'legacy'")
    await ControlPlaneStore.migrate(database)
    const expected = Buffer.byteLength(JSON.stringify(legacy), 'utf8')
    await expect(store.usageSummary(scope)).resolves.toMatchObject({ count: 1, sizeBytes: expected })
  })

  it('reads a half-open window in completion order', async () => {
    const { store } = await migrated()
    await store.upsertUsage(scope, [
      row({ requestId: 'before', completedAt: '2026-11-01T09:00:00.000Z' }),
      row({ requestId: 'late', completedAt: '2026-11-01T10:30:00.000Z' }),
      row({ requestId: 'early', completedAt: '2026-11-01T10:00:00.000Z' }),
      row({ requestId: 'at-to', completedAt: '2026-11-01T11:00:00.000Z' }),
    ])
    const records = await store.usageRecords(scope, '2026-11-01T10:00:00.000Z', '2026-11-01T11:00:00.000Z')
    expect(records.map(entry => entry.requestId)).toEqual(['early', 'late'])
  })
})

describe('the budget consumption roll-up attribution', () => {
  it('counts a key limit by key id and a principal limit by principal id', async () => {
    const { database, store } = await migrated()
    await database.run(
      'INSERT INTO virtual_key (org_id, id, payload, updated_at) VALUES (?, ?, ?, ?)',
      ['acme', 'key-1', '{}', NOW.toISOString()],
    )
    await store.createBudgetLimit(scope, {
      id: 'l-key', targetKind: 'key', targetId: 'key-1', window: 'daily', hardMicros: 10_000,
    })
    await store.createBudgetLimit(scope, {
      id: 'l-principal', targetKind: 'principal', targetId: 'svc-1', window: 'daily', hardMicros: 10_000,
    })
    await store.upsertUsage(scope, [
      row({
        requestId: 'r1',
        completedAt: '2026-11-13T08:00:00.000Z',
        costMicros: 100,
        attribution: { orgId: 'acme', keyId: 'key-1', principalId: 'svc-1' },
      }),
      row({
        requestId: 'r2',
        completedAt: '2026-11-13T08:10:00.000Z',
        costMicros: 200,
        attribution: { orgId: 'acme', keyId: 'key-2', principalId: 'svc-1' },
      }),
      // No attribution at all: neither limit may absorb it.
      row({ requestId: 'r3', completedAt: '2026-11-13T08:20:00.000Z', costMicros: 400 }),
    ])

    const entries = await store.budgetConsumption(scope, NOW)
    expect(entries.find(entry => entry.targetKind === 'key'))
      .toMatchObject({ targetId: 'key-1', spentMicros: 100, requests: 1, windowStart: '2026-11-13' })
    expect(entries.find(entry => entry.targetKind === 'principal'))
      .toMatchObject({ targetId: 'svc-1', spentMicros: 300, requests: 2, windowStart: '2026-11-13' })
  })
})

describe('the price-write hold', () => {
  it('refuses a moved rate card while frozen and accepts an unchanged one', async () => {
    const { database, store } = await migrated()
    await store.saveCatalog(scope, { generatedAt: 'a', rateCard: { version: 'v1', skus: { a: { in: 1 } } } })
    await database.run(
      'INSERT INTO price_freeze (org_id, frozen, reason, period, run_id, drift, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?)',
      ['acme', 'drift', '2026-10', 'run-1', 0.042, NOW.toISOString()],
    )

    const error = await store.saveCatalog(scope, {
      generatedAt: 'b',
      rateCard: { version: 'v2', skus: { a: { in: 2 } } },
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogFrozenError)
    expect((error as CatalogFrozenError).freeze).toMatchObject({
      frozen: true,
      reason: 'drift',
      period: '2026-10',
      runId: 'run-1',
      drift: 0.042,
    })

    // A report whose rate card is unchanged is a restart, not a price change.
    await expect(store.saveCatalog(scope, {
      generatedAt: 'c',
      rateCard: { skus: { a: { in: 1 } }, version: 'v1' },
    })).resolves.toBeUndefined()
    await expect(store.loadCatalog(scope)).resolves.toMatchObject({ generatedAt: 'c' })

    await database.run('UPDATE price_freeze SET frozen = 0 WHERE org_id = ?', ['acme'])
    await expect(store.saveCatalog(scope, {
      generatedAt: 'd',
      rateCard: { version: 'v2', skus: { a: { in: 2 } } },
    })).resolves.toBeUndefined()
    await expect(store.loadCatalog(scope)).resolves.toMatchObject({ generatedAt: 'd' })
  })

  it('refuses a moved rate card under a freeze with no attribution', async () => {
    const { database, store } = await migrated()
    await store.saveCatalog(scope, { rateCard: { version: 'v1' } })
    await database.run(
      'INSERT INTO price_freeze (org_id, frozen, updated_at) VALUES (?, 1, ?)',
      ['acme', NOW.toISOString()],
    )

    const error = await store.saveCatalog(scope, { rateCard: { version: 'v2' } })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogFrozenError)
    expect((error as CatalogFrozenError).freeze).toEqual({ frozen: true })
  })
})

describe('the role mappings', () => {
  it('orders mappings by external role and scope, and refuses a duplicate', async () => {
    const { store } = await migrated()
    await store.createRoleMapping(scope, { id: 'm-beta', externalRole: 'beta', gatewayRole: 'user' })
    await store.createRoleMapping(scope, {
      id: 'm-alpha-dept', externalRole: 'alpha', gatewayRole: 'user', scope: 'acme/eng',
    })
    await store.createRoleMapping(scope, { id: 'm-alpha-org', externalRole: 'alpha', gatewayRole: 'admin' })

    const rows = await store.listRoleMappings(scope)
    expect(rows.map(entry => `${entry.externalRole}@${entry.scope}`)).toEqual([
      'alpha@acme',
      'alpha@acme/eng',
      'beta@acme',
    ])
    await expect(store.createRoleMapping(scope, {
      externalRole: 'alpha', gatewayRole: 'admin', scope: 'acme',
    })).rejects.toThrow(/already exists/)
    await expect(store.policyRoleMappings(scope)).resolves.toHaveLength(3)
  })

  it('refuses a mapping scope that is malformed or belongs to another organization', async () => {
    const { store } = await migrated()
    await expect(store.createRoleMapping(scope, {
      externalRole: 'x', gatewayRole: 'user', scope: 'nonsense/',
    })).rejects.toThrow(/well-formed scope/)
    await expect(store.createRoleMapping(scope, {
      externalRole: 'x', gatewayRole: 'user', scope: 'globex',
    })).rejects.toThrow(/authenticated organization/)
    await expect(store.createRoleMapping(scope, { externalRole: ' ', gatewayRole: 'user' }))
      .rejects.toThrow(/external role/)
    await expect(store.createRoleMapping(scope, { externalRole: 'x', gatewayRole: ' ' }))
      .rejects.toThrow(/gateway role/)
  })

  it('deletes a mapping and reports a missing one', async () => {
    const { store } = await migrated()
    await store.createRoleMapping(scope, { id: 'm1', externalRole: 'alpha', gatewayRole: 'user' })
    await expect(store.deleteRoleMapping(scope, 'm1')).resolves.toBe(true)
    await expect(store.deleteRoleMapping(scope, 'm1')).resolves.toBe(false)
  })
})

describe('the virtual key records', () => {
  it('stores a record for its own organization and refuses a foreign one', async () => {
    const { store } = await migrated()
    const record: VirtualKeyRecord = {
      id: 'key-1',
      name: 'CI',
      role: 'user',
      environment: 'live',
      principalId: 'svc-1',
      principalType: 'service_account',
      orgId: 'acme',
      roles: [],
      disabled: false,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      secrets: [{ hash: 'aa', salt: 'bb', createdAt: NOW.toISOString() }],
    }
    await store.saveKeyRecord(scope, record)
    await expect(store.getKeyRecord(scope, 'key-1')).resolves.toEqual(record)
    await expect(store.listKeyRecords(scope)).resolves.toEqual([record])

    await expect(store.saveKeyRecord(scope, { ...record, id: 'key-2', orgId: 'globex' }))
      .rejects.toThrow(/authenticated organization/)
    await expect(store.listKeyRecords(scope)).resolves.toHaveLength(1)
  })
})

describe('the ABAC rules', () => {
  it('refuses a rule the compiler could not accept, and stores one it could', async () => {
    const { store } = await migrated()
    const rule: AbacRule = { id: 'rule-1', effect: 'permit', when: {} }
    await expect(store.saveAbacRule(scope, { ...rule, id: '' })).rejects.toThrow(/needs an id/)
    await expect(store.saveAbacRule(scope, { ...rule, effect: 'maybe' as 'permit' }))
      .rejects.toThrow(/permit or forbid/)
    await expect(store.saveAbacRule(scope, { ...rule, when: undefined as never }))
      .rejects.toThrow(/condition object/)

    await expect(store.saveAbacRule(scope, rule)).resolves.toEqual(rule)
    await expect(store.listAbacRules(scope)).resolves.toEqual([rule])
    await expect(store.deleteAbacRule(scope, 'rule-1')).resolves.toBe(true)
    await expect(store.deleteAbacRule(scope, 'rule-1')).resolves.toBe(false)
  })
})

describe('the Postgres JSONB payloads', () => {
  it('returns a payload the driver already parsed', async () => {
    const driver: PostgresDriver = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('scim_directories')) return [{ payload: { users: ['a'] } }] as unknown as T[]
        if (sql.includes('usage_record')) return [{ payload: { requestId: 'r1' } }] as unknown as T[]
        if (sql.includes('catalog_snapshot')) return [{ payload: { rateCard: { version: 'v1' } } }] as unknown as T[]
        if (sql.includes('chargeback_statement')) return [{ payload: { period: '2026-10' } }] as unknown as T[]
        if (sql.includes('virtual_key')) return [{ payload: { id: 'k1' } }] as unknown as T[]
        if (sql.includes('abac_rule')) return [{ payload: { id: 'rule-1', effect: 'permit', when: {} } }] as unknown as T[]
        return [] as T[]
      },
      async exec(): Promise<void> {},
      async close(): Promise<void> {},
    }
    const store = new ControlPlaneStore(new PostgresDatabase(driver))

    await expect(store.loadScim(scope)).resolves.toEqual({ users: ['a'] })
    await expect(store.loadCatalog(scope)).resolves.toEqual({ rateCard: { version: 'v1' } })
    await expect(store.getChargebackStatement(scope, 'cb-1')).resolves.toEqual({ period: '2026-10' })
    await expect(store.listKeyRecords(scope)).resolves.toEqual([{ id: 'k1' }])
    await expect(store.getKeyRecord(scope, 'k1')).resolves.toEqual({ id: 'k1' })
    await expect(store.listAbacRules(scope)).resolves.toEqual([{ id: 'rule-1', effect: 'permit', when: {} }])
    await expect(store.usageRecords(scope, '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'))
      .resolves.toEqual([{ requestId: 'r1' }])
  })
})

describe('the SQL seam', () => {
  it('keeps each dialect\'s placeholder and column types', () => {
    expect(SQLITE_DIALECT.placeholder(7)).toBe('?')
    expect(SQLITE_DIALECT.supportsReturning).toBe(false)
    expect(POSTGRES_DIALECT.placeholder(0)).toBe('$1')
    expect(POSTGRES_DIALECT.placeholder(2)).toBe('$3')
    expect(POSTGRES_DIALECT.types.integer).toBe('BIGINT')
  })

  it('coerces a row count the driver reports as a string', async () => {
    const counts: Array<string | number | undefined> = ['3', 5, undefined]
    let call = 0
    const database = new PostgresDatabase({
      async query<T>(): Promise<T[]> {
        const count = counts[call++]
        return (count === undefined ? [] : [{ count }]) as unknown as T[]
      },
      async exec(): Promise<void> {},
      async close(): Promise<void> {},
    })
    await expect(database.run('UPDATE t SET x = ?')).resolves.toBe(3)
    await expect(database.run('UPDATE t SET x = ?')).resolves.toBe(5)
    await expect(database.run('UPDATE t SET x = ?')).resolves.toBe(0)
  })

  it('commits a Postgres transaction and rolls it back on failure', async () => {
    const statements: string[] = []
    const database = new PostgresDatabase({
      async query<T>(): Promise<T[]> {
        return [] as T[]
      },
      async exec(sql: string): Promise<void> {
        statements.push(sql)
      },
      async close(): Promise<void> {},
    })
    await expect(database.transaction(async () => 'committed')).resolves.toBe('committed')
    expect(statements).toEqual(['BEGIN', 'COMMIT'])
    await expect(database.transaction(async () => {
      throw new Error('write failed')
    })).rejects.toThrow('write failed')
    expect(statements).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK'])
  })

  it('delegates exec, all, get, and close to the Postgres driver', async () => {
    const calls: string[] = []
    let closed = false
    const database = new PostgresDatabase({
      async query<T>(sql: string): Promise<T[]> {
        calls.push(sql)
        return (sql.startsWith('SELECT one') ? [{ id: 'row' }] : []) as unknown as T[]
      },
      async exec(sql: string): Promise<void> {
        calls.push(sql)
      },
      async close(): Promise<void> {
        closed = true
      },
    })
    await database.exec('PRAGMA x')
    await expect(database.all('SELECT many')).resolves.toEqual([])
    await expect(database.get('SELECT one')).resolves.toEqual({ id: 'row' })
    await expect(database.get('SELECT none')).resolves.toBeUndefined()
    await database.close()
    expect(calls).toEqual(['PRAGMA x', 'SELECT many', 'SELECT one', 'SELECT none'])
    expect(closed).toBe(true)
  })
})

describe('the admin session store', () => {
  it('carries every scope segment of the claims into the subject', async () => {
    const store = new MemorySessionStore()
    const session = await store.create({
      principalId: 'admin@acme.test',
      principalType: 'service_account',
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'console',
      roles: ['admin'],
    })
    await expect(store.resolve(session.token)).resolves.toEqual({
      principalId: 'admin@acme.test',
      principalType: 'service_account',
      scope: {
        orgId: 'acme',
        departmentId: 'eng',
        teamId: 'platform',
        projectId: 'gateway',
        applicationId: 'console',
      },
      roles: ['admin'],
      attributes: {},
    })
  })

  it('forgets a session that expires before a touch', async () => {
    let now = 1_000_000
    const store = new MemorySessionStore(() => now)
    const session = await store.create(claims, 10)
    now += 10_001
    await expect(store.touch(session.token)).resolves.toBeUndefined()
    await expect(store.resolve(session.token)).resolves.toBeUndefined()
    await expect(store.touch('missing')).resolves.toBeUndefined()
  })

  it("revokes a principal's sessions across organizations", async () => {
    const store = new MemorySessionStore()
    const acme = await store.create(claims)
    const globex = await store.create({ ...claims, orgId: 'globex' })
    const other = await store.create({ ...claims, principalId: 'other@acme.test' })
    await expect(store.revokeAllForSubject(claims.principalId)).resolves.toBe(2)
    await expect(store.resolve(acme.token)).resolves.toBeUndefined()
    await expect(store.resolve(globex.token)).resolves.toBeUndefined()
    await expect(store.resolve(other.token)).resolves.toBeDefined()
  })

  it('slides a SQLite session expiry and survives a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-session-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'control.sqlite')
    let now = 1_000_000
    const first = new SqliteDatabase(path)
    track(first)
    const session = await new SqliteSessionStore(first, { clock: () => now }).create(claims, 60)

    now += 50_000
    const touched = await new SqliteSessionStore(first, { clock: () => now }).touch(session.token)
    // No ttl is given, so the session keeps the lifetime it was minted with.
    expect(touched?.expiresAt).toBe(now + 60_000)

    await first.close()
    const reopened = new SqliteDatabase(path)
    track(reopened)
    const store = new SqliteSessionStore(reopened, { clock: () => now })
    await expect(store.resolve(session.token)).resolves.toMatchObject({ principalId: claims.principalId })
    await expect(store.touch(session.token, 30)).resolves.toMatchObject({ expiresAt: now + 30_000 })
  })

  it('returns undefined when touching an unknown or expired SQLite session', async () => {
    let now = 1_000_000
    const database = new SqliteDatabase(':memory:')
    track(database)
    const store = new SqliteSessionStore(database, { clock: () => now })
    await expect(store.touch('missing')).resolves.toBeUndefined()

    const session = await store.create(claims, 10)
    now += 10_001
    await expect(store.touch(session.token)).resolves.toBeUndefined()
    await expect(store.resolve(session.token)).resolves.toBeUndefined()
  })

  it("revokes a principal's SQLite sessions in one organization only", async () => {
    const database = new SqliteDatabase(':memory:')
    track(database)
    const store = new SqliteSessionStore(database)
    const acme = await store.create(claims)
    const globex = await store.create({ ...claims, orgId: 'globex' })

    await expect(store.revokeAllForSubject(claims.principalId, 'acme')).resolves.toBe(1)
    await expect(store.resolve(acme.token)).resolves.toBeUndefined()
    await expect(store.resolve(globex.token)).resolves.toBeDefined()

    await expect(store.revokeAllForSubject(claims.principalId)).resolves.toBe(1)
    await expect(store.resolve(globex.token)).resolves.toBeUndefined()
  })
})
