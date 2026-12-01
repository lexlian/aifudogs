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
import type { LedgerRecord } from '@aifudogs/gateway-accounting'

/**
 * The budgets consumption roll-up.
 *
 * The window keys are the data plane's own: a daily limit counts today in the
 * organization's timezone, a 5-hour limit counts the anchor's bucket, and a
 * node limit is ancestor-cumulative over the row's path snapshot.
 */

const signer = createHmacSigner('budget-consumption')
const NOW = new Date('2026-11-12T10:30:00.000Z')

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** One shipped row. */
function row(overrides: Partial<LedgerRecord> & { requestId: string; completedAt: string }): LedgerRecord {
  return {
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: overrides.completedAt,
    durationMs: 1,
    costMicros: 1_000_000,
    ...overrides,
  } as LedgerRecord
}

/** A control plane with the clock pinned to NOW. */
async function build(): Promise<{
  api: ControlPlaneApi
  store: ControlPlaneStore
  token: () => Promise<string>
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database, { now: () => NOW })
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore(() => NOW.getTime())
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    now: () => NOW,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return {
    api,
    store,
    token: async () => (await sessions.create({
      principalId: 'admin@acme',
      principalType: 'user',
      orgId: 'acme',
      roles: ['admin'],
    })).token,
  }
}

function request(token: string, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return { method: 'GET', path: '/admin/budgets/consumption', headers: { authorization: `Bearer ${token}` }, ...overrides }
}

const scope = { orgId: 'acme' }

