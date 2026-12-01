// SPDX-License-Identifier: Apache-2.0
/**
 * Publication state on the authoring list routes, and the budget draft stage.
 *
 * The state is derived in `cli` and handed to the API as a port; these
 * cases prove the API attaches it to keys, budgets, registry rows and the
 * catalog, and that a budget write stages a bundle draft.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Subject } from '@aifudogs/gateway-policy'
import type { AdminAudit, ArtifactStateProvider, ControlPlaneStore } from '../src/index.ts'
import { ControlPlaneApi } from '../src/api.ts'

const ADMIN: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: [],
}

const key = { id: 'k1', name: 'one', disabled: false, principalId: 'svc', orgId: 'acme', environment: 'live', principalType: 'service_account', createdAt: 'x', updatedAt: 'x' }
const limit = { id: 'l1', orgId: 'acme', targetKind: 'unit', targetId: 'u1', window: 'daily', hardMicros: 10, anchorAt: 'x', createdAt: 'x' }

function states(): ArtifactStateProvider {
  const active = <T>(id: string): ReadonlyMap<string, 'active' | 'drafted'> => new Map([[id, 'active']])
  return {
    keys: async () => active('k1'),
    budget: async () => ({ tags: new Map(), limits: active('l1'), rateLimits: new Map(), exceptions: new Map() }),
    registry: async () => ({ providers: new Map(), models: new Map(), virtualModels: new Map() }),
    priceCatalog: async () => new Map(),
  }
}

interface Harness {
  readonly api: ControlPlaneApi
  readonly onPolicyChanged: ReturnType<typeof vi.fn>
}

function build(overrides: {
  readonly store?: Partial<ControlPlaneStore>
  readonly artifactStates?: ArtifactStateProvider
  readonly keys?: { list: () => Promise<readonly unknown[]> }
  readonly catalog?: () => unknown
} = {}): Harness {
  const audit = {
    append: vi.fn(async () => {}),
    query: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  } as unknown as AdminAudit
  const onPolicyChanged = vi.fn(async () => {})
  const store = {
    budgetVersion: async () => 4,
    listBudgetTags: async () => [],
    listBudgetLimits: async () => [limit],
    listRateLimits: async () => [],
    listBudgetExceptions: async () => [],
    listOrgUnits: async () => [],
    createBudgetLimit: async () => limit,
    loadCatalog: async () => undefined,
    loadReportedCatalog: async () => undefined,
    ...overrides.store,
  } as unknown as ControlPlaneStore
  const api = new ControlPlaneApi({
    store,
    audit,
    policy: {
      authorize: () => ({ allowed: true, reason: 'role_grant' }),
      effectiveScope: (_principal, orgId) => ({ orgId }),
    },
    authenticate: async headers => headers.authorization === 'Bearer admin-token' ? ADMIN : undefined,
    ...(overrides.artifactStates === undefined ? {} : { artifactStates: overrides.artifactStates }),
    ...(overrides.keys === undefined ? {} : { keys: overrides.keys as never }),
    ...(overrides.catalog === undefined ? {} : { bundleProjection: () => ({ catalog: overrides.catalog }) }),
    onPolicyChanged,
  })
  return { api, onPolicyChanged }
}

function request(method: 'GET' | 'POST', path: string, body?: unknown) {
  return { method, path, headers: { authorization: 'Bearer admin-token' }, ...(body === undefined ? {} : { body }) }
}

describe('artifact publication state on the list routes', () => {
  it('marks a listed key active and a changed budget row drafted', async () => {
    const { api } = build({
      artifactStates: states(),
      keys: { list: async () => [key] },
      store: { listBudgetLimits: async () => [limit, { ...limit, id: 'l2' }] },
    })
    const keys = await api.handle(request('GET', '/admin/keys'))
    expect((keys.body as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'k1', state: 'active' })

    const budgets = await api.handle(request('GET', '/admin/budgets'))
    const limits = (budgets.body as { limits: Array<Record<string, unknown>> }).limits
    expect(limits[0]).toMatchObject({ id: 'l1', state: 'active' })
    // No state in the map means the row is not in the active envelope.
    expect(limits[1]).toMatchObject({ id: 'l2', state: 'drafted' })
  })

  it('leaves rows untouched when no bundle channel is configured', async () => {
    const { api } = build({
      keys: { list: async () => [key] },
    })
    const keys = await api.handle(request('GET', '/admin/keys'))
    expect((keys.body as Array<Record<string, unknown>>)[0]).toEqual(key)
  })

  it('adds the publication state to the catalog registry rows and SKUs', async () => {
    const catalog = () => ({
      generatedAt: '2026-11-24T00:00:00.000Z',
      models: [{ id: 'gpt-4o', capabilities: ['chat'] }],
      providers: [{ id: 'openai' }],
      rateCard: { version: 'c1', validFrom: '2026-01-01T00:00:00Z', skus: { s1: { inputPer1M: 1 } } },
      catalog: { source: 'bundle' },
    })
    const provider: ArtifactStateProvider = {
      ...states(),
      registry: async () => ({
        providers: new Map([['openai', 'active']]),
        models: new Map([['gpt-4o', 'drafted']]),
        virtualModels: new Map(),
      }),
      priceCatalog: async () => new Map([['s1', 'drafted']]),
    }
    const { api } = build({ artifactStates: provider, catalog })
    const response = await api.handle(request('GET', '/admin/catalog'))
    const body = response.body as {
      models: Array<Record<string, unknown>>
      providers: Array<Record<string, unknown>>
      rateCard: { skus: Record<string, Record<string, unknown>> }
    }
    expect(body.models[0]).toMatchObject({ id: 'gpt-4o', state: 'drafted' })
    expect(body.providers[0]).toMatchObject({ id: 'openai', state: 'active' })
    expect(body.rateCard.skus['s1']).toMatchObject({ inputPer1M: 1, state: 'drafted' })
  })
})

describe('budget mutations stage a bundle draft', () => {
  it('calls the same draft producer the policy writes use', async () => {
    const { api, onPolicyChanged } = build()
    const result = await api.handle(request('POST', '/admin/budgets/limits', {
      targetKind: 'unit', targetId: 'u1', window: 'daily', hardMicros: 100,
    }))
    expect(result.status).toBe(200)
    expect(onPolicyChanged).toHaveBeenCalledTimes(1)
  })
})
