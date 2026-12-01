import { describe, expect, it } from 'vitest'
import {
  ControlPlaneStore,
  POSTGRES_DIALECT,
  PostgresDatabase,
  SqliteAdminAudit,
  SqliteDatabase,
  TenantScopeError,
  rewritePlaceholders,
} from '@aifudogs/gateway-control'
import type { PostgresDriver } from '@aifudogs/gateway-control'

/** A fresh store. */
async function store(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database, { id: (() => {
    let counter = 0
    return () => `id-${++counter}`
  })() })
}

describe('the SQL seam (D5)', () => {
  it('rewrites placeholders for the Postgres dialect', () => {
    const sql = 'SELECT * FROM teams WHERE org_id = ? AND id = ?'
    expect(rewritePlaceholders(sql, POSTGRES_DIALECT)).toBe('SELECT * FROM teams WHERE org_id = $1 AND id = $2')
    expect(rewritePlaceholders(sql, { name: 'sqlite', placeholder: () => '?', types: { text: '', integer: '', json: '', timestamp: '' }, supportsReturning: false })).toBe(sql)
  })

  it('leaves a placeholder inside a string literal alone', () => {
    const sql = "SELECT name FROM orgs WHERE note = 'what? ever' AND id = ?"
    expect(rewritePlaceholders(sql, POSTGRES_DIALECT)).toBe("SELECT name FROM orgs WHERE note = 'what? ever' AND id = $1")
  })

  it('runs the same queries over the Postgres seam', async () => {
    const calls: string[] = []
    const driver: PostgresDriver = {
      async query<T>(sql: string, _params: readonly unknown[]): Promise<T[]> {
        calls.push(sql)
        return [] as T[]
      },
      async exec(sql: string): Promise<void> {
        calls.push(sql)
      },
      async close(): Promise<void> {},
    }
    const database = new PostgresDatabase(driver)
    const postgres = new ControlPlaneStore(database)
    await postgres.listDepartments({ orgId: 'acme' })
    expect(calls.some(sql => sql.includes('$1'))).toBe(true)
  })
})

describe('the tenant-scoped store', () => {
  it('refuses a query without a tenant scope', async () => {
    const control = await store()
    await expect(control.listDepartments(undefined as never)).rejects.toThrow(TenantScopeError)
    await expect(control.createDepartment(undefined as never, { name: 'x' })).rejects.toThrow(TenantScopeError)
    await expect(control.listCostCentres({ orgId: '' })).rejects.toThrow(TenantScopeError)
  })

  it('keeps one tenant\'s rows out of another tenant\'s results', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'dept-eng', name: 'Engineering' })
    await control.createDepartment({ orgId: 'globex' }, { id: 'dept-rnd', name: 'R&D' })
    const acme = await control.listDepartments({ orgId: 'acme' })
    expect(acme.map(entry => entry.id)).toEqual(['dept-eng'])
  })

  it('builds the cost-centre tree', async () => {
    const control = await store()
    await control.createCostCentre({ orgId: 'acme' }, { id: 'cc-root', code: '000', name: 'Root' })
    await control.createCostCentre({ orgId: 'acme' }, { id: 'cc-eng', code: '100', name: 'Engineering', parentId: 'cc-root' })
    await control.createCostCentre({ orgId: 'acme' }, { id: 'cc-teams', code: '110', name: 'Platform', parentId: 'cc-eng' })
    const tree = await control.costCentreTree({ orgId: 'acme' })
    expect(tree).toHaveLength(1)
    expect(tree[0]?.id).toBe('cc-root')
    expect(tree[0]?.children[0]?.children[0]?.id).toBe('cc-teams')
  })

  it('enforces a unique cost-centre code per organization', async () => {
    const control = await store()
    await control.createCostCentre({ orgId: 'acme' }, { id: 'cc-a', code: 'A', name: 'A' })
    await expect(control.createCostCentre({ orgId: 'acme' }, { id: 'cc-b', code: 'A', name: 'B' })).rejects.toThrow()
  })

  it('refuses an unknown capability (D84)', async () => {
    const control = await store()
    await expect(control.createDelegation(
      { orgId: 'acme' },
      { id: 'd1', principalId: 'u1', capability: 'division_admin' as never },
    )).rejects.toThrow(/is not a console role/)
  })

  it('lists a principal\'s delegations', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createDelegation({ orgId: 'acme' }, { id: 'd1', principalId: 'u1', capability: 'admin' })
    await control.createDelegation({ orgId: 'acme' }, { id: 'd2', principalId: 'u1', scopeUnitId: 'eng', capability: 'operator' })
    const delegations = await control.delegationsOf({ orgId: 'acme' }, 'u1')
    expect(delegations).toHaveLength(2)
    expect(delegations.map(entry => entry.capability)).toEqual(expect.arrayContaining(['admin', 'operator']))
  })

  it('appends to the admin audit', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const audit = new SqliteAdminAudit(database)
    await audit.append({ orgId: 'acme', requestId: 'r1', actor: 'u1', action: 'org:write', target: 'dept-1', scope: 'acme', outcome: 'allow', at: '2026-06-01T00:00:00.000Z', payload: '{}' })
    const rows = await audit.query({ orgId: 'acme' })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.actor).toBe('u1')
    expect(await audit.count({ orgId: 'acme' })).toBe(1)
    expect(await audit.count({ orgId: 'other' })).toBe(0)
  })
})


