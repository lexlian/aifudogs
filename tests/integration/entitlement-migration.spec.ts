// SPDX-License-Identifier: Apache-2.0
/**
 * The explicit entitlement migration (Q21/Q26, design §6.2, §11; test plan
 * property 13 — the record and the projection use `virtualModels`).
 *
 * A key written before the entitlement model has no entitlement and fails
 * closed at the request path. The migration is the operator's explicit act: a
 * dry run writes nothing, applying grants one named **virtual model** and the
 * operations, the projection is written in the same transaction (`kind =
 * 'virtual_model'`, the v3 spelling), the audit entry names the actor, and a
 * second run is a no-op.
 *
 * The key travels to the data plane inside the signed policy bundle, so the
 * case also proves the migrated record is what the next generation delivers:
 * after the recompile the same plaintext serves the VM address.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  ControlKeyService,
  ControlPlaneStore,
  MIGRATE_ENTITLEMENTS_ACTION,
  SqliteAdminAudit,
  SqliteDatabase,
  migrateKeyEntitlements,
} from '@aifudogs/gateway-control'
import type { EntitlementCatalogue, TenantScope } from '@aifudogs/gateway-control'
import { VirtualKeyStore } from '@aifudogs/gateway-identity'
import { isOperation } from '@aifudogs/gateway-policy'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { activateLatestDraft, bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { writeRegistry } from './helpers/registry.ts'
import { startFakeUpstream } from './helpers/upstream.ts'

const cleanup: Array<() => Promise<void>> = []
const scope: TenantScope = { orgId: 'acme' }

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-migrate-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The registry facts the key service validates against (the injected catalogue). */
const CATALOGUE: EntitlementCatalogue = {
  virtualModels: [{ id: 'grp_all', models: [{ model: 'chat', providers: ['p1'] }] }],
  models: [{ id: 'chat', targets: [{ provider: 'p1' }] }],
}

/** The error body a refusal carries. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details: Record<string, unknown> }
}

describe('the entitlement migration, end to end', () => {
  it('fails a legacy key closed, then grants, projects, audits and becomes a no-op', async () => {
    const directory = await workspace()
    const databasePath = join(directory, 'control.sqlite')
    const adminToken = 'migration-admin'

    // The registry the control plane validates against and the data plane
    // serves. The virtual model exists; the key does not reference it yet.
    const p1 = await startFakeUpstream({ id: 'p1' })
    cleanup.push(() => p1.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [{ id: 'grp_all', models: [{ model: 'chat', providers: ['p1'] }] }],
    })

    // A pre-entitlement record: no models, no virtual models, no operations.
    // It is written through the store, because the key API would refuse it
    // (Q6).
    const seedDatabase = new SqliteDatabase(databasePath)
    await ControlPlaneStore.migrate(seedDatabase)
    const seedStore = new ControlPlaneStore(seedDatabase)
    const legacy = await new VirtualKeyStore().issue({
      name: 'legacy',
      orgId: 'acme',
      // `admin` is the principal the compiled bundle grants by default; the
      // migration is about the entitlement, not the policy grant.
      principalId: 'admin',
      principalType: 'service_account',
    })
    await seedStore.saveKeyRecord(scope, legacy.record)
    seedDatabase.close()

    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        // These cases assert the reviewed draft flow. Dev now defaults to
        // strictVersionMode off, so pin the mode this suite exercises.
        gatewayBundle: {
          url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream',
          publicKeys: {},
          strictVersionMode: true,
        },

        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          adminToken,
        },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())

    const gatewayConfig: CliConfig = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      accessPolicy: { authority: 'control-db', org: 'acme' },
      egress: { allowPrivate: true },
    }, bundlePinsOf(control, adminToken), {
      cachePath: join(directory, 'gateway-config.bundle.json'),
      instanceId: 'entitlement-migration-plane',
    })
    const gateway = await startGateway({ config: gatewayConfig, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())

    const chat = async (): Promise<Response> => fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${legacy.plaintext}` },
      body: JSON.stringify({ model: 'grp_all', messages: [{ role: 'user', content: 'hi' }] }),
    })

    // Fail closed: the key authenticates, but it holds no pair and no operation.
    const refused = await chat()
    expect(refused.status).toBe(403)
    expect((await refused.json() as ErrorBody).error.details.code).toBe('no_covering_grant')

    // The migration reads and writes the same database the control plane owns,
    // exactly as `aifudogs keys migrate-entitlements` does with the listener up.
    const database = new SqliteDatabase(databasePath)
    cleanup.push(() => database.close())
    const store = new ControlPlaneStore(database)
    const keys = new ControlKeyService(store, { entitlements: CATALOGUE, isOperation })
    const audit = new SqliteAdminAudit(database)
    const options = {
      keys,
      catalogue: CATALOGUE,
      scope,
      virtualModel: 'grp_all',
      operations: ['chat:complete', 'models:list'],
      actor: 'ops@acme',
      audit,
      requestId: () => 'req-migrate-1',
    } as const

    const dryRun = await migrateKeyEntitlements({ ...options, dryRun: true })
    expect(dryRun).toMatchObject({ dryRun: true, migrated: 0, virtualModel: 'grp_all' })
    expect(dryRun.keys.map(entry => entry.keyId)).toEqual([legacy.record.id])
    expect(await store.entitlementsOf(scope, legacy.record.id)).toEqual({
      models: [],
      virtualModels: [],
      operations: [],
      budgetTags: [],
    })
    const migrations = async (): Promise<Awaited<ReturnType<typeof audit.query>>> =>
      (await audit.query(scope)).filter(entry => entry.action === MIGRATE_ENTITLEMENTS_ACTION)
    expect(await migrations()).toHaveLength(0)

    const applied = await migrateKeyEntitlements({ ...options, dryRun: false })
    expect(applied.migrated).toBe(1)
    expect(await store.entitlementsOf(scope, legacy.record.id)).toEqual({
      models: [],
      virtualModels: ['grp_all'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: [],
    })
    // The projection is what the virtual-model/tag delete guards read (§6.2);
    // the row kind is the v3 spelling.
    expect(await store.keysReferencingValue(scope, 'virtual_model', 'grp_all')).toEqual([legacy.record.id])
    expect(await store.keysReferencingValue(scope, 'operation', 'models:list')).toEqual([legacy.record.id])

    const entries = await migrations()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      actor: 'ops@acme',
      action: MIGRATE_ENTITLEMENTS_ACTION,
      target: legacy.record.id,
      outcome: 'allow',
    })

    const again = await migrateKeyEntitlements({ ...options, dryRun: false })
    expect(again).toMatchObject({ migrated: 0, keys: [] })
    expect(await migrations()).toHaveLength(1)

    // Recompile the signed bundle so the data plane installs the migrated key,
    // then the same plaintext serves the virtual-model address.
    const recompiled = await fetch(`${control.base}/admin/api/admin/policy/recompile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    })
    expect(recompiled.status).toBe(200)
    await activateLatestDraft(control.base, adminToken, 1)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => (status.appliedVersion ?? 0) >= 2, { timeoutMs: 10_000 })
    const served = await chat()
    expect(served.status).toBe(200)
    expect(p1.requests).toBe(1)
  })
})
