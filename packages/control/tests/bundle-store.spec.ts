// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ControlPlaneStore, SqliteDatabase, TenantScopeError } from '@aifudogs/gateway-control'
import { BundleRetentionConflictError, NO_ACTIVE_BUNDLE_VERSION } from '../src/store.ts'
import type { BundleVersionInput } from '../src/store.ts'

/** An in-memory, deterministically-clocked store. */
async function store(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database, {
    now: (() => {
      let tick = 0
      return () => new Date(Date.parse('2026-11-23T10:00:00Z') + ++tick * 1000)
    })(),
  })
}

const ACME = { orgId: 'acme' }
const AT = '2026-11-23T10:00:00.000Z'

function input(label: string): BundleVersionInput<{
  readonly label: string
  readonly nested: { readonly value: number }
}> {
  return {
    formatVersion: 1,
    generation: `sha256:${label}`,
    document: { label, nested: { value: 42 } },
    sectionDigests: { budget: `sha256:${label}-budget`, priceCatalog: `sha256:${label}-price` },
    artifactDependencies: [{ kind: 'guardrail-pack', id: 'pii-v2', digest: 'sha256:abc' }],
    signature: `ed25519:${label}`,
    kid: 'gateway-config-2026-11',
    authoredBy: 'alice',
  }
}