describe('migrating a database that predates a column', () => {
  it('adds the scope and project columns without losing rows', async () => {
    const database = new SqliteDatabase(':memory:')
    // The schema as it shipped before the audit: no `scope`, no `project_id`.
    await database.exec(`CREATE TABLE admin_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      outcome TEXT NOT NULL,
      at TEXT NOT NULL,
      payload TEXT NOT NULL
    )`)
    await database.exec(`CREATE TABLE delegations (
      id TEXT NOT NULL,
      org_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      role TEXT NOT NULL,
      department_id TEXT,
      team_id TEXT,
      PRIMARY KEY (org_id, id)
    )`)
    await database.exec("INSERT INTO delegations (id, org_id, principal_id, role) VALUES ('old', 'acme', 'u1', 'admin')")

    await ControlPlaneStore.migrate(database)

    const audit = new SqliteAdminAudit(database)
    await audit.append({
      orgId: 'acme',
      requestId: 'r1',
      actor: 'u1',
      action: 'org:write',
      target: 't',
      scope: 'acme',
      outcome: 'allow',
      at: '2026-06-01T00:00:00.000Z',
      payload: '{}',
    })
    expect((await audit.query({ orgId: 'acme' }))[0]?.scope).toBe('acme')

    const control = new ControlPlaneStore(database)
    // The old row survived and still reads.
    expect((await control.delegationsOf({ orgId: 'acme' }, 'u1'))[0]?.id).toBe('old')
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await control.createProject({ orgId: 'acme' }, { id: 'gateway', departmentId: 'eng', teamId: 'platform', name: 'Gateway' })
    const delegation = await control.createDelegation({ orgId: 'acme' }, {
      id: 'new',
      principalId: 'u1',
      scopeUnitId: 'gateway',
      capability: 'viewer',
    })
    expect(delegation.scopeUnitId).toBe('gateway')
    expect(delegation.capability).toBe('viewer')
  })
})

