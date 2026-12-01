// SPDX-License-Identifier: Apache-2.0
/**
 * The explicit entitlement migration (Q21, Q26; §11 items 2 and 7).
 *
 * A legacy key has no `models`, no `virtualModels` and no `operations`, so the
 * data plane refuses it. The migration is the operator's explicit act: it
 * previews by default, grants exactly one named virtual model, refuses an
 * illegal result (`|M| = 0`, `|O| = 0`, an unknown VM), writes through the key
 * service so the projection lands in the same transaction, and audits every
 * key. A second run finds nothing to do. It never infers a VM ref from a
 * direct pair.
 */

import { describe, expect, it } from 'vitest'
import {
  ControlKeyService,
  ControlPlaneStore,
  MIGRATE_ENTITLEMENTS_ACTION,
  SqliteAdminAudit,
  SqliteDatabase,
  migrateKeyEntitlements,
} from '@aifudogs/gateway-control'
import type {
  EntitlementCatalogue,
  KeyEntitlementMigrationOptions,
  TenantScope,
} from '@aifudogs/gateway-control'
import type { KeyHasher, VirtualKeyRecord } from '@aifudogs/gateway-identity'

const scope: TenantScope = { orgId: 'acme' }
const NOW = '2026-11-01T00:00:00.000Z'

/** A cheap deterministic hasher for tests. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

/**
 * The registry facts the composition root injects.
 *
 * `grp_empty` has no entries, `grp_stale` names a model the catalogue does not
 * hold, and `grp_gone` exists only on the stored legacy key — the three ways a
 * virtual model can grant nothing.
 */
const CATALOGUE: EntitlementCatalogue = {
  virtualModels: [
    { id: 'grp_all', models: [{ model: 'gpt-4o' }, { model: 'deepseek-v4-flash' }] },
    { id: 'grp_chat', models: [{ model: 'gpt-4o', providers: ['azure-us'] }] },
    { id: 'grp_empty', models: [] },
    { id: 'grp_stale', models: [{ model: 'ghost-model' }] },
  ],
  models: [
    { id: 'gpt-4o', targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }] },
    { id: 'deepseek-v4-flash', targets: [{ provider: 'volc-ark' }] },
  ],
}

interface Harness {
  readonly store: ControlPlaneStore
  readonly keys: ControlKeyService
  readonly audit: SqliteAdminAudit
}

/** A service, store and audit over one fresh in-memory database. */
async function build(): Promise<Harness> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const keys = new ControlKeyService(store, { hasher, entitlements: CATALOGUE })
  const audit = new SqliteAdminAudit(database)
  return { store, keys, audit }
}

/** A key record as a pre-v2 database would hold it: no entitlement at all. */
function legacyRecord(id: string, overrides: Partial<VirtualKeyRecord> = {}): VirtualKeyRecord {
  return {
    id,
    name: id,
    environment: 'live',
    principalId: `svc_${id}`,
    principalType: 'service_account',
    orgId: scope.orgId,
    disabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    secrets: [],
    ...overrides,
  }
}

/** The migration options, with the fields under test overridable. */
function options(
  harness: Harness,
  overrides: Partial<KeyEntitlementMigrationOptions> = {},
): KeyEntitlementMigrationOptions {
  return {
    keys: harness.keys,
    catalogue: CATALOGUE,
    scope,
    virtualModel: 'grp_all',
    operations: ['chat:complete', 'models:list'],
    actor: 'ops@acme',
    audit: harness.audit,
    requestId: () => 'req-migrate-1',
    now: () => new Date(NOW),
    ...overrides,
  }
}

describe('the entitlement migration preview', () => {
  it('writes nothing by default and lists each empty key', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const result = await migrateKeyEntitlements(options(harness))

    expect(result.dryRun).toBe(true)
    expect(result.migrated).toBe(0)
    expect(result.virtualModel).toBe('grp_all')
    expect(result.keys).toEqual([{
      keyId: 'key-legacy',
      models: [],
      virtualModels: [],
      operations: [],
      proposed: {
        models: [],
        virtualModels: ['grp_all'],
        groups: ['grp_all'],
        operations: ['chat:complete', 'models:list'],
      },
    }])
    expect(await harness.store.entitlementsOf(scope, 'key-legacy')).toEqual({
      models: [],
      virtualModels: [],
      operations: [],
      budgetTags: [],
    })
    expect(await harness.audit.count(scope)).toBe(0)
  })

  it('lists a key whose only virtual model no longer exists, and leaves a covered key alone', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-dead-group', { virtualModels: ['grp_gone'] }))
    const covered = await harness.keys.issue(scope, {
      name: 'covered',
      models: ['azure-us/gpt-4o'],
      operations: ['chat:complete'],
    })

    const result = await migrateKeyEntitlements(options(harness))

    expect(result.keys.map(entry => entry.keyId)).toEqual(['key-dead-group'])
    expect(result.keys[0]?.virtualModels).toEqual(['grp_gone'])
    expect(await harness.store.getKeyRecord(scope, covered.record.id)).toMatchObject({
      models: ['azure-us/gpt-4o'],
      operations: ['chat:complete'],
    })
  })
})

