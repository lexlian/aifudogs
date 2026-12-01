// SPDX-License-Identifier: Apache-2.0
/**
 * The org-unit identity redesign at the data layer.
 *
 * A non-root unit is named by an immutable UUID; its mutable display slug is
 * derived from its name. The materialized path interleaves the two
 * (`<org>/<slug>/<uuid>/<slug>/<uuid>…`) so a rename can move a subtree without
 * changing anyone's identity. The in-place backfill gives legacy tenants the
 * same shape once, records the old→new mapping for append-only rows, and is
 * guarded by a witness so it never runs twice.
 */

import { describe, expect, it } from 'vitest'
import { scopeSegments } from '@aifudogs/gateway-core'
import type { VirtualKeyRecord } from '@aifudogs/gateway-identity'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const scope = { orgId: 'acme' }

/** A store over an in-memory database, with the default UUID id generator. */
async function store(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database)
}

/** A unit's materialized path (the create helpers return ids, not paths). */
async function pathOf(control: ControlPlaneStore, id: string): Promise<string> {
  const row = await control.db.get<{ path: string }>(
    'SELECT path FROM org_unit WHERE org_id = ? AND id = ?', [scope.orgId, id],
  )
  if (row === undefined) throw new Error(`no unit with id "${id}"`)
  return row.path
}

/** A key bound to a unit, carrying both identity fields in its payload. */
function keyFor(id: string, unitId: string, path: string): VirtualKeyRecord {
  return {
    id,
    name: id,
    role: 'developer',
    environment: 'live',
    principalId: `svc-${id}`,
    principalType: 'service_account',
    orgId: 'acme',
    orgUnitId: unitId,
    path,
    roles: [],
    disabled: false,
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
    secrets: [],
  }
}

/** One legacy-shaped org_unit row, before the UUID backfill. */
async function legacyUnit(
  database: SqliteDatabase,
  id: string,
  parentId: string | null,
  name: string,
  path: string,
): Promise<void> {
  await database.run(
    `INSERT INTO org_unit
       (org_id, id, parent_id, kind, name, segment, path, path_version, created_at)
     VALUES (?, ?, ?, ?, ?, '', ?, 1, ?)`,
    [scope.orgId, id, parentId, parentId === null ? 'org' : 'unit', name, path, '2026-01-01T00:00:00.000Z'],
  )
}