describe('GatewayConfigBundle version storage (design §10.3)', () => {
  it('appends versions with a durable monotonic counter and round-trips JSON', async () => {
    const control = await store()
    const first = await control.createBundleVersion(ACME, input('one'))
    const second = await control.createBundleVersion(ACME, input('two'))

    expect(first.version).toBe(1)
    expect(second.version).toBe(2)
    expect(first.state).toBe('draft')
    expect(first.document.label).toBe('one')
    expect(first.sectionDigests['budget']).toBe('sha256:one-budget')
    expect(first.artifactDependencies).toEqual([
      { kind: 'guardrail-pack', id: 'pii-v2', digest: 'sha256:abc' },
    ])
    expect(second.generation).toBe('sha256:two')

    const read = await control.getBundleVersion(ACME, 1)
    expect(read?.document).toEqual({ label: 'one', nested: { value: 42 } })
    expect((await control.listBundleVersions(ACME)).map(row => row.version)).toEqual([2, 1])
  })

  it('refuses a tenant-less or empty-scope query on every bundle method', async () => {
    const control = await store()
    const bad = [undefined as never, { orgId: '' }]
    for (const scope of bad) {
      await expect(control.createBundleVersion(scope, input('x'))).rejects.toThrow(TenantScopeError)
      await expect(control.getBundleVersion(scope, 1)).rejects.toThrow(TenantScopeError)
      await expect(control.listBundleVersions(scope)).rejects.toThrow(TenantScopeError)
      await expect(control.setBundleValidation(scope, 1, {})).rejects.toThrow(TenantScopeError)
      await expect(control.addBundleApproval(scope, 1, { principalId: 'u', role: 'admin' }))
        .rejects.toThrow(TenantScopeError)
      await expect(control.listBundleApprovals(scope, 1)).rejects.toThrow(TenantScopeError)
      await expect(control.activeBundleVersion(scope)).rejects.toThrow(TenantScopeError)
      await expect(control.activateBundle(scope, 1, 0, AT)).rejects.toThrow(TenantScopeError)
      await expect(control.recordBundleInstance(scope, { instanceId: 'i', pendingSections: [] }))
        .rejects.toThrow(TenantScopeError)
      await expect(control.listBundleInstances(scope)).rejects.toThrow(TenantScopeError)
      await expect(control.setBundleConfirmation(scope, 1, 'u')).rejects.toThrow(TenantScopeError)
    }
  })

  it('keeps one tenant\'s versions, approvals and instances out of another\'s', async () => {
    const control = await store()
    await control.createBundleVersion(ACME, input('acme'))
    await control.createBundleVersion({ orgId: 'globex' }, input('globex'))
    expect((await control.listBundleVersions(ACME)).map(row => row.document.label)).toEqual(['acme'])
    expect((await control.listBundleVersions({ orgId: 'globex' })).map(row => row.document.label)).toEqual(['globex'])

    await control.recordBundleInstance(ACME, { instanceId: 'dp-1', pendingSections: [] })
    expect(await control.listBundleInstances(ACME)).toHaveLength(1)
    expect(await control.listBundleInstances({ orgId: 'globex' })).toEqual([])
  })

  it('stores validation reports, confirmations and one approval per principal', async () => {
    const control = await store()
    const version = await control.createBundleVersion(ACME, input('v'))
    const report = { ok: true, diagnostics: [{ code: 'x', severity: 'warning', message: 'stale' }] }

    await control.setBundleValidation(ACME, version.version, report)
    const validated = await control.getBundleVersion(ACME, version.version)
    expect(validated?.state).toBe('validated')
    expect(validated?.validation).toEqual(report)

    await control.addBundleApproval(ACME, version.version, {
      principalId: 'bob', role: 'admin', reason: 'reviewed', at: '2026-11-23T09:59:00Z',
    })
    await control.addBundleApproval(ACME, version.version, { principalId: 'carol', role: 'operator', at: AT })
    const approvals = await control.listBundleApprovals(ACME, version.version)
    expect(approvals.map(entry => entry.principalId)).toEqual(['bob', 'carol'])
    expect(approvals[0]?.reason).toBe('reviewed')
    expect(approvals[1]?.at).toBe(AT)
    await expect(control.addBundleApproval(ACME, version.version, { principalId: 'bob', role: 'admin' }))
      .rejects.toThrow()

    await control.setBundleConfirmation(ACME, version.version, 'carol')
    expect((await control.getBundleVersion(ACME, version.version))?.confirmedBy).toBe('carol')
    await expect(control.setBundleConfirmation(ACME, version.version, '')).rejects.toThrow()

    const failed = await control.createBundleVersion(ACME, input('failed'))
    await control.setBundleValidation(ACME, failed.version, { ok: false, diagnostics: [] })
    const stored = await control.getBundleVersion(ACME, failed.version)
    expect(stored?.state).toBe('draft')
    expect(stored?.validation).toEqual({ ok: false, diagnostics: [] })
  })

  it('activates with CAS, supersedes the old version and refuses a stale token', async () => {
    const control = await store()
    const v1 = await control.createBundleVersion(ACME, input('one'))
    expect(await control.activeBundleVersion(ACME)).toBe(NO_ACTIVE_BUNDLE_VERSION)
    expect(await control.activateBundle(ACME, v1.version, 0, AT)).toBe(true)
    expect(await control.activeBundleVersion(ACME)).toBe(1)
    expect((await control.getBundleVersion(ACME, 1))?.state).toBe('active')
    expect((await control.getBundleVersion(ACME, 1))?.activatedAt).toBe(AT)

    // A stale CAS token changes nothing at all.
    expect(await control.activateBundle(ACME, v1.version, 0, AT)).toBe(false)
    expect((await control.getBundleVersion(ACME, 1))?.state).toBe('active')

    const v2 = await control.createBundleVersion(ACME, input('two'))
    expect(await control.activateBundle(ACME, v2.version, 1, AT)).toBe(true)
    expect((await control.getBundleVersion(ACME, 1))?.state).toBe('superseded')
    expect((await control.getBundleVersion(ACME, 2))?.state).toBe('active')
    expect(await control.activeBundleVersion(ACME)).toBe(2)
  })

  it('rolls back as a new forward version without rewinding the counter', async () => {
    const control = await store()
    await control.createBundleVersion(ACME, input('one'))
    await control.createBundleVersion(ACME, input('two'))
    await control.activateBundle(ACME, 1, 0, AT)
    await control.activateBundle(ACME, 2, 1, AT)

    const rollback = await control.createBundleVersion(ACME, {
      ...input('one'),
      derivedFrom: 1,
      reason: 'revert policy change',
    })
    expect(rollback.version).toBe(3)
    expect(rollback.derivedFrom).toBe(1)
    expect(rollback.reason).toBe('revert policy change')
    expect(await control.activateBundle(ACME, rollback.version, 2, AT)).toBe(true)
    expect(await control.activeBundleVersion(ACME)).toBe(3)
    expect((await control.getBundleVersion(ACME, 3))?.document.label).toBe('one')
  })

  it('stores one strict-version mode override per tenant', async () => {
    const control = await store()
    expect(await control.bundlePublishMode(ACME)).toBeUndefined()
    const saved = await control.setBundlePublishMode(ACME, false, 'alice', AT)
    expect(saved).toEqual({ strict: false, updatedAt: AT, updatedBy: 'alice' })
    expect(await control.bundlePublishMode(ACME)).toEqual(saved)
    const updated = await control.setBundlePublishMode(ACME, true, 'bob', AT)
    expect(updated.strict).toBe(true)
    expect((await control.bundlePublishMode(ACME))?.updatedBy).toBe('bob')
  })

  it('upserts instance ACKs and normalizes their numbers and JSON columns', async () => {
    const control = await store()
    await control.recordBundleInstance(ACME, {
      instanceId: 'dp-1',
      appliedVersion: 1,
      pendingSections: ['deploymentConfig'],
      lastError: 'restart pending',
      restartedAt: AT,
      reportedAt: AT,
    })
    await control.recordBundleInstance(ACME, {
      instanceId: 'dp-1',
      appliedVersion: 2,
      pendingSections: [],
      reportedAt: AT,
    })
    await control.recordBundleInstance(ACME, { instanceId: 'dp-2', pendingSections: [] })

    const instances = await control.listBundleInstances(ACME)
    expect(instances).toHaveLength(2)
    const first = instances.find(row => row.instanceId === 'dp-1')
    expect(first?.appliedVersion).toBe(2)
    expect(first?.pendingSections).toEqual([])
    expect(first?.lastError).toBeUndefined()
    const second = instances.find(row => row.instanceId === 'dp-2')
    expect(second?.appliedVersion).toBeUndefined()
  })
})

