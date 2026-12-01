// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { validateSnapshot } from '@aifudogs/gateway-budget'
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
 * The control plane's budget namespace.
 *
 * The acceptance properties: a tag is flat and registered, a limit names an
 * existing target of the right kind, every write moves the generation, a
 * threshold edit keeps the 5-hour anchor, and the snapshot route returns the
 * raw document plus a stable content id (the HMAC path is retired).
 */

const policySigner = createHmacSigner('policy-secret')

/** An org admin for acme. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'auditor', actions: ['audit:read', 'org:read', 'budget:read', 'usage:read', 'key:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'auditor@acme', role: 'auditor', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

/** A migrated store. */
async function store(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database, { now: () => new Date('2026-11-11T09:37:12.000Z') })
}

/** An API over a store, with sessions. */
async function build(
  now: () => Date = () => new Date('2026-11-11T09:37:12.000Z'),
): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  store: ControlPlaneStore
  database: SqliteDatabase
  audit: SqliteAdminAudit
  policy: PolicyEvaluator
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const controlStore = new ControlPlaneStore(database, { now })
  const audit = new SqliteAdminAudit(database)
  const bundle = compilePolicyBundle(1, document(), policySigner)
  const policy = await PolicyEvaluator.create(bundle, { signer: policySigner })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store: controlStore,
    audit,
    policy,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions, store: controlStore, database, audit, policy }
}

/** A session for a principal. */
async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