describe('org-unit identity and paired paths', () => {
  it('gives every non-root unit an immutable UUID and keeps the root id/path', async () => {
    const control = await store()
    await control.listOrgUnits(scope) // seeds the tree

    const root = await control.db.get<{ id: string; path: string; segment: string }>(
      'SELECT id, path, segment FROM org_unit WHERE org_id = ? AND kind = ?',
      [scope.orgId, 'org'],
    )
    expect(root).toMatchObject({ id: 'acme', path: 'acme', segment: 'org' })

    const department = await control.createDepartment(scope, { name: 'Engineering' })
    const team = await control.createTeam(scope, { departmentId: department.id, name: 'Platform' })
    expect(department.id).toMatch(UUID)
    expect(team.id).toMatch(UUID)
    expect(department.id).not.toBe(team.id)
  })

  it('builds paired paths with a display slug before each UUID, with the UUID as the leaf', async () => {
    const control = await store()
    const department = await control.createDepartment(scope, { name: 'Engineering' })
    const team = await control.createTeam(scope, { departmentId: department.id, name: 'Platform Team' })

    const departmentPath = await pathOf(control, department.id)
    const teamPath = await pathOf(control, team.id)
    expect(departmentPath).toBe(`acme/engineering/${department.id}`)
    expect(teamPath).toBe(`${departmentPath}/platform-team/${team.id}`)
    const parts = teamPath.split('/')
    expect(parts).toHaveLength(5)
    expect(parts[1]).toBe('engineering')
    expect(parts[2]).toBe(department.id)
    expect(parts[3]).toBe('platform-team')
    expect(parts[4]).toBe(team.id)
    // Kind is a column, never a path segment.
    expect(teamPath).not.toContain('/team/')

    // The core reader recognises the paired (UUID) shape and returns only ids.
    expect(scopeSegments(teamPath).map(pair => pair.id)).toEqual(['acme', department.id, team.id])
  })

  it('derives slugs from names, trims and replaces runs, and disambiguates siblings with the UUID', async () => {
    const control = await store()
    const first = await control.createDepartment(scope, { name: '  R&D ###  Ops ' })
    const second = await control.createDepartment(scope, { name: '  R&D ###  Ops ' })
    const punctuated = await control.createDepartment(scope, { name: '!!!' })

    expect(await pathOf(control, first.id)).toBe(`acme/r-d-ops/${first.id}`)
    expect(await pathOf(control, second.id)).toBe(`acme/r-d-ops-${second.id.slice(0, 8)}/${second.id}`)
    expect(await pathOf(control, punctuated.id)).toBe(`acme/unit/${punctuated.id}`)
  })

  it('renames the slug and rewrites every subtree path, keeping ids and bumping path_version', async () => {
    const control = await store()
    const department = await control.createDepartment(scope, { name: 'Engineering' })
    const team = await control.createTeam(scope, { departmentId: department.id, name: 'Platform' })
    const project = await control.createProject(scope, {
      departmentId: department.id, teamId: team.id, name: 'Gateway',
    })
    const projectPath = await pathOf(control, project.id)
    const key = keyFor('key-1', project.id, projectPath)
    await control.saveKeyRecord(scope, key)
    // An append-only ledger row keeps the path it was written with.
    await control.db.run(
      'INSERT INTO usage_record (org_id, request_id, completed_at, payload, received_at) VALUES (?, ?, ?, ?, ?)',
      [scope.orgId, 'req-1', '2026-11-20T00:00:00.000Z', JSON.stringify({
        requestId: 'req-1', attribution: { orgId: 'acme', path: projectPath },
      }), '2026-11-20T00:00:00.000Z'],
    )

    const before = await control.db.all<{ id: string; path_version: number }>(
      'SELECT id, path_version FROM org_unit WHERE org_id = ?', [scope.orgId],
    )
    const versions = new Map(before.map(row => [row.id, Number(row.path_version)]))

    const oldDepartmentPath = await pathOf(control, department.id)
    const oldTeamPath = await pathOf(control, team.id)
    const oldProjectPath = projectPath
    expect(await control.renameUnit(scope, department.id, 'Core Platforms')).toBe(true)

    const rows = await control.db.all<{ id: string; name: string; segment: string; path: string; path_version: number }>(
      'SELECT id, name, segment, path, path_version FROM org_unit WHERE org_id = ?', [scope.orgId],
    )
    const byId = new Map(rows.map(row => [row.id, row]))
    const renamed = byId.get(department.id)!
    expect(renamed.name).toBe('Core Platforms')
    expect(renamed.segment).toBe('core-platforms')
    expect(renamed.id).toBe(department.id)
    expect(renamed.path).toBe(`acme/core-platforms/${department.id}`)

    // Every descendant moves with the renamed ancestor, by exact prefix
    // replacement, and the leaf id of each unit never changes.
    expect(byId.get(team.id)?.path).toBe(`${renamed.path}${oldTeamPath.slice(oldDepartmentPath.length)}`)
    expect(byId.get(project.id)?.path).toBe(`${renamed.path}${oldProjectPath.slice(oldDepartmentPath.length)}`)
    for (const id of [department.id, team.id, project.id]) {
      expect(Number(byId.get(id)?.path_version)).toBeGreaterThan(versions.get(id)!)
      expect(byId.get(id)?.path?.endsWith(`/${id}`)).toBe(true)
    }

    // The key's stored path follows its unit; its identity field does not move.
    expect(await control.getKeyRecord(scope, key.id)).toMatchObject({
      orgUnitId: project.id,
      path: byId.get(project.id)?.path,
    })

    // Append-only rows are never rewritten.
    const usage = await control.db.get<{ payload: string }>(
      'SELECT payload FROM usage_record WHERE org_id = ? AND request_id = ?', [scope.orgId, 'req-1'],
    )
    expect(JSON.parse(usage!.payload).attribution.path).toBe(oldProjectPath)
  })

  it('renames a root without changing its id or path', async () => {
    const control = await store()
    await control.listOrgUnits(scope)
    expect(await control.renameUnit(scope, 'acme', 'Acme Inc')).toBe(true)
    const root = await control.db.get<{ name: string; path: string }>(
      'SELECT name, path FROM org_unit WHERE org_id = ? AND id = ?', [scope.orgId, 'acme'],
    )
    expect(root).toMatchObject({ name: 'Acme Inc', path: 'acme' })
  })
})

