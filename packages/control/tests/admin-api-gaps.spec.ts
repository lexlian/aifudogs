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
 * The admin API gaps: session, settings, the read-only catalog, and org update
 * and delete (D23, D41).
 */

const signer = createHmacSigner('admin-api-gaps')

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

function viewerDocument(): PolicyDocument {
  return {
    roles: [{ name: 'billing_viewer', actions: ['session:read', 'budget:read', 'price:read', 'usage:read'], resources: ['*'] }],
    grants: [{ principalId: 'billing@acme', role: 'billing_viewer', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

async function build(policyDocument: PolicyDocument = document()): Promise<{ api: ControlPlaneApi; sessions: MemorySessionStore }> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, policyDocument, signer), { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    capabilities: subject => (subject.principalId === 'admin@acme' ? ['*'] : []),
    settings: () => ({ host: '127.0.0.1', port: 9080, models: 1 }),
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions, store }
}

async function session(sessions: MemorySessionStore, principalId = 'admin@acme', roles: readonly string[] = []): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles })).token
}

function request(token: string, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/session',
    headers: { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

describe('the admin API gaps', () => {
  it('answers the session oracle with the subject and capabilities', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(request(await session(sessions)))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      subject: { principalId: 'admin@acme', scope: { orgId: 'acme' } },
      capabilities: ['*'],
    })
  })

  it('lets a billing viewer read its own session but not the deployment settings', async () => {
    const { api, sessions } = await build(viewerDocument())
    const token = await session(sessions, 'billing@acme', ['billing_viewer'])
    const read = await api.handle(request(token))
    expect(read.status).toBe(200)
    const settings = await api.handle(request(token, { path: '/admin/settings' }))
    expect(settings.status).toBe(403)
  })

  it('serves the redacted settings', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(request(await session(sessions), { path: '/admin/settings' }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ host: '127.0.0.1', models: 1 })
  })

  it('stores and serves the data-plane catalog snapshot', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const written = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/runtime-report',
      body: { models: [{ id: 'mock-chat', provider: 'mock' }], rateCard: null },
    }))
    expect(written.status).toBe(200)
    const read = await api.handle(request(token, { path: '/admin/catalog' }))
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ models: [{ id: 'mock-chat' }] })
  })

  it('round-trips the runtime plugin plan in the same snapshot (D60)', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const plugins = [
      { name: 'cache.lookup', priority: 0, phases: [{ phase: 'cacheLookup', policy: 'fail-open' }], streamInspector: false },
      { name: 'route.registry', priority: 10, phases: [{ phase: 'route', policy: 'fail-closed' }], streamInspector: true },
    ]
    await api.handle(request(token, {
      method: 'POST',
      path: '/admin/runtime-report',
      body: { generatedAt: '2026-11-12T00:00:00.000Z', models: [], rateCard: null, plugins },
    }))
    const read = await api.handle(request(token, { path: '/admin/catalog' }))
    expect(read.body).toMatchObject({ plugins })
  })

  it('keeps the plugin inventory and guardrail pack readable after a price publish', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions)
    const plugins = [
      { name: 'cache.lookup', priority: 0, phases: [{ phase: 'cacheLookup', policy: 'fail-open' }], streamInspector: false },
      { name: 'route.registry', priority: 10, phases: [{ phase: 'route', policy: 'fail-closed' }], streamInspector: true },
    ]
    const guardrailRules = [{ id: 'secret.openai-key', category: 'secret', description: 'OpenAI key', source: 'builtin' }]
    const bundleStatus = { appliedVersion: 4, generation: 'sha256:GEN', pendingSections: [], degradations: [] }
    const written = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/runtime-report',
      body: { generatedAt: '2026-11-28T00:00:00.000Z', models: [], rateCard: null, plugins, guardrailRules, bundleStatus },
    }))
    expect(written.status).toBe(200)
    // A real active price row makes store.loadCatalog() price-only, which is
    // the condition that used to blank both console screens.
    await store.savePriceCatalogDraft(
      { orgId: 'acme' },
      { source: 'seed', items: [{ sku: 'alpha', billingCurrency: 'USD', lists: { USD: { rates: { input: 1 } } } }] },
      1,
      'admin@acme',
    )
    expect(await store.publishPriceCatalog({ orgId: 'acme' }, 'admin@acme')).toBeDefined()
    const read = await api.handle(request(token, { path: '/admin/catalog' }))
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ plugins, guardrailRules })
    const status = await api.handle(request(token, { path: '/status' }))
    expect(status.status).toBe(200)
    expect(status.body).toEqual({ controlPlane: { gatewayConfigBundle: bundleStatus } })
  })

  it('renames and deletes an org unit', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    expect((await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'eng', name: 'Engineering' },
    }))).status).toBe(200)

    const renamed = await api.handle(request(token, {
      method: 'PATCH',
      path: '/admin/org/departments/eng',
      body: { name: 'Platform Engineering' },
    }))
    expect(renamed.status).toBe(200)
    expect(renamed.body).toMatchObject({ id: 'eng', name: 'Platform Engineering' })

    const deleted = await api.handle(request(token, {
      method: 'DELETE',
      path: '/admin/org/departments/eng',
    }))
    expect(deleted.status).toBe(200)
    expect(deleted.body).toEqual({ deleted: true })
  })

  it('renames and deletes a team under its department', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    await api.handle(request(token, {
      method: 'POST', path: '/admin/org/departments', body: { id: 'eng', name: 'Engineering' },
    }))
    await api.handle(request(token, {
      method: 'POST', path: '/admin/org/teams', body: { id: 'platform', departmentId: 'eng', name: 'Platform' },
    }))
    const renamed = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/org/teams/platform', body: { name: 'Core Platform' },
    }))
    expect(renamed.status).toBe(200)
    const deleted = await api.handle(request(token, { method: 'DELETE', path: '/admin/org/teams/platform' }))
    expect(deleted.status).toBe(200)
    expect((await api.handle(request(token, { path: '/admin/org' }))).body).toMatchObject({
      departments: [{ id: 'eng', name: 'Engineering' }],
    })
  })
})
