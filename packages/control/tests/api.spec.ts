import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument, Subject } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  subjectFromClaims,
} from '@aifudogs/gateway-control'
import type { AdminAuditReadScope, ApiRequest } from '@aifudogs/gateway-control'

const signer = createHmacSigner('test-secret')

/** The policy document: an org admin for acme. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'operator', actions: ['session:read', 'org:read', 'org:write', 'key:issue', 'budget:read', 'budget:write', 'audit:read', 'scim:read', 'scim:write'], resources: ['*'] },
      { name: 'viewer', actions: ['session:read', 'org:read', 'key:issue', 'budget:read', 'usage:read', 'audit:read', 'models:list'], resources: ['*'] },
      { name: 'auditor', actions: ['audit:read', 'audit:verify', 'org:read', 'budget:read', 'usage:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'admin@globex', role: 'admin', scope: 'globex' },
      // Scopes are materialized paths: `<org>/<slug>/<id>/<slug>/<id>`.
      { principalId: 'dept@acme', role: 'operator', scope: 'acme/engineering/eng' },
      { principalId: 'team@acme', role: 'viewer', scope: 'acme/engineering/eng/platform/platform' },
      { principalId: 'auditor@acme', role: 'auditor', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

/** A built API over a store; the database is shareable across instances. */
async function build(
  database = new SqliteDatabase(':memory:'),
  options: {
    readonly authenticate?: (
      headers: Record<string, string | readonly string[] | undefined>,
    ) => Promise<Subject | undefined>
    readonly auditReads?: AdminAuditReadScope
  } = {},
): Promise<{ api: ControlPlaneApi; sessions: MemorySessionStore; audit: SqliteAdminAudit }> {
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const bundle = compilePolicyBundle(1, document(), signer)
  const policy = await PolicyEvaluator.create(bundle, { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    ...(options.auditReads === undefined ? {} : { auditReads: options.auditReads }),
    policy,
    authenticate: options.authenticate ?? (async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    }),
  })
  return { api, sessions, audit }
}

/** A request with a session bearer. */
function request(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/org',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
  const minted = await sessions.create({
    principalId,
    principalType: 'user',
    orgId: 'acme',
    roles: [],
  })
  return minted.token
}

