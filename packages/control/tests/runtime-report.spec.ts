// SPDX-License-Identifier: Apache-2.0
/**
 * Design decision 17: the data-plane runtime report has one authoritative
 * route. `POST /admin/runtime-report` is it; the old `POST /admin/catalog` stays
 * registered only so a stale publisher gets an explicit `410 gone` naming the
 * replacement, and `GET /admin/catalog` stays a read-only projection.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Subject } from '@aifudogs/gateway-policy'
import { ControlPlaneApi } from '../src/api.ts'
import type { AdminAudit, ControlPlaneStore } from '../src/index.ts'

const ADMIN: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: [],
}

const REPORT = { generatedAt: '2026-11-24T00:00:00.000Z', models: [{ id: 'mock-chat' }] }

function build() {
  const saveCatalog = vi.fn(async () => {})
  const store = {
    saveCatalog,
    loadCatalog: vi.fn(async () => REPORT),
    loadReportedCatalog: vi.fn(async () => REPORT),
  } as unknown as ControlPlaneStore
  const audit = {
    append: vi.fn(async () => {}),
    query: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  } as unknown as AdminAudit
  const api = new ControlPlaneApi({
    store,
    audit,
    policy: {
      authorize: () => ({ allowed: true, reason: 'role_grant' }),
      effectiveScope: (_principal, orgId) => ({ orgId }),
    },
    authenticate: async () => ADMIN,
    policyBundle: () => ({ roles: [], grants: [], denies: [], generation: 1, signature: 'hmac' } as never),
  })
  return { api, store, saveCatalog }
}

const post = (api: ControlPlaneApi, path: string, body: unknown = {}) =>
  api.handle({ method: 'POST', path, headers: {}, body })

describe('the data-plane runtime report route (design decision 17)', () => {
  it('accepts the report on its authoritative route and persists it', async () => {
    const { api, saveCatalog } = build()
    const response = await post(api, '/admin/runtime-report', REPORT)
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ accepted: true })
    expect(saveCatalog).toHaveBeenCalledTimes(1)
    expect(saveCatalog).toHaveBeenCalledWith({ orgId: 'acme' }, REPORT)
  })

  it('refuses writes on the retired catalog path with a named 410 that points to the replacement', async () => {
    const { api, saveCatalog } = build()
    const response = await post(api, '/admin/catalog', REPORT)
    expect(response.status).toBe(410)
    expect(response.body).toMatchObject({
      error: {
        code: 'gone',
        message: expect.stringContaining('/admin/runtime-report'),
        details: { replacement: '/admin/api/admin/runtime-report' },
      },
    })
    expect(saveCatalog).not.toHaveBeenCalled()
  })

  it('keeps GET /admin/catalog as a read-only projection', async () => {
    const { api, saveCatalog } = build()
    const response = await api.handle({ method: 'GET', path: '/admin/catalog', headers: {} })
    expect(response.status).toBe(200)
    expect(response.body).toEqual(REPORT)
    expect(saveCatalog).not.toHaveBeenCalled()
  })

  it('keeps runtime facts after a price publish replaces loadCatalog with a price-only snapshot', async () => {
    const { api, store } = build()
    const plugins = [{ name: 'cache.lookup', priority: 0, phases: [{ phase: 'cacheLookup', policy: 'fail-open' }] }]
    const guardrailRules = [{ id: 'pii.email', category: 'pii', description: 'Email address', source: 'builtin' }]
    vi.mocked(store.loadReportedCatalog).mockResolvedValueOnce({
      ...REPORT,
      plugins,
      guardrailRules,
      catalog: { source: 'runtime', stale: true, ageSeconds: 42 },
    })
    vi.mocked(store.loadCatalog).mockResolvedValueOnce({
      source: 'seed',
      generation: 5,
      rateCard: { version: '5', skus: {} },
      catalog: { source: 'seed' },
    })
    const response = await api.handle({ method: 'GET', path: '/admin/catalog', headers: {} })
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      models: REPORT.models,
      plugins,
      guardrailRules,
      rateCard: { version: '5' },
      // Freshness comes from the runtime report; the price row's own
      // provenance stays at the top-level `source`.
      catalog: { source: 'runtime', stale: true, ageSeconds: 42 },
    })
  })

  it('reads the shipped bundle status from the runtime report after a price publish', async () => {
    const bundleStatus = { appliedVersion: 4, generation: 'sha256:GEN', pendingSections: [], degradations: [] }
    const { api, store } = build()
    vi.mocked(store.loadReportedCatalog).mockResolvedValueOnce({ ...REPORT, bundleStatus })
    vi.mocked(store.loadCatalog).mockResolvedValueOnce({ source: 'seed', generation: 5 })
    const response = await api.handle({ method: 'GET', path: '/status', headers: {} })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ controlPlane: { gatewayConfigBundle: bundleStatus } })
  })

  it('projects the shipped bundle status on the console-facing /status route', async () => {
    const bundleStatus = {
      appliedVersion: 4,
      generation: 'sha256:GEN',
      pendingSections: [] as string[],
      degradations: [] as string[],
      lastVerifiedAt: '2026-11-24T00:00:00.000Z',
    }
    const { api, store } = build()
    vi.mocked(store.loadCatalog).mockResolvedValueOnce({ ...REPORT, bundleStatus })
    const response = await api.handle({ method: 'GET', path: '/status', headers: {} })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ controlPlane: { gatewayConfigBundle: bundleStatus } })
  })

  it('names an unreported bundle status instead of inventing one', async () => {
    const { api } = build()
    const response = await api.handle({ method: 'GET', path: '/status', headers: {} })
    expect(response.status).toBe(501)
    expect(response.body).toMatchObject({
      error: { code: 'not_configured', message: expect.stringContaining('bundle status') },
    })
  })

  it('registers both routes in the table with the same policy action and kind', async () => {
    const { api } = build()
    const report = api.routeTable.find(route => route.template === '/admin/runtime-report')
    const legacy = api.routeTable.find(route => route.template === '/admin/catalog' && route.method === 'POST')
    expect(report).toMatchObject({ method: 'POST', action: 'policy:write', kind: 'policy' })
    expect(legacy).toMatchObject({ method: 'POST', action: 'policy:write', kind: 'policy' })
  })
})