/** A small cap makes the retention window observable without 50 writes. */
async function cappedStore(keepVersions: number, database?: SqliteDatabase): Promise<{
  readonly control: ControlPlaneStore
  readonly database: SqliteDatabase
}> {
  const db = database ?? new SqliteDatabase(':memory:')
  if (database === undefined) await ControlPlaneStore.migrate(db)
  return {
    control: new ControlPlaneStore(db, { keepVersions, now: () => new Date(AT) }),
    database: db,
  }
}

describe('gateway bundle retention (pricing design §15)', () => {
  it('keeps the newest N rows plus an active version outside the window and its predecessor', async () => {
    const { control } = await cappedStore(2)
    for (let version = 1; version <= 5; version += 1) {
      await control.createBundleVersion(ACME, input(`v${version}`))
    }
    // Activation of an OLD version is the publish that prunes: the active row
    // and its immediate predecessor survive even outside the newest-two window.
    await control.addBundleApproval(ACME, 3, { principalId: 'bob', role: 'admin', at: AT })
    await control.db.run(
      "INSERT INTO admin_audit (org_id, request_id, actor, action, target, scope, outcome, at, payload) VALUES ('acme', 'r1', 'alice', 'config.activate', 'bundle@2', 'acme', 'allow', ?, '{}')",
      [AT],
    )
    expect(await control.activateBundle(ACME, 2, 0, AT)).toBe(true)

    expect((await control.listBundleVersions(ACME)).map(row => row.version)).toEqual([5, 4, 2, 1])
    expect(await control.listBundleApprovals(ACME, 3)).toEqual([])
    expect(await control.db.all('SELECT seq FROM admin_audit WHERE org_id = ?', ['acme'])).toHaveLength(1)
    expect((await control.getBundleVersion(ACME, 2))?.state).toBe('active')
    // The maintenance tick is idempotent once activation has pruned.
    expect(await control.pruneBundleVersions(ACME)).toBe(0)
  })

  it('refuses a publish that would strand a validated row, leaving every row intact', async () => {
    const { control, database } = await cappedStore(2)
    const first = await control.createBundleVersion(ACME, input('one'))
    const second = await control.createBundleVersion(ACME, input('two'))
    await control.setBundleValidation(ACME, first.version, { ok: true, diagnostics: [] })
    await control.setBundleValidation(ACME, second.version, { ok: true, diagnostics: [] })

    await expect(control.createBundleVersion(ACME, input('three')))
      .rejects.toThrow(BundleRetentionConflictError)
    await expect(control.createBundleVersion(ACME, input('three')))
      .rejects.toThrow(/retention_conflict: version 1 is validated but would fall outside keepVersions=2/)
    expect((await control.listBundleVersions(ACME)).map(row => row.version)).toEqual([2, 1])

    // Raising the cap is the documented way out; no rows were lost in the refusal.
    const raised = await cappedStore(3, database)
    expect((await raised.control.createBundleVersion(ACME, input('three'))).version).toBe(3)
  })

  it('refuses a store constructed with a non-integer or too-small cap', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    for (const keepVersions of [1, 0, -1, 2.5]) {
      expect(() => new ControlPlaneStore(database, { keepVersions })).toThrow(/keepVersions must be an integer >= 2/)
    }
    expect(() => new ControlPlaneStore(database, { keepVersions: 20_000 })).not.toThrow()
  })

  it('pre-flights a publish conflict before any write and reports the cap', async () => {
    const { control } = await cappedStore(2)
    expect(control.bundleKeepVersions()).toBe(2)
    for (let version = 1; version <= 2; version += 1) {
      await control.createBundleVersion(ACME, input(`v${version}`))
    }
    await control.setBundleValidation(ACME, 1, { ok: true, diagnostics: [] })

    await expect(control.assertBundlePublishRetention(ACME))
      .rejects.toThrow(/retention_conflict: version 1 is validated but would fall outside keepVersions=2/)
    // A clean window passes, so the API can call this before moving prices.
    const clean = await cappedStore(3, control.db)
    await expect(clean.control.assertBundlePublishRetention(ACME)).resolves.toBeUndefined()
  })

  it('force-prunes a stranded validated version, audits it, and unblocks the publish', async () => {
    const { control, database } = await cappedStore(2)
    for (let version = 1; version <= 3; version += 1) {
      await control.createBundleVersion(ACME, input(`v${version}`))
    }
    await control.setBundleValidation(ACME, 1, { ok: true, diagnostics: [] })

    await expect(control.createBundleVersion(ACME, input('four')))
      .rejects.toThrow(/retention_conflict: version 1 is validated/)
    // The maintenance tick still refuses to delete approved work.
    expect(await control.pruneBundleVersions(ACME)).toBe(0)

    expect(await control.pruneBundleVersions(ACME, { force: true, actor: 'ops' })).toBe(1)
    expect((await control.listBundleVersions(ACME)).map(row => row.version)).toEqual([3, 2])
    const rows = await database.all<{ readonly actor: string; readonly action: string; readonly payload: string }>(
      'SELECT actor, action, payload FROM admin_audit WHERE org_id = ?', ['acme'],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'ops', action: 'config.bundle-prune' })
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({
      deleted: 1, versions: [1], force: true, keepVersions: 2,
    })
    await expect(control.createBundleVersion(ACME, input('four'))).resolves.toMatchObject({ version: 4 })
  })
})
