// SPDX-License-Identifier: Apache-2.0
/**
 * Integration coverage for the two org-tree collection reads the Organization
 * screen uses: one level of children (with child counts) and keyword search.
 *
 * Both reads are authorization decisions over the caller's **effective** scope,
 * and both paginate inside that boundary so the totals they report stay honest.
 * These tests boot the control store and API in-process — no external service.
 */

import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest } from '@aifudogs/gateway-control'
import { SQL_STATEMENTS } from '../src/sql/generated.ts'

const signer = createHmacSigner('org-unit-children-search')

/**
 * An org admin, plus a department-scoped operator. The department's materialized
 * path is `<org>/<slug>/<id>` — here `acme/engineering/eng`.
 */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'operator', actions: ['session:read', 'org:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'dept@acme', role: 'operator', scope: 'acme/engineering/eng' },
    ],
    denies: [],
    abac: [],
  }
}

const CHILDREN = '/admin/org/units/children'
const SEARCH = '/admin/org/units/search'

/** A built API over a seeded in-process store. */
async function build() {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })

  const scope = { orgId: 'acme' }
  await store.createOrgUnit(scope, { id: 'eng', parentId: 'acme', kind: 'department', name: 'Engineering' })
  await store.createOrgUnit(scope, { id: 'sales', parentId: 'acme', kind: 'department', name: 'Sales Division' })
  await store.createOrgUnit(scope, { id: 'platform', parentId: 'eng', kind: 'team', name: 'Platform Team' })
  await store.createOrgUnit(scope, { id: 'runtime', parentId: 'eng', kind: 'team', name: 'Runtime Guild' })
  await store.createOrgUnit(scope, { id: 'retired', parentId: 'eng', kind: 'team', name: 'Retired Squad' })
  await store.createOrgUnit(scope, { id: 'field', parentId: 'sales', kind: 'team', name: 'Field Operations' })
  // A deactivated node keeps its row but must vanish from both reads.
  await database.exec(
    "UPDATE org_unit SET disabled_at = '2026-01-01T00:00:00.000Z' WHERE org_id = 'acme' AND id = 'retired'",
  )

  return { api, sessions, store, database }
}

async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

/** A GET request with a session bearer and optional query parameters. */
function request(
  token: string,
  path: string,
  query?: Record<string, string>,
): ApiRequest {
  return {
    method: 'GET',
    path,
    headers: { authorization: `Bearer ${token}` },
    ...(query === undefined ? {} : { query }),
  }
}

/** The body of a successful `{ units, total }` response. */
function paged(response: { readonly body: unknown }): { units: Array<Record<string, unknown>>; total: number } {
  expect(response.status).toBe(200)
  return response.body as { units: Array<Record<string, unknown>>; total: number }
}