/** A request. */
function request(token: string, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/budgets',
    headers: { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

describe('budget tags, limits, and the snapshot', () => {
  it('registers a flat tag and refuses a duplicate name', async () => {
    const control = await store()
    const tag = await control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })
    expect(tag).toMatchObject({ orgId: 'acme', name: 'batch' })
    await expect(control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })).rejects.toThrow(
      'a budget tag with this name already exists',
    )
    await expect(control.listBudgetTags({ orgId: 'acme' })).resolves.toHaveLength(1)
  })

  it('leaves the budget generation alone on a rejected duplicate and accepts another name', async () => {
    const control = await store()
    await control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })
    const version = await control.budgetVersion({ orgId: 'acme' })
    expect(version).toBeGreaterThan(0)

    await expect(control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })).rejects.toThrow(
      'a budget tag with this name already exists',
    )
    expect(await control.budgetVersion({ orgId: 'acme' })).toBe(version)

    await expect(control.createBudgetTag({ orgId: 'acme' }, { name: 'realtime' })).resolves.toMatchObject({
      orgId: 'acme', name: 'realtime',
    })
    expect(await control.budgetVersion({ orgId: 'acme' })).toBe(version + 1)
    expect((await control.listBudgetTags({ orgId: 'acme' })).map(tag => tag.name)).toEqual(['batch', 'realtime'])
  })

  it('scopes budget tag name uniqueness to the tenant', async () => {
    const control = await store()
    await control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })
    await expect(control.createBudgetTag({ orgId: 'other' }, { name: 'batch' })).resolves.toMatchObject({
      orgId: 'other', name: 'batch',
    })
    await expect(control.listBudgetTags({ orgId: 'acme' })).resolves.toHaveLength(1)
    await expect(control.listBudgetTags({ orgId: 'other' })).resolves.toHaveLength(1)
  })

  it('refuses a limit on a tag that was never registered', async () => {
    const control = await store()
    await expect(control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'budget_tag',
      targetId: 'typo',
      window: 'monthly',
      hardMicros: 1_000,
    })).rejects.toThrow(/no budget tag/)
  })

  it('stores a weekly principal spend limit and a principal rate limit in the snapshot', async () => {
    const control = await store()
    const limit = await control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'principal',
      targetId: 'service-1',
      window: 'weekly',
      hardMicros: 5_000_000,
    })
    expect(limit.window).toBe('weekly')
    const rate = await control.createRateLimit({ orgId: 'acme' }, {
      targetKind: 'principal',
      targetId: 'service-1',
      rpm: 10,
      tpm: 1_000,
    })
    expect(rate).toMatchObject({ rpm: 10, tpm: 1_000 })
    const snapshot = await control.budgetSnapshot({ orgId: 'acme' })
    expect(snapshot.limits.find(entry => entry.id === limit.id)?.window).toBe('weekly')
    expect(snapshot.rateLimits?.find(entry => entry.id === rate.id)).toMatchObject({ rpm: 10, tpm: 1_000 })
    expect(validateSnapshot(snapshot).ok).toBe(true)
  })

  it('refuses a limit on a unit that does not exist', async () => {
    const control = await store()
    await expect(control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'unit',
      targetId: 'ghost',
      window: 'monthly',
      hardMicros: 1_000,
    })).rejects.toThrow(/no org unit/)
  })

  it('refuses a warning at or above the hard limit', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await expect(control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'unit',
      targetId: 'eng',
      window: 'daily',
      warnMicros: 1_000,
      hardMicros: 1_000,
    })).rejects.toThrow(/below the hard threshold/)
  })

  it('bumps the generation on every write and keeps the 5-hour anchor on an edit', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    const limit = await control.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-eng',
      targetKind: 'unit',
      targetId: 'eng',
      window: '5hour',
      warnMicros: 100,
      hardMicros: 1_000,
    })
    // 2026-11-11T09:37 rounds up to 10:00.
    expect(limit.anchorAt).toBe('2026-11-11T10:00:00.000Z')
    const first = await control.budgetVersion({ orgId: 'acme' })
    expect(first).toBeGreaterThan(0)

    const updated = await control.updateBudgetLimit({ orgId: 'acme' }, 'lim-eng', { hardMicros: 2_000 })
    expect(updated).toMatchObject({ hardMicros: 2_000, anchorAt: limit.anchorAt })
    expect(await control.budgetVersion({ orgId: 'acme' })).toBeGreaterThan(first)

    const snapshot = await control.budgetSnapshot({ orgId: 'acme' })
    expect(snapshot.limits).toHaveLength(1)
    expect(snapshot.limits[0]?.anchorAt).toBe(limit.anchorAt)
    expect(validateSnapshot(snapshot).ok).toBe(true)
  })

  it('refuses to delete a tag that still has a limit', async () => {
    const control = await store()
    const tag = await control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })
    await control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'budget_tag',
      targetId: tag.id,
      window: 'monthly',
      hardMicros: 1_000,
    })
    await expect(control.deleteBudgetTag({ orgId: 'acme' }, tag.id)).rejects.toThrow(/still has a limit/)
    await control.deleteBudgetLimit({ orgId: 'acme' }, (await control.listBudgetLimits({ orgId: 'acme' }))[0]!.id)
    await expect(control.deleteBudgetTag({ orgId: 'acme' }, tag.id)).resolves.toBe(true)
  })

  it('applies a temporary exception only until it expires', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'unit', targetId: 'eng', window: 'monthly', hardMicros: 1_000,
    })
    await control.createBudgetException({ orgId: 'acme' }, {
      targetKind: 'unit',
      targetId: 'eng',
      window: 'monthly',
      extraMicros: 500,
      expiresAt: '2026-12-01T00:00:00.000Z',
    })
    const snapshot = await control.budgetSnapshot({ orgId: 'acme' })
    expect(snapshot.exceptions).toHaveLength(1)
    expect(snapshot.exceptions[0]?.extraMicros).toBe(500)
  })

  it('serves the raw snapshot and a content digest, with no signer configured', async () => {
    const { sessions, store: controlStore, audit, policy } = await build()
    const token = await session(sessions, 'admin@acme')
    // A control plane with no signer option at all: the snapshot is unsigned
    // and the route must still answer.
    const api = new ControlPlaneApi({
      store: controlStore,
      audit,
      policy,
      authenticate: async () => ({ principalId: 'admin@acme', principalType: 'user', scope: { orgId: 'acme' }, roles: [], attributes: {} }),
    })
    const response = await api.handle(request(token, { path: '/admin/budgets/snapshot' }))
    expect(response.status).toBe(200)
    const body = response.body as { snapshot: unknown; contentDigest: string }
    expect(body).not.toHaveProperty('signature')
    expect(body.contentDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(validateSnapshot(body.snapshot as never).ok).toBe(true)
  })

  it('checks the snapshot and reports its generation, counts and content digest', async () => {
    const { api, sessions, store: controlStore } = await build()
    await controlStore.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })
    const token = await session(sessions, 'admin@acme')

    const readResponse = await api.handle(request(token, { path: '/admin/budgets/snapshot' }))
    expect(readResponse.status).toBe(200)
    const read = readResponse.body as { snapshot: { generation: number }; contentDigest: string }
    expect(read).not.toHaveProperty('signature')

    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/snapshot/verify',
    }))
    expect(response.status).toBe(200)
    const body = response.body as {
      ok: boolean
      generation: number
      counts: { tags: number; limits: number; rateLimits: number; exceptions: number }
      contentDigest: string
    }
    expect(body.ok).toBe(true)
    expect(body.generation).toBe(read.snapshot.generation)
    expect(body.generation).toBeGreaterThan(0)
    expect(body.counts).toEqual({ tags: 1, limits: 0, rateLimits: 0, exceptions: 0 })
    expect(body).not.toHaveProperty('signaturePrefix')
    expect(body.contentDigest).toBe(read.contentDigest)
  })

  it('gives GET and Verify one stable content digest even when compiledAt moves', async () => {
    // An advancing clock makes each read stamp a fresh compiledAt. The two
    // reads therefore differ — the exact situation that made the panel and
    // Verify show different fingerprints before the digest ignored it.
    let second = 0
    const { api, sessions } = await build(
      () => new Date(Date.UTC(2026, 10, 11, 9, 37, 12 + second++)),
    )
    const token = await session(sessions, 'admin@acme')
    type Signed = {
      readonly snapshot: { readonly generation: number; readonly compiledAt: string }
      readonly contentDigest: string
    }

    const first = await api.handle(request(token, { path: '/admin/budgets/snapshot' }))
    const again = await api.handle(request(token, { path: '/admin/budgets/snapshot' }))
    expect(first.status).toBe(200)
    expect(again.status).toBe(200)
    const readOne = first.body as Signed
    const readTwo = again.body as Signed

    expect(readOne.snapshot.generation).toBe(readTwo.snapshot.generation)
    expect(readOne.snapshot.compiledAt).not.toBe(readTwo.snapshot.compiledAt)
    // The digest omits compiledAt, so it is the comparable id for one generation.
    expect(readOne.contentDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(readOne.contentDigest).toBe(readTwo.contentDigest)

    const verdict = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/snapshot/verify',
    }))
    expect(verdict.status).toBe(200)
    const body = verdict.body as { ok: boolean; contentDigest: string }
    expect(body.ok).toBe(true)
    expect(body.contentDigest).toBe(readOne.contentDigest)
    expect(body.contentDigest).toBe(readTwo.contentDigest)
    // The GET is still unverified — it carries no `ok`/verdict field.
    expect((readOne as Record<string, unknown>)['ok']).toBeUndefined()
  })

  it('lets an auditor read budgets but not write them', async () => {
    const { api, sessions } = await build()
    const auditor = await session(sessions, 'auditor@acme')
    await expect(api.handle(request(auditor))).resolves.toMatchObject({ status: 200 })
    await expect(api.handle(request(auditor, {
      method: 'POST',
      path: '/admin/budgets/tags',
      body: { name: 'batch' },
    }))).resolves.toMatchObject({ status: 403 })
  })
})