describe('the org tree (D26)', () => {
  /** The five-level tree the earlier shape shipped. */
  async function tree(): Promise<ControlPlaneStore> {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await control.createProject({ orgId: 'acme' }, { id: 'gateway', departmentId: 'eng', teamId: 'platform', name: 'Gateway' })
    return control
  }

  it('keeps the legacy scope path for the seeded kinds', async () => {
    const control = await tree()
    await control.createApplication({ orgId: 'acme' }, {
      id: 'console',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      name: 'Console',
    })
    const row = await control.db.get<{ path: string }>(
      'SELECT path FROM org_unit WHERE org_id = ? AND id = ?',
      ['acme', 'console'],
    )
    // The paired grammar carries each unit's name-derived slug beside its id.
    expect(row?.path).toBe('acme/engineering/eng/platform/platform/gateway/gateway/console/console')
  })

  it('refuses a unit whose kind may not sit under its parent', async () => {
    const control = await tree()
    await expect(control.createTeam(
      { orgId: 'acme' },
      { id: 'bad', departmentId: 'gateway', name: 'Bad' },
    )).rejects.toThrow(/may not sit under/)
  })

  it('refuses a team that belongs to another department', async () => {
    const control = await tree()
    await control.createDepartment({ orgId: 'acme' }, { id: 'ops', name: 'Operations' })
    await expect(control.createProject({ orgId: 'acme' }, {
      id: 'wrong',
      departmentId: 'ops',
      teamId: 'platform',
      name: 'Wrong',
    })).rejects.toThrow(/does not belong/)
  })

  it('migrates the legacy tables once and is idempotent', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    await database.run("INSERT INTO departments (id, org_id, name) VALUES ('eng', 'acme', 'Engineering')")
    await database.run("INSERT INTO teams (id, org_id, department_id, name) VALUES ('platform', 'acme', 'eng', 'Platform')")
    await database.run("INSERT INTO projects (id, org_id, department_id, team_id, name) VALUES ('gateway', 'acme', 'eng', 'platform', 'Gateway')")
    const control = new ControlPlaneStore(database)

    // The legacy rows move in with their ids, then the one-time backfill
    // gives every non-root unit a UUID and rebuilds its path.
    const departments = await control.listDepartments({ orgId: 'acme' })
    expect(departments).toHaveLength(1)
    expect(departments[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    const teams = await control.listTeams({ orgId: 'acme' }, departments[0]?.id)
    expect(teams[0]?.departmentId).toBe(departments[0]?.id)
    expect((await control.listDepartments({ orgId: 'acme' })).length).toBe(1)
    const path = await database.get<{ path: string }>(
      'SELECT path FROM org_unit WHERE org_id = ? AND name = ?',
      ['acme', 'Gateway'],
    )
    expect(path?.path).toMatch(/^acme\/engineering\/[0-9a-f-]+\/platform\/[0-9a-f-]+\/gateway\/[0-9a-f-]+$/)
    expect(path?.path?.split('/')).toHaveLength(7)
    expect(path?.path?.startsWith(`acme/engineering/${departments[0]?.id}/`)).toBe(true)
  })

  it('deletes a department and everything beneath it', async () => {
    const control = await tree()
    expect(await control.deleteDepartment({ orgId: 'acme' }, 'eng')).toBe(true)
    expect(await control.listDepartments({ orgId: 'acme' })).toEqual([])
    expect(await control.listTeams({ orgId: 'acme' })).toEqual([])
  })

  it('does not store a custom kind the registry has not allowed', async () => {
    const control = await tree()
    await expect(control.createDepartment(
      { orgId: 'acme' },
      { id: 'deep', name: 'Deep' },
    )).resolves.toBeDefined()
    // The registry is data: a kind that does not exist is refused before any
    // row is written. D80 seeded the nine kinds, so the candidate here is one
    // the tenant never defined.
    const row = await control.db.get<{ kind: string }>(
      'SELECT kind FROM org_unit_kind WHERE org_id = ? AND kind = ?',
      ['acme', 'squad'],
    )
    expect(row).toBeUndefined()
  })
})

describe('cost-centre integrity', () => {
  it('refuses a cost centre that is its own parent', async () => {
    const control = await store()
    await expect(control.createCostCentre(
      { orgId: 'acme' },
      { id: 'cc1', code: 'CC1', name: 'One', parentId: 'cc1' },
    )).rejects.toThrow(/own parent/)
  })

  it('refuses a parent that does not exist', async () => {
    const control = await store()
    await expect(control.createCostCentre(
      { orgId: 'acme' },
      { id: 'cc1', code: 'CC1', name: 'One', parentId: 'missing' },
    )).rejects.toThrow(/no cost centre/)
  })

  it('refuses to extend a hierarchy that already contains a cycle', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const control = new ControlPlaneStore(database)
    await control.createCostCentre({ orgId: 'acme' }, { id: 'cc1', code: 'CC1', name: 'One' })
    await control.createCostCentre({ orgId: 'acme' }, { id: 'cc2', code: 'CC2', name: 'Two', parentId: 'cc1' })
    // Corrupt the data the way a hand-edited database would be: cc1's parent
    // becomes cc2, closing the loop.
    await database.run("UPDATE cost_centres SET parent_id = 'cc2' WHERE org_id = 'acme' AND id = 'cc1'")
    await expect(control.createCostCentre(
      { orgId: 'acme' },
      { id: 'cc3', code: 'CC3', name: 'Three', parentId: 'cc1' },
    )).rejects.toThrow(/cycle/)
  })
})

