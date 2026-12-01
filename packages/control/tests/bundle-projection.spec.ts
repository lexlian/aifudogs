// SPDX-License-Identifier: Apache-2.0
/**
 * The four legacy read endpoints as projections of the active bundle's
 * sections.
 *
 * A projection answers with the **byte-identical body** the endpoint already
 * returned, so the console, CDP sweep and SDK surface do not churn. When no
 * bundle is active (or the composition supplies no projection) the old stores
 * remain authoritative.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Subject } from '@aifudogs/gateway-policy'
import { ControlPlaneApi } from '../src/api.ts'
import type { AdminAudit, ControlPlaneStore, GatewayBundleProjection } from '../src/index.ts'
import type { GatewayBundleApiPort } from '../src/api.ts'

const ADMIN: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: [],
}

const LEGACY_POLICY = { roles: [], grants: [], denies: [], generation: 3, signature: 'hmac' }
const LEGACY_CATALOG = { version: 'cat-1', skus: [{ sku: 'a', price: 1 }] }
const LEGACY_BUDGET = {
  generation: 19,
  compiledAt: '2026-11-23T10:00:00Z',
  timezones: {},
  limits: [],
  exceptions: [],
}

function legacyPort(): GatewayBundleApiPort {
  return {
    current: vi.fn(async () => undefined),
    versions: vi.fn(async () => []),
    version: vi.fn(async () => undefined),
    createDraft: vi.fn(async () => ({ version: 1, state: 'draft' })),
    validate: vi.fn(async () => ({ ok: true })),
    approve: vi.fn(async () => ({})),
    activate: vi.fn(async () => ({})),
    rollback: vi.fn(async () => ({})),
    instances: vi.fn(async () => []),
    ack: vi.fn(async () => ({})),
    approvals: vi.fn(async () => []),
  }
}

function build(projection?: () => GatewayBundleProjection | undefined, withPort = true) {
  const store = {
    loadCatalog: vi.fn(async () => LEGACY_CATALOG),
    loadReportedCatalog: vi.fn(async () => LEGACY_CATALOG),
    budgetSnapshot: vi.fn(async () => LEGACY_BUDGET),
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
    policyBundle: () => LEGACY_POLICY as never,
    // An unsigned generation: no inner registry signature exists any more.
    registry: {
      current: () => ({ format: 3, alg: 'Ed25519', generation: 5, providers: [], models: [], signature: '' }),
      publish: () => ({ format: 3, alg: 'Ed25519', generation: 6, providers: [], models: [], signature: '' }),
    },
    ...(withPort ? { gatewayBundle: legacyPort() } : {}),
    ...(projection === undefined ? {} : { bundleProjection: projection }),
  })
  return { api, store }
}

const get = (api: ControlPlaneApi, path: string) => api.handle({ method: 'GET', path, headers: {} })

describe('bundle section projections (§10.6)', () => {
  it('serves byte-identical bodies from the active sections when present', async () => {
    const projected: GatewayBundleProjection = {
      policyBundle: () => ({ ...LEGACY_POLICY, generation: 42, signature: 'ed25519' } as never),
      budgetSnapshot: () => ({ snapshot: LEGACY_BUDGET, contentDigest: 'sha256:x' }),
      catalog: () => ({ version: 'cat-2', skus: [{ sku: 'b', price: 2 }] }),
      registryBundle: () => ({ format: 3, generation: 9, providers: [], models: [], signature: '' }),
    }
    const { api, store } = build(() => projected)
    expect((await get(api, '/admin/policy/bundle')).body).toEqual(projected.policyBundle!())
    expect((await get(api, '/admin/budgets/snapshot')).body).toEqual(projected.budgetSnapshot!())
    // The catalog projection owns prices/registry; the runtime report owns
    // plugins, telemetry and guardrail tallies, so the handler merges them.
    expect((await get(api, '/admin/catalog')).body).toEqual({
      ...LEGACY_CATALOG,
      ...projected.catalog!(),
    })
    expect((await get(api, '/admin/registry/bundle')).body).toEqual(projected.registryBundle!())
    expect(store.loadCatalog).toHaveBeenCalled()
    expect(store.budgetSnapshot).not.toHaveBeenCalled()
  })

  it('falls back to the old stores when a section has no projection', async () => {
    const { api, store } = build(() => ({
      policyBundle: () => undefined,
      catalog: () => undefined,
    }))
    expect((await get(api, '/admin/policy/bundle')).body).toEqual(LEGACY_POLICY)
    expect((await get(api, '/admin/catalog')).body).toEqual(LEGACY_CATALOG)
    const unsigned = (await get(api, '/admin/budgets/snapshot')).body as {
      snapshot: unknown
      contentDigest: string
    }
    expect(unsigned).toMatchObject({ snapshot: LEGACY_BUDGET })
    expect(unsigned).not.toHaveProperty('signature')
    expect(unsigned.contentDigest).toMatch(/^[a-f0-9]{64}$/)
    expect((await get(api, '/admin/registry/bundle')).body).toMatchObject({ generation: 5 })
    expect(store.loadCatalog).toHaveBeenCalled()
    expect(store.budgetSnapshot).toHaveBeenCalled()
  })

  it('keeps the legacy path when no projection seam is wired at all', async () => {
    const { api } = build(undefined, false)
    expect((await get(api, '/admin/policy/bundle')).body).toEqual(LEGACY_POLICY)
    expect((await get(api, '/admin/catalog')).body).toEqual(LEGACY_CATALOG)
  })
})