describe('the control-plane API', () => {
  it('refuses an unauthenticated request', async () => {
    const { api } = await build()
    const response = await api.handle(request(undefined))
    expect(response.status).toBe(401)
  })

  it('refuses a caller with no grant', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'stranger')
    const response = await api.handle(request(token))
    expect(response.status).toBe(403)
    expect((response.body as { error: { code: string } }).error.code).toBe('no_covering_grant')
  })

  it('refuses an action the caller\'s role does not permit', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'team@acme')
    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'dept-1', name: 'Platform' },
    }))
    // A team admin may not create a department: their role carries no
    // org:write.
    expect(response.status).toBe(403)
  })

  it('lets an org admin read the org tree', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const response = await api.handle(request(token))
    expect(response.status).toBe(200)
    expect((response.body as { orgId: string }).orgId).toBe('acme')
  })

  it('lets a delegated admin create a department inside their subtree', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'dept@acme')
    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'dept-1', name: 'Platform' },
    }))
    expect(response.status).toBe(200)
  })

  it('narrows the org tree to a delegated admin\'s subtree', async () => {
    const { api, sessions } = await build()
    const admin = await session(sessions, 'admin@acme')
    for (const body of [
      { id: 'eng', name: 'Engineering' },
      { id: 'sales', name: 'Sales' },
    ]) {
      await api.handle(request(admin, { method: 'POST', path: '/admin/org/departments', body }))
    }
    await api.handle(request(admin, { method: 'POST', path: '/admin/org/teams', body: { id: 'platform', departmentId: 'eng', name: 'Platform' } }))
    await api.handle(request(admin, { method: 'POST', path: '/admin/org/teams', body: { id: 'field', departmentId: 'sales', name: 'Field' } }))
    await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/delegations',
      body: { id: 'd-eng', principalId: 'dept@acme', capability: 'operator', scopeUnitId: 'eng' },
    }))

    const team = await session(sessions, 'team@acme')
    const units = await api.handle(request(team, { path: '/admin/org/units' }))
    expect(units.status).toBe(200)
    expect((units.body as Array<{ id: string }>).map(unit => unit.id)).toEqual(['platform'])
    const delegations = await api.handle(request(team, { path: '/admin/delegations' }))
    expect(delegations.body).toEqual([])

    const department = await session(sessions, 'dept@acme')
    const subtree = await api.handle(request(department, { path: '/admin/org/units' }))
    expect((subtree.body as Array<{ id: string }>).map(unit => unit.id)).toEqual(['eng', 'platform'])
    const visible = await api.handle(request(department, { path: '/admin/delegations' }))
    expect((visible.body as Array<{ id: string }>).map(entry => entry.id)).toEqual(['d-eng'])

    // The org admin still reads the whole tenant.
    const whole = await api.handle(request(admin, { path: '/admin/org/units' }))
    expect((whole.body as Array<{ id: string }>).map(unit => unit.id).sort())
      .toEqual(['acme', 'eng', 'field', 'platform', 'sales'])
  })

  it('reports the effective scope, not the home scope, in the session oracle', async () => {
    const { api, sessions } = await build()
    const team = await session(sessions, 'team@acme')
    const response = await api.handle(request(team, { path: '/admin/session' }))
    expect(response.status).toBe(200)
    const body = response.body as {
      scope: { orgId: string; orgUnitId?: string; path?: string }
      subject: { scope: { orgId: string; orgUnitId?: string } }
    }
    expect(body.scope).toEqual({
      orgId: 'acme',
      orgUnitId: 'platform',
      path: 'acme/engineering/eng/platform/platform',
    })
    expect(body.subject.scope).toEqual({ orgId: 'acme' })
  })

  it('refuses a principal with no tenant instead of failing the audit insert', async () => {
    // An IdP that omits the `org` claim used to mint a session whose subject
    // had no scope; the first authorized route then bound `undefined` to the
    // audit row's `org_id` and answered 500. The refusal is now explicit.
    const { api, audit } = await build(new SqliteDatabase(':memory:'), {
      authenticate: async () => ({
        principalId: 'claims-without-org',
        principalType: 'user',
        scope: {} as Subject['scope'],
        roles: ['admin'],
        attributes: {},
      }),
    })
    const response = await api.handle(request('any', { path: '/admin/org' }))
    expect(response.status).toBe(401)
    expect((response.body as { error: { code: string } }).error.code).toBe('unauthenticated')
    // A principal the gateway cannot tenant cannot be audited into a tenant's
    // trail; the refusal is not attributed to a made-up organization.
    expect(await audit.query({ orgId: 'acme' })).toEqual([])
  })

  it('refuses a malformed resource id outright', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const response = await api.handle(request(token, { path: '/admin/org/units/__proto__', method: 'DELETE' }))
    expect(response.status).toBe(403)
    expect((response.body as { error: { code: string } }).error.code).toBe('invalid_resource')
  })

  it('audits every action with the actor and the target', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'dept-1', name: 'Platform' },
    }))
    const denied = await api.handle(request(token, { path: '/admin/org/units/nope', method: 'DELETE' }))
    // The failed delete was audited too: the trail records what was tried.
    expect(denied.status).toBe(400)
    const view = await api.handle(request(token, {
      path: '/admin/audit',
      body: { limit: 50 },
    }))
    const entries = (view.body as { entries: Array<{ actor: string; action: string; target: string; outcome: string }> }).entries
    expect(entries.some(entry => entry.actor === 'admin@acme' && entry.action === 'org:write:department' && entry.outcome === 'allow')).toBe(true)
    expect(entries.some(entry => entry.action === 'org:write:org' && entry.outcome === 'error')).toBe(true)
  })

  it('does not audit routine console reads, but still audits writes', async () => {
    const { api, sessions, audit } = await build()
    const token = await session(sessions, 'admin@acme')
    for (const path of ['/admin/org', '/admin/org/units']) {
      const response = await api.handle(request(token, { path }))
      expect(response.status, path).toBe(200)
    }
    // Routine GETs produced no trail rows at all — that was 99.9% of the
    // 3.7M rows in the pre-prune control.sqlite.
    expect(await audit.query({ orgId: 'acme' })).toEqual([])

    const written = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'dept-1', name: 'Platform' },
    }))
    expect(written.status).toBe(200)
    const entries = await audit.query({ orgId: 'acme' })
    expect(entries).toHaveLength(1)
    expect(entries[0]!.action).toBe('org:write:department')
    expect(entries[0]!.outcome).toBe('allow')
  })

  it('keeps sensitive reads and every denial in the trail', async () => {
    const { api, sessions, audit } = await build()
    const token = await session(sessions, 'admin@acme')
    expect((await api.handle(request(token, {
      path: '/admin/audit',
      headers: { authorization: `Bearer ${token}`, 'x-audit-view': 'view-sensitive' },
    }))).status).toBe(200)
    const stranger = await session(sessions, 'no-grants@acme')
    expect((await api.handle(request(stranger, { path: '/admin/org' }))).status).toBe(403)

    const actions = (await audit.query({ orgId: 'acme' })).map(entry => `${entry.action}:${entry.outcome}`)
    expect(actions).toContain('audit:read:audit:allow')
    expect(actions).toContain('org:read:org:deny')
  })

  it('honours the configured read-audit scope without dropping writes', async () => {
    for (const [scope, expected] of [['all', 1], ['sensitive', 0], ['none', 0]] as const) {
      const { api, sessions, audit } = await build(new SqliteDatabase(':memory:'), { auditReads: scope })
      const token = await session(sessions, 'admin@acme')
      expect((await api.handle(request(token, { path: '/admin/org' }))).status).toBe(200)
      expect(await audit.query({ orgId: 'acme' })).toHaveLength(expected)

      const written = await api.handle(request(token, {
        method: 'POST',
        path: '/admin/org/departments',
        body: { id: 'dept-1', name: 'Platform' },
      }))
      expect(written.status).toBe(200)
      expect((await audit.query({ orgId: 'acme' })).some(entry => entry.outcome === 'allow')).toBe(true)
    }
  })

  it('audits one row per audit-page visit, not one per poll', async () => {
    const { api, sessions, audit } = await build()
    const token = await session(sessions, 'admin@acme')
    const open = (view?: string): Promise<ApiResponse> => api.handle(request(token, {
      path: '/admin/audit',
      ...(view === undefined ? {} : { headers: { authorization: `Bearer ${token}`, 'x-audit-view': view } }),
    }))

    // Overview's widget and API clients send no view token: no trail row.
    expect((await open()).status).toBe(200)
    // A visit writes exactly one row; polls of the same visit write none.
    expect((await open('view-1')).status).toBe(200)
    for (let i = 0; i < 5; i++) expect((await open('view-1')).status).toBe(200)
    // Navigating away and back is a new access.
    expect((await open('view-2')).status).toBe(200)

    const rows = (await audit.query({ orgId: 'acme' })).filter(entry => entry.action === 'audit:read:audit')
    expect(rows).toHaveLength(2)
  })

  it('lists the org units behind the console hierarchy', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    await api.handle(request(token, { method: 'POST', path: '/admin/org/departments', body: { id: 'd-eng', name: 'Engineering' } }))
    await api.handle(request(token, { method: 'POST', path: '/admin/org/teams', body: { id: 't-platform', departmentId: 'd-eng', name: 'Platform' } }))
    const response = await api.handle(request(token, { path: '/admin/org/units' }))
    expect(response.status).toBe(200)
    const units = response.body as Array<{ id: string; parentId?: string; kind: string; path: string }>
    expect(units).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'd-eng', kind: 'department' }),
      expect.objectContaining({ id: 't-platform', parentId: 'd-eng', kind: 'team' }),
    ]))
  })

  it('filters the audit trail by target as well as actor', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    await api.handle(request(token, { method: 'POST', path: '/admin/org/departments', body: { id: 'd-one', name: 'One' } }))
    await api.handle(request(token, { method: 'POST', path: '/admin/org/departments', body: { id: 'd-two', name: 'Two' } }))
    const all = await api.handle(request(token, { path: '/admin/audit' }))
    const target = (all.body as { entries: Array<{ target: string }> }).entries[0]!.target
    const response = await api.handle(request(token, { path: '/admin/audit', method: 'POST', body: { target } }))
    expect(response.status).toBe(200)
    const entries = (response.body as { entries: Array<{ target: string }> }).entries
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every(entry => entry.target === target)).toBe(true)
  })

  it('refuses an action the role does not permit', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'dept-1', name: 'x' },
    }))
    expect(response.status).toBe(403)
  })

  it('lets an org admin provision a SCIM user', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/scim/Users',
      body: { userName: 'alice', org: 'acme' },
    }))
    expect(created.status).toBe(200)
    const read = await api.handle(request(token, { path: '/admin/scim/Users' }))
    expect((read.body as Array<{ userName: string }>)[0]?.userName).toBe('alice')
  })

  it('keeps one org\'s SCIM users out of another\'s view', async () => {
    const { api, sessions } = await build()
    const admin = await session(sessions, 'admin@acme')
    await api.handle(request(admin, { method: 'POST', path: '/admin/scim/Users', body: { userName: 'alice', org: 'acme' } }))
    const other = await sessions.create({ principalId: 'admin@globex', principalType: 'user', orgId: 'globex', roles: [] })
    const response = await api.handle(request(other.token, { path: '/admin/scim/Users' }))
    expect((response.body as unknown[])).toHaveLength(0)
  })

  it('keeps a provisioned SCIM user across control-plane instances', async () => {
    const database = new SqliteDatabase(':memory:')
    const first = await build(database)
    const admin = await session(first.sessions, 'admin@acme')
    const created = await first.api.handle(request(admin, {
      method: 'POST',
      path: '/admin/scim/Users',
      body: { userName: 'alice', org: 'acme' },
    }))
    expect(created.status).toBe(200)

    // A second instance over the same database is what a restart looks like
    // to the API: nothing carries over in memory.
    const second = await build(database)
    const token = await session(second.sessions, 'admin@acme')
    const listed = await second.api.handle(request(token, { path: '/admin/scim/Users' }))
    expect(listed.status).toBe(200)
    expect((listed.body as Array<{ userName: string }>).map(user => user.userName)).toContain('alice')
  })

  it('keeps a provisioned group across control-plane instances', async () => {
    const database = new SqliteDatabase(':memory:')
    const first = await build(database)
    const admin = await session(first.sessions, 'admin@acme')
    const created = await first.api.handle(request(admin, {
      method: 'POST',
      path: '/admin/scim/Groups',
      body: { displayName: 'platform', org: 'acme', department: 'eng' },
    }))
    expect(created.status).toBe(200)

    const second = await build(database)
    const token = await session(second.sessions, 'admin@acme')
    const listed = await second.api.handle(request(token, { path: '/admin/scim/Groups' }))
    expect((listed.body as Array<{ displayName: string }>).map(group => group.displayName)).toContain('platform')
  })

  it('authorizes every live route in the table, and answers 410 on a retired one', async () => {
    const { api, sessions } = await build()
    const routes = api.routeTable
    // Guards against the test passing because the table is empty.
    expect(routes.length).toBeGreaterThan(15)
    const stranger = await session(sessions, 'stranger')
    for (const route of routes) {
      const path = route.template.replace(':id', 'r1')
      if (route.retired) {
        // A retired path is `410 gone` before authentication: the route is
        // gone, so an anonymous caller must be told what replaced it.
        const retired = await api.handle({ method: route.method, path, headers: {} })
        expect(retired.status, `${route.method} ${path} is retired`).toBe(410)
        continue
      }
      const anonymous = await api.handle({ method: route.method, path, headers: {} })
      expect(anonymous.status, `${route.method} ${path} without a credential`).toBe(401)
      const ungranted = await api.handle({
        method: route.method,
        path,
        headers: { authorization: `Bearer ${stranger}` },
      })
      expect(ungranted.status, `${route.method} ${path} without a grant`).toBe(403)
    }
  })

  it('records the authority the actor exercised, not their position', async () => {
    const { api, sessions } = await build()
    const delegate = await session(sessions, 'dept@acme')
    await api.handle(request(delegate, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'dept-data', name: 'Data' },
    }))

    const admin = await session(sessions, 'admin@acme')
    const view = await api.handle(request(admin, { path: '/admin/audit' }))
    const entries = (view.body as { entries: Array<{ actor: string; scope: string; outcome: string }> }).entries
    const row = entries.find(entry => entry.actor === 'dept@acme')
    // The actor sits in the organization but acted as a department admin; the
    // trail names the delegation, because that is what made the action legal.
    expect(row?.scope).toBe('acme/engineering/eng')
    expect(row?.outcome).toBe('allow')
  })

  it('creates a project-scoped delegation', async () => {
    const { api, sessions } = await build()
    const admin = await session(sessions, 'admin@acme')
    const create = async (path: string, body: Record<string, unknown>): Promise<void> => {
      const response = await api.handle(request(admin, { method: 'POST', path, body }))
      expect(response.status).toBe(200)
    }
    await create('/admin/org/departments', { id: 'eng', name: 'Engineering' })
    await create('/admin/org/teams', { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await create('/admin/org/projects', { id: 'gateway', departmentId: 'eng', teamId: 'platform', name: 'Gateway' })

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/delegations',
      body: {
        id: 'd1',
        principalId: 'u1',
        capability: 'viewer',
        scopeUnitId: 'gateway',
      },
    }))
    expect(response.status).toBe(200)
    expect((response.body as { projectId?: string }).scopeUnitId).toBe('gateway')
  })

  it('maps an SSO session into a subject', () => {
    const subject = subjectFromClaims({ principalId: 'u1', principalType: 'user', orgId: 'acme', departmentId: 'eng', roles: ['developer'] })
    expect(subject.scope).toEqual({ orgId: 'acme', departmentId: 'eng' })
    expect(subject.roles).toEqual(['developer'])
  })
})
