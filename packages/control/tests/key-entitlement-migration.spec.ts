// SPDX-License-Identifier: Apache-2.0
/**
 * The v2 → v3 key-entitlement storage migration.
 *
 * A v2 control-plane database spells a virtual-model reference `kind = 'group'`
 * in the `key_entitlement` projection, and stores `groups[]` in the key
 * payload. v3 renames both. Because the CHECK is part of the table, the
 * projection is **rebuilt** — renamed, recreated with the v3 CHECK, copied with
 * the kind mapped, and the old table dropped — inside one transaction and only
 * when the old shape is present. The payload stays authoritative and is
 * rewritten on its own read/write path, never stored with both fields.
 *
 * The properties proved here:
 *
 * - the rows survive the rebuild, with `group` mapped to `virtual_model`;
 * - the rebuilt table refuses a new `group` row (the CHECK is real);
 * - the migration is idempotent (a second run changes nothing);
 * - a legacy payload's `groups[]` reads as `virtualModels[]`, and a write stores
 *   only the v3 field;
 * - `keysReferencingValue(..., 'virtual_model', …)` is the one reference query.
 */

import { describe, expect, it } from 'vitest'
import {
  ControlPlaneStore,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { TenantScope } from '@aifudogs/gateway-control'
import type { VirtualKeyRecord } from '@aifudogs/gateway-identity'

const scope: TenantScope = { orgId: 'acme' }
const NOW = '2026-11-16T00:00:00.000Z'

/** The v2 projection, exactly as the previous release created it. */
const V2_PROJECTION = `
DROP TABLE key_entitlement;
CREATE TABLE key_entitlement (
  org_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('model','group','operation','budget_tag')),
  value TEXT NOT NULL,
  PRIMARY KEY (org_id, key_id, kind, value)
);
CREATE INDEX key_entitlement_value ON key_entitlement (org_id, value);
INSERT INTO key_entitlement (org_id, key_id, kind, value) VALUES
  ('acme', 'key_1', 'group', 'v_chat'),
  ('acme', 'key_1', 'model', 'azure-us/gpt-4o'),
  ('acme', 'key_1', 'operation', 'chat:complete'),
  ('acme', 'key_1', 'budget_tag', 'bt_prod');
`

/** A v2 payload: the virtual-model refs live in `groups[]`. */
const V2_PAYLOAD = JSON.stringify({
  id: 'key_1',
  name: 'legacy',
  environment: 'live',
  principalId: 'svc_key_1',
  principalType: 'service_account',
  orgId: 'acme',
  groups: ['v_chat'],
  operations: ['chat:complete'],
  disabled: false,
  createdAt: NOW,
  updatedAt: NOW,
  secrets: [],
})

/** A migrated database holding one v2 projection and one v2 payload. */
async function legacyDatabase(): Promise<SqliteDatabase> {
  const database = new SqliteDatabase(':memory:')
  // The v3 schema first, so every other table exists; then replace the
  // projection with the v2 shape and seed the rows a v2 release would hold.
  await ControlPlaneStore.migrate(database)
  await database.exec(V2_PROJECTION)
  await database.run(
    'INSERT INTO virtual_key (org_id, id, payload, updated_at) VALUES (?, ?, ?, ?)',
    [scope.orgId, 'key_1', V2_PAYLOAD, NOW],
  )
  return database
}

/** The projection's rows, as the guards query them. */
async function rowsOf(database: SqliteDatabase): Promise<Array<{ kind: string; value: string }>> {
  return database.all<{ kind: string; value: string }>(
    'SELECT kind, value FROM key_entitlement WHERE org_id = ? ORDER BY kind, value',
    [scope.orgId],
  )
}

describe('the key_entitlement kind migration (§6.2)', () => {
  it('rebuilds the projection with group mapped to virtual_model', async () => {
    const database = await legacyDatabase()

    await ControlPlaneStore.migrate(database)

    expect(await rowsOf(database)).toEqual([
      { kind: 'budget_tag', value: 'bt_prod' },
      { kind: 'model', value: 'azure-us/gpt-4o' },
      { kind: 'operation', value: 'chat:complete' },
      { kind: 'virtual_model', value: 'v_chat' },
    ])
    // The rebuilt table accepts the v3 kind and refuses the v2 one: the CHECK
    // is real, not a comment.
    await expect(database.run(
      'INSERT INTO key_entitlement (org_id, key_id, kind, value) VALUES (?, ?, ?, ?)',
      ['acme', 'key_2', 'group', 'v_other'],
    )).rejects.toThrow()
    await expect(database.run(
      'INSERT INTO key_entitlement (org_id, key_id, kind, value) VALUES (?, ?, ?, ?)',
      ['acme', 'key_2', 'virtual_model', 'v_other'],
    )).resolves.toBe(1)
  })

  it('is idempotent: a second and third run leave the rows alone', async () => {
    const database = await legacyDatabase()
    await ControlPlaneStore.migrate(database)
    const first = await rowsOf(database)

    await ControlPlaneStore.migrate(database)
    await ControlPlaneStore.migrate(database)

    expect(await rowsOf(database)).toEqual(first)
    // The index the guards query through survives the rebuild.
    expect(await database.all(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'key_entitlement_value'",
    )).toHaveLength(1)
  })

  it('reads a legacy payload as virtualModels and stores only the v3 field', async () => {
    const database = await legacyDatabase()
    await ControlPlaneStore.migrate(database)

    // The migration rewrites the stored payload itself, not only the read
    // result: a v2 row must not keep a field the v3 readers no longer write.
    const migrated = await database.get<{ payload: string }>(
      'SELECT payload FROM virtual_key WHERE org_id = ? AND id = ?',
      [scope.orgId, 'key_1'],
    )
    expect(migrated?.payload).toContain('"virtualModels":["v_chat"]')
    expect(migrated?.payload).not.toContain('"groups"')

    const store = new ControlPlaneStore(database)
    const record = await store.getKeyRecord(scope, 'key_1')
    expect(record?.virtualModels).toEqual(['v_chat'])
    expect(record?.groups).toBeUndefined()
    expect(await store.entitlementsOf(scope, 'key_1')).toMatchObject({ virtualModels: ['v_chat'] })
    expect(await store.keysReferencingValue(scope, 'virtual_model', 'v_chat')).toEqual(['key_1'])

    // A write of a record that still carries the alias stores only v3.
    const legacy: VirtualKeyRecord = {
      ...record!,
      groups: ['v_chat'],
    }
    delete (legacy as { virtualModels?: readonly string[] }).virtualModels
    await store.saveKeyRecord(scope, legacy)

    const raw = await database.get<{ payload: string }>(
      'SELECT payload FROM virtual_key WHERE org_id = ? AND id = ?',
      [scope.orgId, 'key_1'],
    )
    expect(raw?.payload).toContain('"virtualModels":["v_chat"]')
    expect(raw?.payload).not.toContain('"groups"')
    expect(await store.keysReferencingValue(scope, 'virtual_model', 'v_chat')).toEqual(['key_1'])
  })
})
