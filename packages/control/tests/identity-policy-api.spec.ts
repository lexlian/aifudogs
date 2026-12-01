// SPDX-License-Identifier: Apache-2.0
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

/**
 * The control-plane identity surfaces (D-role-mapping, D-abac-authoring,
 * D-scim-surface): mappings and ABAC rules are authored through the admin
 * API, and SCIM authenticates with its own provisioning token rather than an
 * admin session.
 */

const signer = createHmacSigner('identity-policy-secret')

/** An org admin for acme; `*` covers the policy and SCIM actions. */
function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** A built API and the session store the tests mint tokens from. */
async function build(scimToken?: string): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  store: ControlPlaneStore
  token: string
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  let bundle = compilePolicyBundle(1, document(), signer)
  const policy = await PolicyEvaluator.create(bundle, { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(scimToken === undefined ? {} : { scim: { token: scimToken, orgId: 'acme' } }),
    sessions,
    policyBundle: () => bundle,
    onPolicyChanged: () => {
      bundle = compilePolicyBundle(bundle.version + 1, document(), signer)
    },
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  const minted = await sessions.create({
    principalId: 'admin@acme',
    principalType: 'user',
    orgId: 'acme',
    roles: [],
  })
  return { api, sessions, store, token: minted.token }
}

/** One admin request. */
function admin(token: string, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/org',
    headers: { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

/** One SCIM request. */
function scim(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/scim/Users',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

describe('console user provisioning', () => {
  it('creates a user, grants the role and mints a one-time sign-in token', async () => {
    const { api, sessions, token } = await build()
    const result = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users',
      body: { userName: 'u.new.user', displayName: 'New User', capability: 'operator' },
    }))
    expect(result.status).toBe(200)
    const created = result.body as {
      user: { userName: string }
      delegation: { principalId: string; capability: string }
      token: string
      expiresAt: number
    }
    expect(created.user.userName).toBe('u.new.user')
    expect(created.delegation).toMatchObject({ principalId: 'u.new.user', capability: 'operator' })
    expect(created.token).toMatch(/^sess_/)
    expect(created.expiresAt).toBeGreaterThan(Date.now())
    expect(await sessions.resolve(created.token)).toMatchObject({ principalId: 'u.new.user', roles: ['operator'] })
    expect(await sessions.consume(created.token)).toBeDefined()
    expect(await sessions.consume(created.token)).toBeUndefined()

    const grants = await api.handle(admin(token, { path: '/admin/delegations' }))
    expect(grants.body).toEqual([expect.objectContaining({ principalId: 'u.new.user', capability: 'operator' })])
  })

  it('revokes the principal, leaves the delegation and ends live sessions', async () => {
    const { api, sessions, store, token } = await build()
    const created = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users',
      body: { userName: 'u.offboard', capability: 'viewer' },
    }))
    expect(created.status).toBe(200)
    const user = (created.body as { user: { id: string } }).user
    const grant = (created.body as { delegation: { id: string; capability: string } }).delegation
    const live = await sessions.create({ principalId: 'u.offboard', principalType: 'user', orgId: 'acme', roles: ['viewer'] }, 600)

    const revoked = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users/u.offboard/revoke',
      body: { reason: 'left the company' },
    }))
    expect(revoked.status).toBe(200)
    expect(revoked.body).toMatchObject({ principalId: 'u.offboard', status: 'revoked', reason: 'left the company' })
    await expect(store.principalStatus({ orgId: 'acme' }, 'u.offboard')).resolves.toMatchObject({
      principalId: 'u.offboard',
      status: 'revoked',
    })

    // The role assignment is untouched: revocation is a lifecycle fact.
    const grants = await api.handle(admin(token, { path: '/admin/delegations' }))
    expect(grants.body).toEqual([
      expect.objectContaining({ id: grant.id, capability: grant.capability, principalStatus: 'revoked' }),
    ])
    const account = await api.handle(admin(token, { path: `/admin/scim/Users/${user.id}` }))
    expect(account.status).toBe(200)
    expect(account.body).toMatchObject({ userName: 'u.offboard', active: false })
    await expect(sessions.resolve(live.token)).resolves.toBeUndefined()
  })

  it('deletes one delegation without revoking the user, and invalidates that principal\'s sessions', async () => {
    const { api, sessions, store, token } = await build()
    const created = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users',
      body: { userName: 'u.rolechange', capability: 'viewer' },
    }))
    expect(created.status).toBe(200)
    const provisioned = created.body as {
      user: { id: string }
      delegation: { id: string }
      token: string
    }
    const claims = await sessions.consume(provisioned.token)
    expect(claims).toBeDefined()
    const live = await sessions.create(claims!, 600)

    const deleted = await api.handle(admin(token, {
      method: 'DELETE', path: `/admin/delegations/${provisioned.delegation.id}`,
    }))
    expect(deleted.status).toBe(200)
    expect(deleted.body).toEqual({
      deleted: true,
      delegationId: provisioned.delegation.id,
      bundle: { generation: expect.stringMatching(/^gen_3_/), version: 3 },
    })
    await expect(sessions.resolve(live.token)).resolves.toBeUndefined()
    await expect(store.principalStatus({ orgId: 'acme' }, 'u.rolechange')).resolves.toMatchObject({
      principalId: 'u.rolechange', status: 'active',
    })
    const account = await api.handle(admin(token, { path: `/admin/scim/Users/${provisioned.user.id}` }))
    expect(account.status).toBe(200)
    expect(account.body).toMatchObject({ userName: 'u.rolechange', active: true })
    expect((await api.handle(admin(token, { path: '/admin/delegations' }))).body).toEqual([])

    const patch = await api.handle(admin(token, {
      method: 'PATCH', path: `/admin/delegations/${provisioned.delegation.id}`,
      body: {},
    }))
    expect(patch.status).toBe(404)
  })

  it('migrates a legacy revoked delegation without deleting the row', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    await database.run(
      'INSERT INTO delegations (id, org_id, principal_id, scope_unit_id, capability) VALUES (?, ?, ?, ?, ?)',
      ['dlg_legacy', 'acme', 'u.legacy', 'acme', 'revoked'],
    )
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    await expect(store.principalStatus({ orgId: 'acme' }, 'u.legacy')).resolves.toMatchObject({ status: 'revoked' })
    expect(await store.listDelegations({ orgId: 'acme' })).toEqual([
      expect.objectContaining({ id: 'dlg_legacy', principalId: 'u.legacy', capability: 'viewer' }),
    ])
  })

  it('refuses an unknown role and a duplicate user', async () => {
    const { api, token } = await build()
    const invalid = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users',
      body: { userName: 'u.new.user', capability: 'owner' },
    }))
    expect(invalid.status).toBe(400)

    const first = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users',
      body: { userName: 'u.new.user', capability: 'viewer' },
    }))
    expect(first.status).toBe(200)
    const duplicate = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/users',
      body: { userName: 'u.new.user', capability: 'admin' },
    }))
    expect(duplicate.status).toBe(400)
    expect(String((duplicate.body as { error: { message: string } }).error.message)).toContain('already exists')
  })
})

