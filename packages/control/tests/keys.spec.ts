// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import type { KeyHasher, VirtualKeyRecord } from '@aifudogs/gateway-identity'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlKeyService,
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest } from '@aifudogs/gateway-control'

/**
 * Control-plane key management (D40).
 *
 * The admin API issues/rotates/revokes Argon2id records; the plaintext appears
 * once, and the public list never carries a hash or salt.
 */

const signer = createHmacSigner('key-test')

/** A cheap deterministic hasher for tests. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      // `key:issue` is not enough to mint an `All` grant.
      { name: 'operator', actions: ['key:read', 'key:issue', 'session:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'operator@acme', role: 'operator', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

async function build(): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  keys: ControlKeyService
  store: ControlPlaneStore
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  // The key service validates that every named budget tag exists.
  await store.createBudgetTag({ orgId: 'acme' }, { id: 'batch', name: 'Batch' })
  const keys = new ControlKeyService(store, { hasher })
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    keys,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions, keys, store }
}

async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

function request(token: string, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/keys',
    headers: { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

describe('the control-plane key service (D40)', () => {
  it('issues, lists without secrets, updates, rotates, and revokes', async () => {
    const { keys, store } = await build()
    const scope = { orgId: 'acme' }
    // The key's path must name a node the tree actually wrote, so create one.
    const europe = await store.createOrgUnit(scope, {
      parentId: 'acme', kind: 'department', name: 'Europe',
    })
    const issued = await keys.issue(scope, {
      name: 'ci',
      principalId: 'svc-ci',
      roles: ['developer'],
      budgetTagId: 'batch',
      models: ['volc-ark/deepseek-v4-flash'],
      virtualModels: ['grp_chat'],
      operations: ['chat:complete', 'models:list'],
      path: europe.path,
      dataRegion: 'eu-west-1',
    })
    expect(issued.plaintext).toMatch(/^sk-gw-live-/)
    expect(issued.record).toMatchObject({
      name: 'ci',
      principalId: 'svc-ci',
      budgetTagId: 'batch',
      budgetTags: ['batch'],
      models: ['volc-ark/deepseek-v4-flash'],
      virtualModels: ['grp_chat'],
      operations: ['chat:complete', 'models:list'],
      path: europe.path,
      orgUnitId: europe.id,
      dataRegion: 'eu-west-1',
    })
    expect('secrets' in issued.record).toBe(false)

    const listed = await keys.list(scope)
    expect(listed).toHaveLength(1)
    expect('secrets' in listed[0]!).toBe(false)

    const updated = await keys.update(scope, issued.record.id, {
      name: 'ci-renamed',
      budgetTagId: null,
      dataRegion: null,
    })
    expect(updated).toMatchObject({ name: 'ci-renamed', path: europe.path })
    expect(updated?.budgetTagId).toBeUndefined()
    expect(updated?.dataRegion).toBeUndefined()

    const rotated = await keys.rotate(scope, issued.record.id, 60_000)
    expect(rotated.plaintext).not.toBe(issued.plaintext)
    expect(rotated.record.secrets).toBeUndefined()

    const revoked = await keys.revoke(scope, issued.record.id)
    expect(revoked.disabled).toBe(true)

    // A revoked key is not part of the served document: `keys revoke` heals a
    // release that was otherwise refused for a malformed record.
    expect(await keys.snapshot(scope)).toEqual([])
  })

  it('refuses a unit path that names no existing node, writing no key', async () => {
    const { keys } = await build()
    const scope = { orgId: 'acme' }
    for (const path of ['ffa4cc43-6f38-4a45-a0f4-6b8b8d0b2a11', 'no/such/unit']) {
      await expect(keys.issue(scope, {
        name: 'ci', principalId: 'svc-ci', roles: ['developer'], path,
      })).rejects.toMatchObject({
        code: 'invalid_request',
        status: 400,
        details: { code: 'invalid_unit_path', path, expected: 'acme/<segment>/<id>' },
      })
    }
    expect(await keys.list(scope)).toEqual([])
  })

  it('issues a key at the organization root path', async () => {
    const { keys } = await build()
    const issued = await keys.issue({ orgId: 'acme' }, {
      name: 'root',
      principalId: 'svc-root',
      roles: ['developer'],
      models: ['volc-ark/deepseek-v4-flash'],
      operations: ['chat:complete'],
      path: 'acme',
    })
    expect(issued.record).toMatchObject({ path: 'acme', orgUnitId: 'acme' })
  })

  it('omits a revoked key with a legacy malformed path from the served snapshot', async () => {
    const { keys, store } = await build()
    const scope = { orgId: 'acme' }
    const good = await keys.issue(scope, {
      name: 'good',
      principalId: 'svc-good',
      roles: ['developer'],
      models: ['volc-ark/deepseek-v4-flash'],
      operations: ['chat:complete'],
      path: 'acme',
    })
    // A record written before the write-time check: malformed path, then
    // revoked. `keys revoke` must heal the release, so it is not serialised.
    const legacyBad = {
      ...good.record,
      id: 'legacy-bad',
      path: 'ffa4cc43-0000-4000-8000-000000000000',
      disabled: true,
    } as VirtualKeyRecord
    await store.saveKeyRecord(scope, legacyBad)

    expect((await keys.snapshot(scope)).map(record => record.id)).toEqual([good.record.id])
  })

  it('refuses an issue with no name', async () => {
    const { keys } = await build()
    await expect(keys.issue({ orgId: 'acme' }, { name: '' })).rejects.toThrow(/needs a name/)
  })
})

describe('the key admin routes (D40)', () => {
  it('issues over the API, lists, rotates, and revokes', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const issued = await api.handle(request(token, {
      method: 'POST',
      body: {
        name: 'console-key',
        principalId: 'svc-console',
        roles: ['developer'],
        models: ['volc-ark/deepseek-v4-flash'],
        operations: ['chat:complete'],
      },
    }))
    expect(issued.status).toBe(200)
    const body = issued.body as { plaintext: string; record: { id: string } }
    expect(body.plaintext).toMatch(/^sk-gw-live-/)

    const listed = await api.handle(request(token))
    expect(listed.status).toBe(200)
    expect((listed.body as Array<{ id: string }>)).toHaveLength(1)

    const patched = await api.handle(request(token, {
      method: 'PATCH',
      path: `/admin/keys/${body.record.id}`,
      body: { name: 'renamed' },
    }))
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ name: 'renamed' })

    const rotated = await api.handle(request(token, {
      method: 'POST',
      path: `/admin/keys/${body.record.id}/rotate`,
      body: { overlapMs: 1000 },
    }))
    expect(rotated.status).toBe(200)
    expect((rotated.body as { plaintext: string }).plaintext).toMatch(/^sk-gw-live-/)

    const revoked = await api.handle(request(token, {
      method: 'POST',
      path: `/admin/keys/${body.record.id}/revoke`,
    }))
    expect(revoked.status).toBe(200)
    expect(revoked.body).toMatchObject({ disabled: true })
  })

  it('refuses an All grant from a caller without admin, and allows a named operation', async () => {
    const { api, sessions } = await build()
    const operator = await session(sessions, 'operator@acme')
    const all = await api.handle(request(operator, {
      method: 'POST',
      body: { name: 'escalated', operations: ['All'], virtualModels: ['grp_chat'] },
    }))
    expect(all.status).toBe(403)
    expect(all.body).toMatchObject({ error: { code: 'forbidden', details: { code: 'all_operations_requires_admin' } } })

    // The same caller may still issue a named grant.
    const named = await api.handle(request(operator, {
      method: 'POST',
      body: { name: 'named', operations: ['chat:complete'], virtualModels: ['grp_chat'] },
    }))
    expect(named.status).toBe(200)

    // An admin may issue `All`.
    const admin = await session(sessions, 'admin@acme')
    const granted = await api.handle(request(admin, {
      method: 'POST',
      body: { name: 'admin-all', operations: ['All'], virtualModels: ['grp_chat'] },
    }))
    expect(granted.status).toBe(200)
  })

  it('authorizes a stream action through the route resource discipline', async () => {
    const { api } = await build()
    const admin = {
      principalId: 'admin@acme',
      principalType: 'user' as const,
      scope: { orgId: 'acme' },
      roles: [],
      attributes: {},
    }
    expect((await api.authorizeCall(admin, 'policy:read', 'policy', 'acme')).allowed).toBe(true)
    // The same resource-resolution rule the route table applies.
    expect((await api.authorizeCall(admin, 'policy:read', 'policy', '__proto__')).allowed).toBe(false)
    // A principal with no grant is denied on both surfaces.
    const stranger = { ...admin, principalId: 'stranger@acme' }
    expect((await api.authorizeCall(stranger, 'policy:read', 'policy', 'acme')).allowed).toBe(false)
  })

  it('refuses an illegal entitlement as a mapped 400', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const refused = await api.handle(request(token, {
      method: 'POST',
      body: { name: 'bad', models: ['gpt-4o'], operations: ['chat:complete'] },
    }))
    expect(refused.status).toBe(400)
    expect((refused.body as { error: { code: string } }).error.code).toBe('invalid_request')
  })

  it('refuses a caller without a key grant', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'stranger')
    expect((await api.handle(request(token))).status).toBe(403)
  })
})