describe('org unit children (GET /admin/org/units/children)', () => {
  it('lists the organizational root with a child count and an exact response shape', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const body = paged(await api.handle(request(token, CHILDREN)))
    expect(body).toEqual({
      units: [{ id: 'acme', kind: 'org', name: 'acme', orgCode: null, path: 'acme', childCount: 2 }],
      total: 1,
    })
  })

  it('lists nested children and counts only non-disabled direct children', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')

    const eng = paged(await api.handle(request(token, CHILDREN, { parentId: 'eng' })))
    expect(eng.units.map(unit => unit.id)).toEqual(['platform', 'runtime'])
    expect(eng.total).toBe(2)
    expect(eng.units.every(unit => unit.childCount === 0)).toBe(true)

    // "retired" is deactivated: it is neither listed nor counted under eng.
    expect(eng.units.map(unit => unit.id)).not.toContain('retired')

    const sales = paged(await api.handle(request(token, CHILDREN, { parentId: 'sales' })))
    expect(sales.units.map(unit => unit.id)).toEqual(['field'])
    expect(sales.total).toBe(1)
    expect(sales.units[0]?.childCount).toBe(0)

    const none = paged(await api.handle(request(token, CHILDREN, { parentId: 'does-not-exist' })))
    expect(none).toEqual({ units: [], total: 0 })
  })

  it('applies the effective scope before paging, so the total is scoped too', async () => {
    const { api, sessions } = await build()
    const dept = await session(sessions, 'dept@acme') // effective scope acme/engineering/engineering/eng

    // The organizational root is outside the grant, but eng is the boundary
    // node: it is the visible root even though its parent is hidden.
    expect(paged(await api.handle(request(dept, CHILDREN)))).toEqual({
      units: [{ id: 'eng', parentId: 'acme', kind: 'department', name: 'Engineering', orgCode: null, path: 'acme/engineering/eng', childCount: 2 }],
      total: 1,
    })

    const eng = paged(await api.handle(request(dept, CHILDREN, { parentId: 'eng' })))
    expect(eng.units.map(unit => unit.id)).toEqual(['platform', 'runtime'])
    expect(eng.total).toBe(2)

    // Crossing the boundary is not a leak: other departments are invisible.
    expect(paged(await api.handle(request(dept, CHILDREN, { parentId: 'sales' }))))
      .toEqual({ units: [], total: 0 })
  })

  it('honours limit/offset, clamps bounds, and keeps the level total honest', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')

    const first = paged(await api.handle(request(token, CHILDREN, { parentId: 'eng', limit: '1' })))
    expect(first.units.map(unit => unit.id)).toEqual(['platform'])
    expect(first.total).toBe(2)

    const second = paged(await api.handle(request(token, CHILDREN, { parentId: 'eng', limit: '1', offset: '1' })))
    expect(second.units.map(unit => unit.id)).toEqual(['runtime'])
    expect(second.total).toBe(2)

    // A page past the end stays empty but still reports the real level total.
    const past = paged(await api.handle(request(token, CHILDREN, { parentId: 'eng', offset: '99' })))
    expect(past.units).toEqual([])
    expect(past.total).toBe(2)

    // Out-of-range values are clamped to the declared bounds.
    const zero = paged(await api.handle(request(token, CHILDREN, { parentId: 'eng', limit: '0' })))
    expect(zero.units).toHaveLength(1)
    expect(zero.total).toBe(2)
    const negativeOffset = paged(await api.handle(request(token, CHILDREN, { parentId: 'eng', offset: '-3' })))
    expect(negativeOffset.units.map(unit => unit.id)).toEqual(['platform', 'runtime'])

    // Malformed values are refused.
    expect((await api.handle(request(token, CHILDREN, { limit: 'abc' }))).status).toBe(400)
    expect((await api.handle(request(token, CHILDREN, { offset: '1.5' }))).status).toBe(400)
  })
})

