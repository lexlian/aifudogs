// SPDX-License-Identifier: Apache-2.0
/**
 * The guarded seeded-parent migration (CONTROL/DATA org change 2).
 *
 * A tenant's `org_unit_kind` rows predate the widened matrix, and
 * `INSERT OR IGNORE` does not update them. `ensureTree()` therefore runs a
 * guarded UPDATE that moves only the four kinds still carrying the OLD default
 * JSON onto the new one, leaving tenant customizations untouched.
 */

import { describe, expect, it } from 'vitest'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { SQL_STATEMENTS } from '../src/sql/generated.ts'

/** The exact strings the old seed wrote for the four widened kinds. */
const OLD: Readonly<Record<string, string>> = {
  team: '["department","division"]',
  person: '["department","team","division","subsidiary","group"]',
  project: '["department","team","division"]',
  application: '["project","department","team"]',
}

const NEW: Readonly<Record<string, readonly string[]>> = {
  team: ['org', 'group', 'subsidiary', 'division', 'department'],
  person: ['org', 'group', 'subsidiary', 'division', 'department', 'team'],
  project: ['org', 'group', 'subsidiary', 'division', 'department', 'team'],
  application: ['org', 'group', 'subsidiary', 'division', 'department', 'team', 'project'],
}

const SEGMENT: Readonly<Record<string, string>> = {
  team: 'team',
  person: 'person',
  project: 'project',
  application: 'app',
}

async function freshDatabase() {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return database
}

/** Insert pre-existing kind rows exactly as an older release would have. */
async function seedOldKinds(database: SqliteDatabase, overrides: Readonly<Record<string, string>> = {}) {
  const ranks: Readonly<Record<string, number>> = { team: 5, person: 6, project: 7, application: 8 }
  for (const [kind, parents] of Object.entries(OLD)) {
    await database.run(
      'INSERT INTO org_unit_kind (org_id, kind, rank, allowed_parents, segment, singleton_per_parent) VALUES (?, ?, ?, ?, ?, ?)',
      ['acme', kind, ranks[kind] ?? 0, overrides[kind] ?? parents, SEGMENT[kind] ?? kind, 'false'],
    )
  }
}

async function parentsOf(store: ControlPlaneStore, orgId = 'acme') {
  const kinds = await store.listOrgUnitKinds({ orgId })
  return new Map(kinds.map(kind => [kind.kind, kind.allowedParents]))
}

describe('the seeded-parent migration', () => {
  it('uses an exact three-way guard in SQL', () => {
    const sql = SQL_STATEMENTS['org.updateSeededParents']
    expect(sql).toMatch(/UPDATE org_unit_kind SET allowed_parents = \?/)
    expect(sql).toMatch(/WHERE org_id = \? AND kind = \? AND allowed_parents = \?/)
  })

  it('gives a fresh tenant the new parent matrix', async () => {
    const database = await freshDatabase()
    const store = new ControlPlaneStore(database)
    const parents = await parentsOf(store)
    for (const [kind, expected] of Object.entries(NEW)) {
      expect(parents.get(kind), `${kind} gets the new default`).toEqual(expected)
    }
  })

  it('migrates an existing tenant that still holds the old defaults', async () => {
    const database = await freshDatabase()
    await seedOldKinds(database)
    const store = new ControlPlaneStore(database)
    const parents = await parentsOf(store)
    for (const [kind, expected] of Object.entries(NEW)) {
      expect(parents.get(kind), `${kind} is migrated`).toEqual(expected)
    }
  })

  it('leaves a tenant-customized parent list alone', async () => {
    const database = await freshDatabase()
    await seedOldKinds(database, { team: '["org","squad"]' })
    const store = new ControlPlaneStore(database)
    const parents = await parentsOf(store)
    expect(parents.get('team')).toEqual(['org', 'squad'])
    for (const [kind, expected] of Object.entries(NEW)) {
      if (kind === 'team') continue
      expect(parents.get(kind), `${kind} is still migrated`).toEqual(expected)
    }
  })

  it('is idempotent and keeps a post-migration customization on later runs', async () => {
    const database = await freshDatabase()
    await seedOldKinds(database)
    const store = new ControlPlaneStore(database)

    // Several ensureTree calls on the same rows must all converge.
    expect(await parentsOf(store)).toEqual(await parentsOf(store))

    // A customization written after the migration must survive every later
    // ensureTree call: the guard is the OLD JSON, which is no longer present.
    await store.updateOrgUnitKind({ orgId: 'acme' }, 'team', {
      allowedParents: ['org', 'division'],
    })
    for (let i = 0; i < 3; i += 1) {
      const parents = await parentsOf(store)
      expect(parents.get('team')).toEqual(['org', 'division'])
      expect(parents.get('application')).toEqual(NEW.application)
    }
  })

  it('does not touch another tenant\'s rows', async () => {
    const database = await freshDatabase()
    await seedOldKinds(database)
    const store = new ControlPlaneStore(database)
    // Reading a different tenant seeds it fresh; acme's migrated rows stay put
    // and globex's new rows are not overwritten by acme's old defaults.
    await parentsOf(store, 'globex')
    expect((await parentsOf(store)).get('team')).toEqual(NEW.team)
    expect((await parentsOf(store, 'globex')).get('team')).toEqual(NEW.team)
  })
})