describe('the one-time UUID identity backfill', () => {
  /** A tenant written by the old release: human ids, unpaired paths, live refs. */
  async function legacyTenant(): Promise<SqliteDatabase> {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    await legacyUnit(database, 'acme', null, 'acme', 'acme')
    await legacyUnit(database, 'eng', 'acme', 'Engineering', 'acme/eng')
    await legacyUnit(database, 'platform', 'eng', 'Platform', 'acme/eng/platform')
    await database.run(
      'INSERT INTO budget_limit (org_id, id, target_kind, target_id, budget_window, hard_micros, anchor_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [scope.orgId, 'l1', 'unit', 'platform', 'monthly', 1000, '2026-11-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'],
    )
    await database.run(
      'INSERT INTO budget_exception (org_id, id, target_kind, target_id, budget_window, extra_micros, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [scope.orgId, 'e1', 'unit', 'platform', 'monthly', 100, '2027-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'],
    )
    await database.run(
      'INSERT INTO rate_limit (org_id, id, target_kind, target_id, rpm, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [scope.orgId, 'r1', 'unit', 'platform', 10, '2026-01-01T00:00:00.000Z'],
    )
    await database.run(
      'INSERT INTO delegations (id, org_id, principal_id, scope_unit_id, capability) VALUES (?, ?, ?, ?, ?)',
      ['d1', scope.orgId, 'u1', 'platform', 'operator'],
    )
    await database.run(
      'INSERT INTO virtual_key (org_id, id, payload, updated_at) VALUES (?, ?, ?, ?)',
      [scope.orgId, 'key-1', JSON.stringify(keyFor('key-1', 'platform', 'acme/eng/platform')), '2026-01-01T00:00:00.000Z'],
    )
    await database.run(
      'INSERT INTO usage_record (org_id, request_id, completed_at, payload, received_at) VALUES (?, ?, ?, ?, ?)',
      [scope.orgId, 'req-old', '2026-01-01T00:00:00.000Z', JSON.stringify({
        requestId: 'req-old', attribution: { orgId: 'acme', path: 'acme/eng/platform' },
      }), '2026-01-01T00:00:00.000Z'],
    )
    return database
  }

  it('rewrites ids, paths and every live reference, records history, and is idempotent', async () => {
    const database = await legacyTenant()
    const control = new ControlPlaneStore(database)
    await control.listOrgUnits(scope) // the first read runs ensureTree + backfill

    const units = await control.db.all<{ id: string; name: string; parentId: string | null; segment: string; path: string; pathVersion: number }>(
      'SELECT id, name, parent_id AS parentId, segment, path, path_version AS pathVersion FROM org_unit WHERE org_id = ?',
      [scope.orgId],
    )
    const byName = new Map(units.map(unit => [unit.name, unit]))
    const root = byName.get('acme')!
    const eng = byName.get('Engineering')!
    const platform = byName.get('Platform')!

    expect(root).toMatchObject({ id: 'acme', parentId: null, path: 'acme' })
    expect(eng.id).toMatch(UUID)
    expect(platform.id).toMatch(UUID)
    expect(eng.parentId).toBe('acme')
    expect(platform.parentId).toBe(eng.id)
    expect(eng.path).toBe(`acme/engineering/${eng.id}`)
    expect(platform.path).toBe(`acme/engineering/${eng.id}/platform/${platform.id}`)
    expect(units.every(unit => Number(unit.pathVersion) >= 3)).toBe(true)

    // Live references point at the new id.
    expect((await control.listBudgetLimits(scope))[0]?.targetId).toBe(platform.id)
    expect((await control.db.get<{ target_id: string }>('SELECT target_id FROM budget_exception WHERE org_id = ?', [scope.orgId]))?.target_id).toBe(platform.id)
    expect((await control.db.get<{ target_id: string }>('SELECT target_id FROM rate_limit WHERE org_id = ?', [scope.orgId]))?.target_id).toBe(platform.id)
    expect((await control.listDelegations(scope))[0]?.scopeUnitId).toBe(platform.id)

    // The key payload carries the new path and the new unit id.
    expect(await control.getKeyRecord(scope, 'key-1')).toMatchObject({
      orgUnitId: platform.id,
      path: platform.path,
    })

    // The mapping is recorded for correlation with append-only rows.
    const history = await control.db.all<{ old_id: string; new_id: string; old_path: string; new_path: string }>(
      'SELECT old_id, new_id, old_path, new_path FROM org_unit_identity_history WHERE org_id = ? ORDER BY old_path',
      [scope.orgId],
    )
    expect(history).toHaveLength(2)
    expect(history[0]).toMatchObject({ old_id: 'eng', new_id: eng.id, old_path: 'acme/eng', new_path: eng.path })
    expect(history[1]).toMatchObject({ old_id: 'platform', new_id: platform.id, old_path: 'acme/eng/platform', new_path: platform.path })

    // The ledger keeps its original snapshot; the history table is the bridge.
    const usage = await control.db.get<{ payload: string }>(
      'SELECT payload FROM usage_record WHERE org_id = ? AND request_id = ?', [scope.orgId, 'req-old'],
    )
    expect(JSON.parse(usage!.payload).attribution.path).toBe('acme/eng/platform')

    // A second read, and a re-run of migrate, change nothing and add no history.
    await control.listOrgUnits(scope)
    await ControlPlaneStore.migrate(database)
    const again = await control.db.all<{ id: string; path: string }>(
      'SELECT id, path FROM org_unit WHERE org_id = ? ORDER BY path', [scope.orgId],
    )
    expect(again.map(unit => [unit.id, unit.path])).toEqual(units.map(unit => [unit.id, unit.path]))
    expect((await control.db.all('SELECT * FROM org_unit_identity_history WHERE org_id = ?', [scope.orgId])).length).toBe(2)
  })
})