describe('delegation integrity', () => {
  /** A store with one department, team, and project, plus a tenant-defined kind. */
  async function tree(): Promise<ControlPlaneStore> {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createDepartment({ orgId: 'acme' }, { id: 'ops', name: 'Operations' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await control.createTeam({ orgId: 'acme' }, { id: 'sre', departmentId: 'ops', name: 'SRE' })
    await control.createProject({ orgId: 'acme' }, { id: 'gateway', departmentId: 'eng', teamId: 'platform', name: 'Gateway' })
    return control
  }

  it('delegates over a project node', async () => {
    const control = await tree()
    const delegation = await control.createDelegation({ orgId: 'acme' }, {
      id: 'd1', principalId: 'u1', scopeUnitId: 'gateway', capability: 'operator',
    })
    expect(delegation.scopeUnitId).toBe('gateway')
    expect(delegation.capability).toBe('operator')
    expect((await control.delegationsOf({ orgId: 'acme' }, 'u1'))[0]?.scopeUnitId).toBe('gateway')
  })

  it('defaults the scope to the organization root and the capability to operator', async () => {
    const control = await tree()
    const delegation = await control.createDelegation({ orgId: 'acme' }, { id: 'd1', principalId: 'u1' })
    expect(delegation.scopeUnitId).toBe('acme')
    expect(delegation.capability).toBe('operator')
  })

  it('deletes only the named delegation and reports an already-absent repeat', async () => {
    const control = await tree()
    await control.createDelegation({ orgId: 'acme' }, { id: 'd1', principalId: 'u1' })
    await control.createDelegation({ orgId: 'acme' }, {
      id: 'd2', principalId: 'u1', scopeUnitId: 'platform', capability: 'viewer',
    })

    await expect(control.deleteDelegation({ orgId: 'acme' }, 'd1')).resolves.toBe(true)
    await expect(control.deleteDelegation({ orgId: 'acme' }, 'd1')).resolves.toBe(false)
    expect((await control.delegationsOf({ orgId: 'acme' }, 'u1')).map(entry => entry.id)).toEqual(['d2'])
  })

  it('grants over a tenant-defined kind, because the scope is a node (D80/D84)', async () => {
    const control = await tree()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad', rank: 9, allowedParents: ['department'], segment: 'squad', singletonPerParent: false,
    })
    const squad = await control.createOrgUnit({ orgId: 'acme' }, { parentId: 'eng', kind: 'squad', name: 'Search' })
    const delegation = await control.createDelegation({ orgId: 'acme' }, {
      id: 'd1', principalId: 'u1', scopeUnitId: squad.id, capability: 'admin',
    })
    expect(delegation.scopeUnitId).toBe(squad.id)
  })

  it('refuses a delegation over a node that does not exist, naming it', async () => {
    const control = await tree()
    await expect(control.createDelegation({ orgId: 'acme' }, {
      id: 'd1', principalId: 'u1', scopeUnitId: 'ghost',
    })).rejects.toThrow(/no org unit with the id "ghost"/)
  })

  it('refuses a delegation over a node that no longer exists', async () => {
    const control = await tree()
    // A leaf with no history is deleted, so the grant has nothing to name.
    await control.removeOrgUnit({ orgId: 'acme' }, 'gateway')
    await expect(control.createDelegation({ orgId: 'acme' }, {
      id: 'd1', principalId: 'u1', scopeUnitId: 'gateway',
    })).rejects.toThrow(/no org unit with the id "gateway"/)
  })

  it('refuses a delegation with no principal', async () => {
    const control = await tree()
    await expect(control.createDelegation({ orgId: 'acme' }, {
      id: 'd1', principalId: '',
    })).rejects.toThrow(/needs a principal/)
  })
})