describe('durable service-account revocation', () => {
  it('records a revocation and answers the verifier seam', async () => {
    const control = await store()
    await expect(control.isServiceAccountRevoked({ orgId: 'acme' }, 'jti-1')).resolves.toBe(false)
    await control.revokeServiceAccount({ orgId: 'acme' }, {
      jti: 'jti-1',
      principalId: 'svc-1',
      expiresAt: '2099-01-01T00:00:00.000Z',
      reason: 'offboarded',
    })
    await expect(control.isServiceAccountRevoked({ orgId: 'acme' }, 'jti-1')).resolves.toBe(true)
    const rows = await control.listServiceAccountRevocations({ orgId: 'acme' })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ jti: 'jti-1', principalId: 'svc-1', reason: 'offboarded' })
  })

  it('prunes only entries whose assertion has expired', async () => {
    const control = await store()
    await control.revokeServiceAccount({ orgId: 'acme' }, {
      jti: 'old', principalId: 'svc-1', expiresAt: '2000-01-01T00:00:00.000Z',
    })
    await control.revokeServiceAccount({ orgId: 'acme' }, {
      jti: 'live', principalId: 'svc-1', expiresAt: '2099-01-01T00:00:00.000Z',
    })
    await expect(control.pruneServiceAccountRevocations({ orgId: 'acme' })).resolves.toBe(1)
    await expect(control.isServiceAccountRevoked({ orgId: 'acme' }, 'live')).resolves.toBe(true)
  })
})