describe('role mappings (D-role-mapping)', () => {
  it('creates, lists and deletes a mapping over the organization by default', async () => {
    const { api, token } = await build()
    const created = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/role-mappings',
      body: { externalRole: 'ai-platform-admin', gatewayRole: 'admin' },
    }))
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({
      externalRole: 'ai-platform-admin',
      gatewayRole: 'admin',
      scope: 'acme',
    })

    const listed = await api.handle(admin(token, { path: '/admin/role-mappings' }))
    expect(listed.status).toBe(200)
    expect(listed.body).toEqual([expect.objectContaining({ externalRole: 'ai-platform-admin' })])

    const id = (created.body as { id: string }).id
    const removed = await api.handle(admin(token, {
      method: 'DELETE',
      path: `/admin/role-mappings/${id}`,
    }))
    expect(removed.status).toBe(200)
    expect((await api.handle(admin(token, { path: '/admin/role-mappings' }))).body).toEqual([])
  })

  it('refuses an unknown gateway role and a scope outside the tenant', async () => {
    const { api, token } = await build()
    const unknown = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/role-mappings',
      body: { externalRole: 'x', gatewayRole: 'not_a_role' },
    }))
    expect(unknown.status).toBe(400)

    const foreign = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/role-mappings',
      body: { externalRole: 'x', gatewayRole: 'admin', scope: 'globex' },
    }))
    expect(foreign.status).toBe(400)
  })

  it('refuses a duplicate mapping', async () => {
    const { api, token } = await build()
    const body = { externalRole: 'auditor', gatewayRole: 'admin' }
    expect((await api.handle(admin(token, { method: 'POST', path: '/admin/role-mappings', body }))).status).toBe(200)
    expect((await api.handle(admin(token, { method: 'POST', path: '/admin/role-mappings', body }))).status).toBe(400)
  })
})