describe('applying the migration', () => {
  it('writes the entitlement, its projection and one audit entry per key', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const result = await migrateKeyEntitlements(options(harness, { dryRun: false }))

    expect(result.migrated).toBe(1)
    expect(await harness.store.entitlementsOf(scope, 'key-legacy')).toEqual({
      models: [],
      virtualModels: ['grp_all'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: [],
    })
    // The projection is what the delete guards and blast-radius count read.
    expect(await harness.store.keysReferencingValue(scope, 'virtual_model', 'grp_all')).toEqual(['key-legacy'])
    expect(await harness.store.keysReferencingValue(scope, 'operation', 'models:list')).toEqual(['key-legacy'])

    const entries = await harness.audit.query(scope)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      orgId: 'acme',
      requestId: 'req-migrate-1',
      actor: 'ops@acme',
      action: MIGRATE_ENTITLEMENTS_ACTION,
      target: 'key-legacy',
      scope: 'acme',
      outcome: 'allow',
    })
    expect(JSON.parse(entries[0]!.payload)).toEqual({
      virtualModel: 'grp_all',
      before: { models: [], virtualModels: [], operations: [] },
      after: { models: [], virtualModels: ['grp_all'], operations: ['chat:complete', 'models:list'] },
      allOperations: false,
    })
  })

  it('is idempotent: a second run finds no empty key and writes no second audit entry', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const first = await migrateKeyEntitlements(options(harness, { dryRun: false }))
    const second = await migrateKeyEntitlements(options(harness, { dryRun: false }))

    expect(first.migrated).toBe(1)
    expect(second.migrated).toBe(0)
    expect(second.keys).toEqual([])
    expect(await harness.audit.count(scope)).toBe(1)
  })

  it('leaves a key that already has entitlements untouched', async () => {
    const harness = await build()
    const issued = await harness.keys.issue(scope, {
      name: 'covered',
      virtualModels: ['grp_chat'],
      operations: ['chat:complete'],
    })

    const result = await migrateKeyEntitlements(options(harness, { dryRun: false }))

    expect(result.migrated).toBe(0)
    expect(await harness.store.getKeyRecord(scope, issued.record.id)).toMatchObject({
      virtualModels: ['grp_chat'],
      operations: ['chat:complete'],
    })
    expect(await harness.audit.count(scope)).toBe(0)
  })

  it('never infers a virtual-model ref from a direct pair (Q46)', async () => {
    const harness = await build()
    // The pair is legal because `grp_all` declares it, but the key holds only
    // the pair. The migration must not turn that into a VM grant: the VM
    // definition is live, so an inferred ref would grant its future membership.
    const issued = await harness.keys.issue(scope, {
      name: 'pinned',
      models: ['azure-us/gpt-4o'],
      operations: ['chat:complete'],
    })

    const result = await migrateKeyEntitlements(options(harness, { dryRun: false }))

    expect(result.keys).toEqual([])
    expect(await harness.store.entitlementsOf(scope, issued.record.id)).toMatchObject({
      models: ['azure-us/gpt-4o'],
      virtualModels: [],
    })
    expect(await harness.store.keysReferencingValue(scope, 'virtual_model', 'grp_all')).toEqual([])
  })

  it('accepts the literal All only when the caller passes it, and records the choice', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    await migrateKeyEntitlements(options(harness, { dryRun: false, operations: ['All'] }))

    expect((await harness.store.entitlementsOf(scope, 'key-legacy'))?.operations).toEqual(['All'])
    const entries = await harness.audit.query(scope)
    expect(JSON.parse(entries[0]!.payload).allOperations).toBe(true)
  })

  it('never invents All: the required operations are exactly what the caller named', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const result = await migrateKeyEntitlements(options(harness, { dryRun: false, operations: ['chat:complete'] }))

    expect(result.keys[0]?.proposed.operations).toEqual(['chat:complete'])
    expect((await harness.store.entitlementsOf(scope, 'key-legacy'))?.operations).toEqual(['chat:complete'])
  })
})

describe('the migration fails closed', () => {
  it('refuses an unknown virtual model', async () => {
    const harness = await build()

    await expect(migrateKeyEntitlements(options(harness, { virtualModel: 'grp_missing' })))
      .rejects.toThrow('the virtual model "grp_missing" does not exist')
  })

  it('refuses a virtual model with no model entries', async () => {
    const harness = await build()

    await expect(migrateKeyEntitlements(options(harness, { virtualModel: 'grp_empty' })))
      .rejects.toThrow('the virtual model "grp_empty" has no models')
  })

  it('refuses a virtual model that would end every key with zero pairs', async () => {
    const harness = await build()

    await expect(migrateKeyEntitlements(options(harness, { virtualModel: 'grp_stale', dryRun: false })))
      .rejects.toThrow('expands to no model pairs')
  })

  it('refuses a run with no operations, because |O| = 0 is illegal (Q26)', async () => {
    const harness = await build()

    await expect(migrateKeyEntitlements(options(harness, { operations: [] })))
      .rejects.toThrow('at least one operation')
  })

  it('refuses All beside an operation it already implies', async () => {
    const harness = await build()

    await expect(migrateKeyEntitlements(options(harness, { operations: ['All', 'chat:complete'] })))
      .rejects.toThrow('the operation "All" already covers "chat:complete"')
  })

  it('refuses a run with no actor, because the trail must name one', async () => {
    const harness = await build()

    await expect(migrateKeyEntitlements(options(harness, { actor: '   ' })))
      .rejects.toThrow('needs an actor')
  })

  it('refuses before writing anything when the virtual model is unknown', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    await expect(migrateKeyEntitlements(options(harness, { virtualModel: 'grp_missing', dryRun: false })))
      .rejects.toThrow('does not exist')

    expect(await harness.store.entitlementsOf(scope, 'key-legacy')).toEqual({
      models: [],
      virtualModels: [],
      operations: [],
      budgetTags: [],
    })
    expect(await harness.audit.count(scope)).toBe(0)
  })
})