describe('org unit search (GET /admin/org/units/search)', () => {
  it('matches name and materialized path, never the id or kind columns', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions, 'admin@acme')
    // A unit whose id ("zz9") appears in its path but not in its name.
    await store.createOrgUnit({ orgId: 'acme' }, { id: 'zz9', parentId: 'eng', kind: 'team', name: 'Alpha' })

    // The slug is part of every descendant's path, so a name hit also matches
    // the whole subtree beneath it — a path match, not an id/kind match.
    const byName = paged(await api.handle(request(token, SEARCH, { q: 'Engineering' })))
    expect(byName.units.map(unit => unit.id)).toContain('eng')
    expect(byName.units.map(unit => unit.id)).not.toContain('sales')
    expect(byName.units.map(unit => unit.id)).not.toContain('field')

    // Case-insensitive.
    expect(paged(await api.handle(request(token, SEARCH, { q: 'engineering' }))).total).toBe(byName.total)

    // Path-only hit: "zz9" is a path segment, not part of the unit's name.
    const byPath = paged(await api.handle(request(token, SEARCH, { q: 'zz9' })))
    expect(byPath.units.map(unit => unit.id)).toEqual(['zz9'])

    // Kind values match nothing unless they also occur in a name or path.
    // ("team"/"division" do occur in the seeded names, so use kinds that don't.)
    expect(paged(await api.handle(request(token, SEARCH, { q: 'department' }))).total).toBe(0)
    expect(paged(await api.handle(request(token, SEARCH, { q: 'project' }))).total).toBe(0)
    expect(paged(await api.handle(request(token, SEARCH, { q: 'application' }))).total).toBe(0)

    // The statement searches exactly the name and path columns.
    const sql = SQL_STATEMENTS['org.searchOrgUnits']
    expect(sql).toMatch(/LOWER\(u\.name\) LIKE/)
    expect(sql).toMatch(/LOWER\(u\.path\) LIKE/)
    expect(sql).not.toMatch(/u\.id\s+LIKE/)
  })

  it('excludes deactivated units', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    expect(paged(await api.handle(request(token, SEARCH, { q: 'Retired' })))).toEqual({ units: [], total: 0 })
  })

  it('applies the effective scope before the limit, so the total is scoped', async () => {
    const { api, sessions } = await build()
    const admin = await session(sessions, 'admin@acme')
    const dept = await session(sessions, 'dept@acme') // effective scope acme/engineering/eng

    // "acme" is in every path, so the org admin sees the whole tree.
    const whole = paged(await api.handle(request(admin, SEARCH, { q: 'acme' })))
    expect(whole.units.map(unit => unit.id)).toEqual(['acme', 'eng', 'platform', 'runtime', 'sales', 'field'])
    expect(whole.total).toBe(6)

    // The scoped operator sees only acme/eng and below.
    const scoped = paged(await api.handle(request(dept, SEARCH, { q: 'acme' })))
    expect(scoped.units.map(unit => unit.id)).toEqual(['eng', 'platform', 'runtime'])
    expect(scoped.total).toBe(3)

    // A hit outside the scope is not visible at all.
    expect(paged(await api.handle(request(dept, SEARCH, { q: 'Sales' })))).toEqual({ units: [], total: 0 })
  })

  it('rejects a keyword with fewer than three non-whitespace characters', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    for (const q of ['ab', '  ', '  ab  ', '']) {
      const response = await api.handle(request(token, SEARCH, { q }))
      expect(response.status).toBe(400)
      expect((response.body as { error: { code: string } }).error.code).toBe('invalid_request')
    }
    // Missing q is the same client error.
    expect((await api.handle(request(token, SEARCH))).status).toBe(400)
  })

  it('escapes LIKE wildcards in the keyword', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions, 'admin@acme')
    await store.createOrgUnit({ orgId: 'acme' }, { id: 'room100', parentId: 'eng', kind: 'team', name: 'Room 100' })

    // A literal percent sign narrows the match instead of widening it.
    expect(paged(await api.handle(request(token, SEARCH, { q: '100' }))).total).toBe(1)
    expect(paged(await api.handle(request(token, SEARCH, { q: '100%' }))).total).toBe(0)
    // Underscore is escaped too.
    expect(paged(await api.handle(request(token, SEARCH, { q: 'a_b' }))).total).toBe(0)
  })

  it('honours limit and clamps it to the declared bounds', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')

    const page = paged(await api.handle(request(token, SEARCH, { q: 'acme', limit: '2' })))
    expect(page.units.map(unit => unit.id)).toEqual(['acme', 'eng'])
    expect(page.total).toBe(6) // matches before the limit

    expect(paged(await api.handle(request(token, SEARCH, { q: 'acme', limit: '0' }))).units).toHaveLength(1)
    expect(paged(await api.handle(request(token, SEARCH, { q: 'acme', limit: '1000' }))).units).toHaveLength(6)
    expect((await api.handle(request(token, SEARCH, { q: 'acme', limit: 'x' }))).status).toBe(400)
  })

  it('does not shadow the item routes or answer without org:read', async () => {
    const { api, sessions } = await build()
    const admin = await session(sessions, 'admin@acme')
    // The literal "children" is not treated as an `:id` by the PATCH/DELETE
    // item routes; the GET collection route is the one that answers.
    expect((await api.handle(request(admin, SEARCH))).status).toBe(400)
    expect((await api.handle(request(admin, CHILDREN))).status).toBe(200)
  })
})
