// SPDX-License-Identifier: Apache-2.0
/**
 * The operator-entered org code (CONTROL/DATA org change 1).
 *
 * `org_unit.org_code` is optional, at most 16 characters, and edited through
 * `PATCH /admin/org/units/:id`. Every org-tree read route projects it as
 * `orgCode`. These tests boot the store and API in-process.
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

const signer = createHmacSigner('org-code')

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** A built API over a seeded in-process store with two nested units. */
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
  await store.createOrgUnit({ orgId: 'acme' }, { id: 'eng', parentId: 'acme', kind: 'department', name: 'Engineering' })
  await store.createOrgUnit({ orgId: 'acme' }, { id: 'platform', parentId: 'eng', kind: 'team', name: 'Platform' })
  const token = (await sessions.create({ principalId: 'admin@acme', principalType: 'user', orgId: 'acme', roles: [] })).token
  return { api, store, database, token }
}

function request(token: string, overrides: Partial<ApiRequest>): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/org',
    headers: { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

/** A unit-shaped row from any of the three read routes. */
interface UnitRow {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly orgCode: string | null
}

async function patch(token: string, id: string, body: unknown) {
  return request(token, { method: 'PATCH', path: `/admin/org/units/${id}`, body })
}

/** Read the code of a unit through the three org-tree read routes. */
async function codesFromReadRoutes(api: ControlPlaneApi, token: string, id: string): Promise<UnitRow[]> {
  const all = await api.handle(request(token, { path: '/admin/org/units' }))
  const children = await api.handle(request(token, { path: '/admin/org/units/children', query: { parentId: 'acme' } }))
  const search = await api.handle(request(token, { path: '/admin/org/units/search', query: { q: 'Engineering' } }))
  expect(all.status).toBe(200)
  expect(children.status).toBe(200)
  expect(search.status).toBe(200)
  const find = (rows: UnitRow[]): UnitRow => {
    const row = rows.find(entry => entry.id === id)
    expect(row, `unit ${id} must appear in the read route`).toBeDefined()
    return row as UnitRow
  }
  return [
    find((all.body as UnitRow[])),
    find((children.body as { units: UnitRow[] }).units),
    find((search.body as { units: UnitRow[] }).units),
  ]
}

describe('org unit code (PATCH /admin/org/units/:id)', () => {
  it('saves a code and reads it back through all three read routes', async () => {
    const { api, token } = await build()
    const saved = await api.handle(await patch(token, 'eng', { orgCode: 'EN-42' }))
    expect(saved.status).toBe(200)
    expect(saved.body).toEqual({ id: 'eng', orgCode: 'EN-42' })

    for (const row of await codesFromReadRoutes(api, token, 'eng')) {
      expect(row.orgCode).toBe('EN-42')
      expect(row.name).toBe('Engineering')
    }
  })

  it('accepts a 16-character code and refuses a 17th', async () => {
    const { api, token } = await build()
    const max = '1234567890123456'
    const ok = await api.handle(await patch(token, 'eng', { orgCode: max }))
    expect(ok.status).toBe(200)
    expect((await codesFromReadRoutes(api, token, 'eng'))[0]?.orgCode).toBe(max)

    const tooLong = await api.handle(await patch(token, 'eng', { orgCode: `${max}7` }))
    expect(tooLong.status).toBe(400)
    expect((tooLong.body as { error: { message: string } }).error.message).toContain('at most 16')
    // The refused write left the previous code intact.
    expect((await codesFromReadRoutes(api, token, 'eng'))[0]?.orgCode).toBe(max)
  })

  it('clears a code with an empty string and with null', async () => {
    const { api, token } = await build()
    await api.handle(await patch(token, 'eng', { orgCode: 'EN-42' }))

    const byEmpty = await api.handle(await patch(token, 'eng', { orgCode: '' }))
    expect(byEmpty.status).toBe(200)
    expect(byEmpty.body).toEqual({ id: 'eng', orgCode: null })
    for (const row of await codesFromReadRoutes(api, token, 'eng')) expect(row.orgCode).toBeNull()

    await api.handle(await patch(token, 'eng', { orgCode: 'EN-43' }))
    const byNull = await api.handle(await patch(token, 'eng', { orgCode: null }))
    expect(byNull.status).toBe(200)
    expect(byNull.body).toEqual({ id: 'eng', orgCode: null })
    for (const row of await codesFromReadRoutes(api, token, 'eng')) expect(row.orgCode).toBeNull()
  })

  it('keeps name-only callers working and preserves an existing code', async () => {
    const { api, store, token } = await build()
    const before = await api.handle(await patch(token, 'eng', { name: 'Core Engineering' }))
    expect(before.status).toBe(200)
    expect(before.body).toEqual({ id: 'eng', name: 'Core Engineering', orgCode: null })

    await api.handle(await patch(token, 'eng', { orgCode: 'EN-42' }))
    const renamed = await api.handle(await patch(token, 'eng', { name: 'Platform Engineering' }))
    expect(renamed.status).toBe(200)
    expect(renamed.body).toEqual({ id: 'eng', name: 'Platform Engineering', orgCode: 'EN-42' })
    expect(await store.orgCodeOf({ orgId: 'acme' }, 'eng')).toBe('EN-42')
  })

  it('renames and sets a code in one call without disturbing the paired path', async () => {
    const { api, store, token } = await build()
    const before = await store.listOrgUnits({ orgId: 'acme' })
    const engPath = before.find(unit => unit.id === 'eng')?.path
    const platformPath = before.find(unit => unit.id === 'platform')?.path
    expect(engPath).toBe('acme/engineering/eng')
    expect(platformPath).toBe('acme/engineering/eng/platform/platform')

    const both = await api.handle(await patch(token, 'eng', { name: 'Core Engineering', orgCode: 'CORE' }))
    expect(both.status).toBe(200)
    expect(both.body).toEqual({ id: 'eng', name: 'Core Engineering', orgCode: 'CORE' })

    const after = await store.listOrgUnits({ orgId: 'acme' })
    const newEngPath = after.find(unit => unit.id === 'eng')?.path
    const newPlatformPath = after.find(unit => unit.id === 'platform')?.path
    // The id is the path's immutable leaf; the slug follows the renamed display
    // name and the descendant's path moves with it. The code is not in a path.
    expect(newEngPath).toBe('acme/core-engineering/eng')
    expect(newPlatformPath).toBe('acme/core-engineering/eng/platform/platform')
    expect(newPlatformPath?.startsWith(`${newEngPath}/`)).toBe(true)
    expect((await codesFromReadRoutes(api, token, 'eng'))[0]?.orgCode).toBe('CORE')
  })

  it('refuses an empty body, a wrong type, and a code-only write to a missing unit', async () => {
    const { api, token } = await build()
    const empty = await api.handle(await patch(token, 'eng', {}))
    expect(empty.status).toBe(400)
    expect((empty.body as { error: { message: string } }).error.message).toContain('name or an org code')

    const wrongType = await api.handle(await patch(token, 'eng', { orgCode: 42 }))
    expect(wrongType.status).toBe(400)
    expect((wrongType.body as { error: { message: string } }).error.message).toContain('string or null')

    const missing = await api.handle(await patch(token, 'ghost', { orgCode: 'X' }))
    expect(missing.status).toBe(400)
  })

  it('the store reports an unknown unit instead of silently writing nothing', async () => {
    const { store } = await build()
    expect(await store.setOrgCode({ orgId: 'acme' }, 'ghost', 'X')).toBeUndefined()
    expect(await store.orgCodeOf({ orgId: 'acme' }, 'ghost')).toBeNull()
  })
})