describe('the budget consumption roll-up', () => {
  it('sums each limit with the data plane\'s window and attribution', async () => {
    const { store } = await build()
    await store.createDepartment(scope, { id: 'eng', name: 'Engineering' })
    await store.createTeam(scope, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await store.createBudgetTag(scope, { id: 'bt-prod', name: 'Production' })
    await store.createBudgetLimit(scope, { id: 'l-unit', targetKind: 'unit', targetId: 'eng', window: 'daily', hardMicros: 10_000_000 })
    await store.createBudgetLimit(scope, { id: 'l-tag', targetKind: 'budget_tag', targetId: 'bt-prod', window: 'daily', hardMicros: 5_000_000 })

    await store.upsertUsage(scope, [
      // Inside today's daily window, under eng, tagged.
      row({
        requestId: 'req-in',
        completedAt: '2026-11-12T09:00:00.000Z',
        costMicros: 2_000_000,
        attribution: { orgId: 'acme', path: 'acme/engineering/eng/platform/platform', budgetTagId: 'bt-prod' },
      }),
      // Inside today, but under another department: counts for the tag only.
      row({
        requestId: 'req-other-dept',
        completedAt: '2026-11-12T09:30:00.000Z',
        costMicros: 3_000_000,
        attribution: { orgId: 'acme', path: 'acme/sales/sales', budgetTagId: 'bt-prod' },
      }),
      // Yesterday: outside a daily window.
      row({
        requestId: 'req-yesterday',
        completedAt: '2026-11-11T09:00:00.000Z',
        costMicros: 9_000_000,
        attribution: { orgId: 'acme', path: 'acme/engineering/eng', budgetTagId: 'bt-prod' },
      }),
    ])

    const entries = await store.budgetConsumption(scope, NOW)
    const unit = entries.find(entry => entry.targetKind === 'unit')
    const tag = entries.find(entry => entry.targetKind === 'budget_tag')
    expect(unit).toMatchObject({ targetId: 'eng', window: 'daily', spentMicros: 2_000_000, requests: 1 })
    expect(unit?.windowStart).toBe('2026-11-12')
    expect(tag).toMatchObject({ targetId: 'bt-prod', window: 'daily', spentMicros: 5_000_000, requests: 2 })
  })

  it('rolls up org-unit subtree spend without a unit limit or a budget tag', async () => {
    const { store } = await build()
    await store.createDepartment(scope, { id: 'eng', name: 'Engineering' })
    await store.createTeam(scope, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await store.createDepartment(scope, { id: 'sales', name: 'Sales' })
    await store.upsertUsage(scope, [
      // Bound to a leaf unit; its cost belongs to that unit's whole subtree.
      row({
        requestId: 'req-unit', completedAt: '2026-11-12T09:00:00.000Z', costMicros: 2_000_000,
        attribution: { orgId: 'acme', orgUnitId: 'platform', path: 'acme/engineering/eng/platform/platform' },
      }),
      row({
        requestId: 'req-other', completedAt: '2026-11-12T09:30:00.000Z', costMicros: 1_000_000,
        attribution: { orgId: 'acme', orgUnitId: 'sales', path: 'acme/sales/sales' },
      }),
      row({
        requestId: 'req-ancestor', completedAt: '2026-11-12T09:45:00.000Z', costMicros: 500_000,
        attribution: { orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng' },
      }),
    ])
    const entries = await store.budgetConsumption(scope, NOW)
    const daily = entries.filter(entry => entry.targetKind === 'unit' && entry.window === 'daily')
    // The deepest bound unit owns its rows: the parent aggregate excludes them.
    expect(daily.map(entry => [entry.targetId, entry.spentMicros])).toEqual([
      ['platform', 2_000_000], ['sales', 1_000_000], ['eng', 500_000],
    ])
    expect(daily[0]?.windowStart).toBe('2026-11-12')
    expect(daily.reduce((sum, entry) => sum + entry.spentMicros, 0)).toBe(3_500_000)
    expect(entries.filter(entry => entry.targetKind === 'unit' && entry.window === 'monthly'))
      .toHaveLength(3)
  })

  it('counts a two-tag row under every tag, so tag entries are not additive', async () => {
    const { store } = await build()
    await store.createBudgetTag(scope, { id: 'bt-prod', name: 'Production' })
    await store.createBudgetTag(scope, { id: 'bt-team', name: 'Team' })
    await store.createBudgetLimit(scope, { id: 'l-prod', targetKind: 'budget_tag', targetId: 'bt-prod', window: 'daily', hardMicros: 5_000_000 })
    await store.createBudgetLimit(scope, { id: 'l-team', targetKind: 'budget_tag', targetId: 'bt-team', window: 'daily', hardMicros: 5_000_000 })

    await store.upsertUsage(scope, [
      // D88: the row carried both tags; it is bounded by each, so it counts
      // once under each. The tag entries must never be summed.
      row({
        requestId: 'req-two-tags',
        completedAt: '2026-11-12T09:00:00.000Z',
        costMicros: 4_000_000,
        attribution: { orgId: 'acme', path: 'acme/engineering/eng', budgetTagIds: ['bt-prod', 'bt-team'], budgetTagNames: ['Production', 'Team'] },
      }),
      // A pre-migration row carrying only the singular alias still counts.
      row({
        requestId: 'req-legacy',
        completedAt: '2026-11-12T09:10:00.000Z',
        costMicros: 1_000_000,
        attribution: { orgId: 'acme', path: 'acme/engineering/eng', budgetTagId: 'bt-prod' },
      }),
    ])

    const tags = (await store.budgetConsumption(scope, NOW)).filter(entry => entry.targetKind === 'budget_tag')
    expect(tags.find(entry => entry.targetId === 'bt-prod')).toMatchObject({ spentMicros: 5_000_000, requests: 2 })
    expect(tags.find(entry => entry.targetId === 'bt-team')).toMatchObject({ spentMicros: 4_000_000, requests: 1 })
    const summed = tags.reduce((total, entry) => total + entry.spentMicros, 0)
    expect(summed).toBeGreaterThan(5_000_000)
  })

  it('counts a node limit below the node', async () => {
    const { store } = await build()
    await store.createDepartment(scope, { id: 'eng', name: 'Engineering' })
    await store.createTeam(scope, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await store.createBudgetLimit(scope, { id: 'l', targetKind: 'unit', targetId: 'eng', window: 'monthly', hardMicros: 1_000 })
    await store.upsertUsage(scope, [row({
      requestId: 'req-deep',
      completedAt: '2026-11-12T09:00:00.000Z',
      costMicros: 42,
      attribution: { orgId: 'acme', path: 'acme/engineering/eng/platform/platform/gateway' },
    })])
    const [entry] = await store.budgetConsumption(scope, NOW)
    expect(entry).toMatchObject({ spentMicros: 42, requests: 1, windowStart: '2026-11' })
  })

  it('returns no entries when no limit exists', async () => {
    const { store } = await build()
    expect(await store.budgetConsumption(scope, NOW)).toEqual([])
  })

  it('serves the roll-up through the admin route', async () => {
    const { api, store, token } = await build()
    await store.createBudgetTag(scope, { id: 'bt', name: 'Tag' })
    await store.createBudgetLimit(scope, { id: 'l', targetKind: 'budget_tag', targetId: 'bt', window: 'daily', hardMicros: 1_000 })
    await store.upsertUsage(scope, [row({
      requestId: 'req-1',
      completedAt: '2026-11-12T08:00:00.000Z',
      costMicros: 250,
      attribution: { orgId: 'acme', budgetTagId: 'bt' },
    })])
    const response = await api.handle(request(await token()))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      timezone: 'UTC',
      source: 'shipped',
      entries: [{ targetKind: 'budget_tag', targetId: 'bt', window: 'daily', spentMicros: 250, requests: 1 }],
    })
  })

  it('prefers the live counters pushed with the catalog', async () => {
    const { api, store, token } = await build()
    await store.saveCatalog(scope, {
      generatedAt: NOW.toISOString(),
      budgetConsumption: {
        computedAt: NOW.toISOString(),
        timezone: 'UTC',
        source: 'live',
        entries: [{
          targetKind: 'budget_tag', targetId: 'bt', window: 'daily',
          windowStart: '2026-11-12', spentMicros: 214800, requests: 0,
        }],
      },
    })
    const response = await api.handle(request(await token()))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      source: 'live',
      entries: [{ targetKind: 'budget_tag', targetId: 'bt', spentMicros: 214800 }],
    })
  })

  it('prefers durable shipped spend over a restarted data plane\'s zero counter', async () => {
    const { api, store, token } = await build()
    await store.createBudgetTag(scope, { id: 'bt', name: 'Tag' })
    await store.createBudgetLimit(scope, { id: 'l', targetKind: 'budget_tag', targetId: 'bt', window: 'daily', hardMicros: 1_000 })
    await store.upsertUsage(scope, [row({
      requestId: 'req-1',
      completedAt: '2026-11-12T08:00:00.000Z',
      costMicros: 250,
      attribution: { orgId: 'acme', budgetTagId: 'bt' },
    })])
    await store.saveCatalog(scope, {
      generatedAt: NOW.toISOString(),
      budgetConsumption: {
        computedAt: NOW.toISOString(), timezone: 'UTC', source: 'live',
        entries: [{
          targetKind: 'budget_tag', targetId: 'bt', window: 'daily',
          windowStart: '2026-11-12', spentMicros: 0, requests: 0,
        }],
      },
    })
    const response = await api.handle(request(await token()))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ source: 'shipped', entries: [{ spentMicros: 250, requests: 1 }] })
  })

  it('falls back to the ledger when the pushed field is malformed', async () => {
    const { api, store, token } = await build()
    await store.createBudgetTag(scope, { id: 'bt', name: 'Tag' })
    await store.createBudgetLimit(scope, { id: 'l', targetKind: 'budget_tag', targetId: 'bt', window: 'daily', hardMicros: 1_000 })
    await store.upsertUsage(scope, [row({
      requestId: 'req-1',
      completedAt: '2026-11-12T08:00:00.000Z',
      costMicros: 250,
      attribution: { orgId: 'acme', budgetTagId: 'bt' },
    })])
    await store.saveCatalog(scope, { generatedAt: NOW.toISOString(), budgetConsumption: { source: 'live', entries: 'oops' } })
    const response = await api.handle(request(await token()))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ source: 'shipped', entries: [{ spentMicros: 250 }] })
  })
})