describe('ABAC authoring (D-abac-authoring)', () => {
  it('stores a rule that names a real producer', async () => {
    const { api, token } = await build()
    const created = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: {
        id: 'restricted-egress',
        effect: 'forbid',
        actions: ['chat:complete'],
        when: { dataClass: { in: ['restricted'] } },
      },
    }))
    expect(created.status).toBe(200)
    const listed = await api.handle(admin(token, { path: '/admin/policy/abac' }))
    expect(listed.body).toEqual([expect.objectContaining({ id: 'restricted-egress' })])
  })

  it('refuses a rule whose attribute has no producer', async () => {
    const { api, token } = await build()
    const created = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: {
        id: 'dead-rule',
        effect: 'forbid',
        when: { madeUpAttribute: { in: ['x'] } },
      },
    }))
    expect(created.status).toBe(400)
    expect(JSON.stringify(created.body)).toContain('no phase produces')
    expect((await api.handle(admin(token, { path: '/admin/policy/abac' }))).body).toEqual([])
  })

  it('refuses an unknown data class and an unknown action', async () => {
    const { api, token } = await build()
    const badClass = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: { id: 'class', effect: 'forbid', when: { dataClass: { in: ['top-secret'] } } },
    }))
    expect(badClass.status).toBe(400)

    const badAction = await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: { id: 'action', effect: 'forbid', actions: ['not:an:action'], when: {} },
    }))
    expect(badAction.status).toBe(400)
  })

  it('deletes an authored rule', async () => {
    const { api, token } = await build()
    await api.handle(admin(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: { id: 'temps', effect: 'forbid', when: { model: { prefix: 'batch-' } } },
    }))
    const removed = await api.handle(admin(token, { method: 'DELETE', path: '/admin/policy/abac/temps' }))
    expect(removed.status).toBe(200)
    expect((await api.handle(admin(token, { path: '/admin/policy/abac' }))).body).toEqual([])
  })
})