describe('scope filtering with paired paths', () => {
  it('keeps children and search inside a unit subtree boundary', async () => {
    const control = await store()
    const eng = await control.createDepartment(scope, { name: 'Engineering' })
    const sales = await control.createDepartment(scope, { name: 'Sales' })
    const platform = await control.createTeam(scope, { departmentId: eng.id, name: 'Platform' })
    await control.createTeam(scope, { departmentId: sales.id, name: 'Field' })

    const children = await control.listOrgUnitChildren(scope, {
      parentId: scope.orgId,
      scopeRoot: scope.orgId,
      scopePattern: `${scope.orgId}/%`,
      limit: 20,
      offset: 0,
    })
    expect(children.units.map(unit => unit.id).sort()).toEqual([eng.id, sales.id].sort())
    expect(children.total).toBe(2)

    const engPath = await pathOf(control, eng.id)
    const engChildren = await control.listOrgUnitChildren(scope, {
      parentId: eng.id,
      scopeRoot: engPath,
      scopePattern: `${engPath}/%`,
      limit: 20,
      offset: 0,
    })
    expect(engChildren.units.map(unit => unit.id)).toEqual([platform.id])
    expect(engChildren.total).toBe(1)

    const search = await control.searchOrgUnits(scope, {
      scopeRoot: engPath,
      scopePattern: `${engPath}/%`,
      namePattern: '%eng%',
      pathPattern: '%eng%',
      limit: 20,
    })
    expect(search.units.map(unit => unit.id)).toContain(eng.id)
    expect(search.units.map(unit => unit.id)).toContain(platform.id)
    expect(search.units.map(unit => unit.id)).not.toContain(sales.id)
  })
})