describe('the SCIM surface (D-scim-surface)', () => {
  it('answers 401 without the provisioning token and 404 when unconfigured', async () => {
    const { api } = await build('scim-secret')
    expect((await api.handleScim(scim(undefined))).status).toBe(401)
    expect((await api.handleScim(scim('wrong'))).status).toBe(401)

    const unconfigured = await build()
    expect((await unconfigured.api.handleScim(scim('scim-secret'))).status).toBe(404)
  })

  it('answers the discovery documents', async () => {
    const { api } = await build('scim-secret')
    const config = await api.handleScim(scim('scim-secret', { path: '/scim/ServiceProviderConfig' }))
    expect(config.status).toBe(200)
    expect(config.body).toMatchObject({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
    })
    const types = await api.handleScim(scim('scim-secret', { path: '/scim/ResourceTypes' }))
    expect(types.status).toBe(200)
  })

  it('creates, filters, paginates, replaces and deletes a user', async () => {
    const { api } = await build('scim-secret')
    for (const userName of ['ada@acme.test', 'grace@acme.test', 'linus@acme.test']) {
      const created = await api.handleScim(scim('scim-secret', {
        method: 'POST',
        path: '/scim/Users',
        body: { userName, active: true, org: 'acme' },
      }))
      expect(created.status).toBe(201)
    }

    const filtered = await api.handleScim(scim('scim-secret', {
      query: { filter: 'userName eq "ada@acme.test"' },
    }))
    expect(filtered.status).toBe(200)
    expect(filtered.body).toMatchObject({ totalResults: 1, itemsPerPage: 1 })
    const [ada] = (filtered.body as { Resources: Array<{ id: string; userName: string }> }).Resources
    expect(ada?.userName).toBe('ada@acme.test')

    const page = await api.handleScim(scim('scim-secret', {
      query: { startIndex: '2', count: '1' },
    }))
    expect(page.body).toMatchObject({ totalResults: 3, itemsPerPage: 1, startIndex: 2 })

    const inactive = await api.handleScim(scim('scim-secret', {
      query: { filter: 'active eq false' },
    }))
    expect(inactive.body).toMatchObject({ totalResults: 0 })

    const replaced = await api.handleScim(scim('scim-secret', {
      method: 'PUT',
      path: `/scim/Users/${ada!.id}`,
      body: { userName: 'ada@acme.test', displayName: 'Ada Lovelace', active: false },
    }))
    expect(replaced.status).toBe(200)
    expect(replaced.body).toMatchObject({ displayName: 'Ada Lovelace', active: false })

    const removed = await api.handleScim(scim('scim-secret', {
      method: 'DELETE',
      path: `/scim/Users/${ada!.id}`,
    }))
    expect(removed.status).toBe(204)
    expect((await api.handleScim(scim('scim-secret'))).body).toMatchObject({ totalResults: 2 })
  })

  it('revokes a disabled or deleted user’s live sessions', async () => {
    const { api, sessions } = await build('scim-secret')
    const create = async (userName: string, externalId: string): Promise<string> => {
      const created = await api.handleScim(scim('scim-secret', {
        method: 'POST',
        path: '/scim/Users',
        body: { userName, externalId, active: true, org: 'acme' },
      }))
      return (created.body as { id: string }).id
    }
    // The IdP proves the login name or, for some connectors, the external id;
    // both are join keys, so both sessions must die.
    const adaId = await create('ada@acme.test', 'ext-ada')
    const byName = await sessions.create({ principalId: 'ada@acme.test', principalType: 'user', orgId: 'acme', roles: [] })
    const byExternal = await sessions.create({ principalId: 'ext-ada', principalType: 'user', orgId: 'acme', roles: [] })
    expect(await sessions.resolve(byName.token)).toBeDefined()
    expect(await sessions.resolve(byExternal.token)).toBeDefined()

    const disabled = await api.handleScim(scim('scim-secret', {
      method: 'PUT',
      path: `/scim/Users/${adaId}`,
      body: { userName: 'ada@acme.test', externalId: 'ext-ada', active: false },
    }))
    expect(disabled.status).toBe(200)
    expect(await sessions.resolve(byName.token)).toBeUndefined()
    expect(await sessions.resolve(byExternal.token)).toBeUndefined()

    // A delete is offboarding too.
    const graceId = await create('grace@acme.test', 'ext-grace')
    const grace = await sessions.create({ principalId: 'grace@acme.test', principalType: 'user', orgId: 'acme', roles: [] })
    expect(await sessions.resolve(grace.token)).toBeDefined()
    const removed = await api.handleScim(scim('scim-secret', {
      method: 'DELETE',
      path: `/scim/Users/${graceId}`,
    }))
    expect(removed.status).toBe(204)
    expect(await sessions.resolve(grace.token)).toBeUndefined()
  })

  it('keeps the PATCH safety suite: a reserved attribute is refused', async () => {
    const { api } = await build('scim-secret')
    const created = await api.handleScim(scim('scim-secret', {
      method: 'POST',
      path: '/scim/Users',
      body: { userName: 'mallory@acme.test', active: true, org: 'acme' },
    }))
    const id = (created.body as { id: string }).id
    const patched = await api.handleScim(scim('scim-secret', {
      method: 'PATCH',
      path: `/scim/Users/${id}`,
      body: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: '__proto__.polluted', value: 'yes' }],
      },
    }))
    expect(patched.status).toBe(400)
  })

  it('provisions a group and lists it back', async () => {
    const { api } = await build('scim-secret')
    const created = await api.handleScim(scim('scim-secret', {
      method: 'POST',
      path: '/scim/Groups',
      body: { displayName: 'platform', members: [] },
    }))
    expect(created.status).toBe(201)
    const listed = await api.handleScim(scim('scim-secret', { path: '/scim/Groups' }))
    expect(listed.body).toMatchObject({ totalResults: 1 })
  })
})
