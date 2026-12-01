// SPDX-License-Identifier: Apache-2.0
/**
 * The actual-spend breakdown (`GET /admin/api/admin/usage/breakdown`).
 *
 * The roll-up reads shipped, append-only usage rows — not the in-memory
 * reservation counters — and resolves every label from the live org tree and
 * registries. It is a dimension view: tag rows overlap, and a scoped admin is
 * confined to its effective subtree before any row is counted.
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
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import type { VirtualKeyRecord } from '@aifudogs/gateway-identity'

const signer = createHmacSigner('spend-breakdown')
const NOW = new Date('2026-11-12T10:30:00.000Z')
const scope = { orgId: 'acme' }
const BREAKDOWN = '/admin/usage/breakdown'

function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'reader', actions: ['session:read', 'usage:read'], resources: ['*'] },
      { name: 'viewer', actions: ['session:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'dept@acme', role: 'reader', scope: 'acme/engineering/eng' },
      { principalId: 'viewer@acme', role: 'viewer', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

/** One shipped row; a missing cost field is an honestly unpriced row. */
function row(input: Partial<LedgerRecord> & { requestId: string; completedAt: string }): LedgerRecord {
  const { costMicros, ...rest } = input
  return {
    tenant: 'acme',
    model: 'acme/chat',
    usage: { inputTokens: 1, outputTokens: 1 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: input.completedAt,
    durationMs: 1,
    ...(costMicros === undefined ? {} : { costMicros }),
    ...rest,
  } as LedgerRecord
}

/** A key record with a display name distinct from its id. */
function key(id: string, name: string, budgetTags?: readonly string[]): VirtualKeyRecord {
  return {
    id, name, environment: 'live',
    principalId: `svc_${id}`, principalType: 'service_account',
    orgId: 'acme', disabled: false,
    ...(budgetTags === undefined ? {} : { budgetTags }),
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
    secrets: [],
  }
}

/** A control plane with the clock pinned to NOW and an in-process store. */
async function build(): Promise<{
  api: ControlPlaneApi
  store: ControlPlaneStore
  sessions: MemorySessionStore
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
  return { api, store, sessions }
}

async function token(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

function request(bearer: string, window?: string): ApiRequest {
  return {
    method: 'GET',
    path: BREAKDOWN,
    headers: { authorization: `Bearer ${bearer}` },
    ...(window === undefined ? {} : { query: { window } }),
  }
}

/** Seed the shared org tree, tags and keys used by the aggregation tests. */
async function seedFacts(store: ControlPlaneStore): Promise<void> {
  await store.createOrgUnit(scope, { id: 'eng', parentId: 'acme', kind: 'department', name: 'Engineering' })
  await store.createOrgUnit(scope, { id: 'sales', parentId: 'acme', kind: 'department', name: 'Sales Division' })
  await store.createOrgUnit(scope, { id: 'platform', parentId: 'eng', kind: 'team', name: 'Platform' })
  await store.createBudgetTag(scope, { id: 'bt-prod', name: 'Production' })
  await store.createBudgetTag(scope, { id: 'bt-team', name: 'Team' })
  await store.saveKeyRecord(scope, key('key-bravo', 'Bravo key'))
  await store.saveKeyRecord(scope, key('key-alpha', 'Alpha key'))
}

describe('GET /admin/api/admin/usage/breakdown', () => {
  it('resolves live names and a name-only path, and sums every dimension', async () => {
    const { api, store, sessions } = await build()
    await seedFacts(store)
    await store.upsertUsage(scope, [
      row({
        requestId: 'r-platform',
        completedAt: '2026-11-12T10:00:00.000Z',
        costMicros: 4_000_000,
        usage: { inputTokens: 100, outputTokens: 20 },
        keyId: 'key-bravo',
        model: 'acme/chat',
        attribution: {
          orgId: 'acme', orgUnitId: 'platform',
          path: 'acme/engineering/eng/platform/platform',
          budgetTagIds: ['bt-prod', 'bt-team'],
        },
      }),
      row({
        requestId: 'r-eng',
        completedAt: '2026-11-12T10:10:00.000Z',
        contractCostMicros: 1_000_000,
        usage: { inputTokens: 50, outputTokens: 10 },
        keyId: 'key-bravo',
        model: 'acme/chat',
        attribution: {
          orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng',
          // The legacy singular alias still contributes one tag row.
          budgetTagId: 'bt-prod',
        },
      }),
      row({
        requestId: 'r-sales',
        completedAt: '2026-11-12T10:20:00.000Z',
        costMicros: 500_000,
        usage: { inputTokens: 30, outputTokens: 5 },
        keyId: 'key-alpha',
        model: 'acme/embed',
        attribution: {
          orgId: 'acme', departmentId: 'sales', path: 'acme/sales-division/sales',
          budgetTagId: 'bt-team',
        },
      }),
      row({
        requestId: 'r-unpriced',
        completedAt: '2026-11-12T10:25:00.000Z',
        usage: { inputTokens: 7, outputTokens: 3 },
        keyId: 'key-alpha',
        model: 'acme/embed',
        attribution: { orgId: 'acme', orgUnitId: 'sales', path: 'acme/sales-division/sales' },
      }),
      // Outside the 1h window: never counted, however large its cost.
      row({
        requestId: 'r-old',
        completedAt: '2026-11-12T09:00:00.000Z',
        costMicros: 99_000_000,
        keyId: 'key-bravo',
        model: 'acme/chat',
        attribution: { orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng' },
      }),
    ])

    const response = await api.handle(request(await token(sessions, 'admin@acme'), '1h'))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ window: '1h', computedAt: NOW.toISOString() })
    const body = response.body as {
      orgUnits: Array<Record<string, unknown>>
      budgetTags: Array<Record<string, unknown>>
      apiKeys: Array<Record<string, unknown>>
      models: Array<Record<string, unknown>>
      unpriced?: { requests: number; reasons: Array<{ reason: string; requests: number }> }
    }
    expect(body.orgUnits).toEqual([
      {
        id: 'platform', name: 'Platform', path: 'acme/Engineering/Platform',
        requests: 1, costMicros: 4_000_000, inputTokens: 100, outputTokens: 20,
      },
      {
        id: 'eng', name: 'Engineering', path: 'acme/Engineering',
        requests: 1, costMicros: 1_000_000, inputTokens: 50, outputTokens: 10,
      },
      {
        id: 'sales', name: 'Sales Division', path: 'acme/Sales Division',
        requests: 2, costMicros: 500_000, inputTokens: 37, outputTokens: 8,
        unpricedRequests: 1,
        unpricedReasons: [{ reason: 'the settled row carries no price', requests: 1 }],
      },
    ])
    // A two-tag row contributes in full under BOTH tags, so these overlap.
    expect(body.budgetTags).toEqual([
      {
        id: 'bt-prod', name: 'Production', requests: 2,
        costMicros: 5_000_000, inputTokens: 150, outputTokens: 30,
      },
      {
        id: 'bt-team', name: 'Team', requests: 2,
        costMicros: 4_500_000, inputTokens: 130, outputTokens: 25,
      },
    ])
    expect(body.apiKeys).toEqual([
      {
        id: 'key-bravo', name: 'Bravo key', requests: 2,
        costMicros: 5_000_000, inputTokens: 150, outputTokens: 30,
      },
      {
        id: 'key-alpha', name: 'Alpha key', requests: 2,
        costMicros: 500_000, inputTokens: 37, outputTokens: 8,
        unpricedRequests: 1,
        unpricedReasons: [{ reason: 'the settled row carries no price', requests: 1 }],
      },
    ])
    expect(body.models).toEqual([
      { id: 'acme/chat', name: 'acme/chat', requests: 2, costMicros: 5_000_000, inputTokens: 150, outputTokens: 30 },
      {
        id: 'acme/embed', name: 'acme/embed', requests: 2,
        costMicros: 500_000, inputTokens: 37, outputTokens: 8,
        unpricedRequests: 1,
        unpricedReasons: [{ reason: 'the settled row carries no price', requests: 1 }],
      },
    ])
    expect(body.budgetTags.reduce((sum, tag) => sum + Number(tag.costMicros), 0)).toBeGreaterThan(5_000_000)
    expect(body.unpriced, 'the unpriced row is named, not billed as zero').toEqual({
      requests: 1,
      reasons: [{ reason: 'the settled row carries no price', requests: 1 }],
    })
  })

  it('filters by the selected duration, including the exact upper bound', async () => {
    const { api, store, sessions } = await build()
    await store.createOrgUnit(scope, { id: 'eng', parentId: 'acme', kind: 'department', name: 'Engineering' })
    await store.upsertUsage(scope, [
      row({
        requestId: 'at-boundary',
        completedAt: NOW.toISOString(),
        costMicros: 250,
        attribution: { orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng' },
      }),
      row({
        requestId: 'thirty-seconds-ago',
        completedAt: '2026-11-12T10:29:30.000Z',
        costMicros: 500,
        attribution: { orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng' },
      }),
      row({
        requestId: 'two-minutes-ago',
        completedAt: '2026-11-12T10:28:00.000Z',
        costMicros: 1_000,
        attribution: { orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng' },
      }),
    ])
    const admin = await token(sessions, 'admin@acme')
    const oneMinute = (await api.handle(request(admin, '1m'))).body as {
      orgUnits: Array<{ requests: number; costMicros: number }>
    }
    expect(oneMinute.orgUnits).toHaveLength(1)
    expect(oneMinute.orgUnits[0]).toMatchObject({ requests: 2, costMicros: 750 })

    const fiveMinutes = (await api.handle(request(admin, '5m'))).body as {
      orgUnits: Array<{ requests: number; costMicros: number }>
    }
    expect(fiveMinutes.orgUnits[0]).toMatchObject({ requests: 3, costMicros: 1_750 })
  })

  it('confines a delegated admin to its effective subtree in every dimension', async () => {
    const { api, store, sessions } = await build()
    await seedFacts(store)
    await store.upsertUsage(scope, [
      row({
        requestId: 'inside',
        completedAt: '2026-11-12T10:00:00.000Z',
        costMicros: 800,
        keyId: 'key-bravo',
        model: 'acme/chat',
        attribution: {
          orgId: 'acme', orgUnitId: 'platform',
          path: 'acme/engineering/eng/platform/platform',
          budgetTagIds: ['bt-prod'],
        },
      }),
      row({
        requestId: 'outside',
        completedAt: '2026-11-12T10:05:00.000Z',
        costMicros: 90_000,
        keyId: 'key-alpha',
        model: 'acme/embed',
        attribution: {
          orgId: 'acme', orgUnitId: 'sales', path: 'acme/sales-division/sales',
          budgetTagIds: ['bt-prod'],
        },
      }),
    ])

    const dept = await token(sessions, 'dept@acme')
    const response = await api.handle(request(dept, '1h'))
    expect(response.status).toBe(200)
    const body = response.body as Record<string, Array<{ id: string; name: string; costMicros: number }>>
    expect(body.orgUnits).toEqual([
      {
        id: 'platform', name: 'Platform', path: 'acme/Engineering/Platform',
        requests: 1, costMicros: 800, inputTokens: 1, outputTokens: 1,
      },
    ])
    expect(body.budgetTags.map(tag => [tag.id, tag.costMicros])).toEqual([['bt-prod', 800]])
    expect(body.apiKeys.map(keyRow => keyRow.id)).toEqual(['key-bravo'])
    expect(body.models.map(model => model.id)).toEqual(['acme/chat'])
    const serialised = JSON.stringify(body)
    expect(serialised).not.toContain('sales')
    expect(serialised).not.toContain('Sales')
    expect(serialised).not.toContain('key-alpha')
  })

  it('falls back to the id and leaves the path undefined for a stale unit', async () => {
    const { api, store, sessions } = await build()
    await store.upsertUsage(scope, [row({
      requestId: 'stale',
      completedAt: '2026-11-12T10:00:00.000Z',
      costMicros: 42,
      attribution: { orgId: 'acme', orgUnitId: 'gone', path: 'acme/gone/gone' },
    })])
    const body = (await api.handle(request(await token(sessions, 'admin@acme'), '1h'))).body as {
      orgUnits: Array<Record<string, unknown>>
    }
    expect(body.orgUnits).toEqual([{
      id: 'gone', name: 'gone', requests: 1,
      costMicros: 42, inputTokens: 1, outputTokens: 1,
    }])
    expect(body.orgUnits[0]).not.toHaveProperty('path')
  })

  it('returns four empty arrays for a window with no rows', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(request(await token(sessions, 'admin@acme'), '1w'))
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      window: '1w',
      computedAt: NOW.toISOString(),
      orgUnits: [],
      budgetTags: [],
      apiKeys: [],
      models: [],
    })
  })

  it('refuses a missing or unknown window, and a caller without usage:read', async () => {
    const { api, sessions } = await build()
    const admin = await token(sessions, 'admin@acme')
    expect((await api.handle(request(admin))).status).toBe(400)
    expect((await api.handle(request(admin, '2h'))).status).toBe(400)
    expect((await api.handle(request(await token(sessions, 'viewer@acme'), '1h'))).status).toBe(403)
  })

  it('reads the key from attribution and falls back to the key tags the ledger omitted', async () => {
    const { api, store, sessions } = await build()
    await seedFacts(store)
    await store.saveKeyRecord(scope, key('key-inherited', 'Inherited key', ['bt-prod', 'bt-team']))
    await store.upsertUsage(scope, [
      row({
        requestId: 'r-attributed-key',
        completedAt: '2026-11-12T10:05:00.000Z',
        costMicros: 700,
        // No top-level keyId: the ledger writes the key on the attribution.
        attribution: {
          orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng',
          keyId: 'key-inherited', budgetTagIds: ['bt-prod', 'bt-team'],
        },
      }),
      row({
        requestId: 'r-key-tag-fallback',
        completedAt: '2026-11-12T10:06:00.000Z',
        costMicros: 300,
        attribution: {
          orgId: 'acme', orgUnitId: 'eng', path: 'acme/engineering/eng',
          keyId: 'key-inherited',
        },
      }),
    ])

    const body = (await api.handle(request(await token(sessions, 'admin@acme'), '1h'))).body as {
      apiKeys: Array<Record<string, unknown>>
      budgetTags: Array<Record<string, unknown>>
    }
    expect(body.apiKeys).toEqual([{
      id: 'key-inherited', name: 'Inherited key', requests: 2,
      costMicros: 1_000, inputTokens: 2, outputTokens: 2,
    }])
    // The first row carries two tags; the second carries none and inherits both
    // from the key. Every tag row covers the full 1,000-micro ledger total.
    expect(body.budgetTags.map(tag => [tag['id'], tag['costMicros'], tag['requests']])).toEqual([
      ['bt-prod', 1_000, 2],
      ['bt-team', 1_000, 2],
    ])
  })

  it('counts a model-less settled row under unknown and names an unpriced reason', async () => {
    const { api, store, sessions } = await build()
    await store.upsertUsage(scope, [row({
      requestId: 'r-no-model',
      completedAt: '2026-11-12T10:05:00.000Z',
      model: '',
      unpricedReason: 'no rate card for sku',
      attribution: { orgId: 'acme' },
    })])

    const body = (await api.handle(request(await token(sessions, 'admin@acme'), '1h'))).body as {
      models: Array<Record<string, unknown>>
      unpriced?: { requests: number; reasons: Array<{ reason: string; requests: number }> }
    }
    expect(body.models).toEqual([{
      id: 'unknown', name: 'unknown', requests: 1, costMicros: 0,
      inputTokens: 1, outputTokens: 1,
      unpricedRequests: 1,
      unpricedReasons: [{ reason: 'no rate card for sku', requests: 1 }],
    }])
    expect(body.unpriced).toEqual({
      requests: 1,
      reasons: [{ reason: 'no rate card for sku', requests: 1 }],
    })
  })

  it('reads the model from the attribution when the row itself has none', async () => {
    const { api, store, sessions } = await build()
    await store.upsertUsage(scope, [row({
      requestId: 'r-attributed-model',
      completedAt: '2026-11-12T10:05:00.000Z',
      costMicros: 25,
      model: '',
      attribution: { orgId: 'acme', ...({ model: 'acme/attributed' } as object) },
    })])

    const body = (await api.handle(request(await token(sessions, 'admin@acme'), '1h'))).body as {
      models: Array<{ id: string; requests: number; costMicros: number }>
    }
    expect(body.models).toEqual([{
      id: 'acme/attributed', name: 'acme/attributed', requests: 1,
      costMicros: 25, inputTokens: 1, outputTokens: 1,
    }])
  })

  it('agrees with a closed statement over the same settled rows (Wave 0)', async () => {
    const { api, store, sessions } = await build()
    await store.upsertUsage(scope, [
      row({
        requestId: 'r-closed-a', completedAt: '2026-11-12T10:05:00.000Z',
        costMicros: 600, model: 'acme/chat',
        attribution: { orgId: 'acme' },
      }),
      row({
        requestId: 'r-closed-b', completedAt: '2026-11-12T10:06:00.000Z',
        costMicros: 400, model: 'acme/chat',
        attribution: { orgId: 'acme' },
      }),
    ])
    const admin = await token(sessions, 'admin@acme')
    const closed = await api.handle({
      method: 'POST',
      path: '/admin/chargeback/close',
      headers: { authorization: `Bearer ${admin}` },
      body: { period: '2026-11', policy: 'direct', policyVersion: '1' },
    })
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    const statement = closed.body as { totals: { costMicros: number; requests: number } }
    const body = (await api.handle(request(admin, '1w'))).body as {
      models: Array<{ costMicros: number; requests: number }>
    }
    const summed = body.models.reduce((total, model) => ({
      micros: total.micros + model.costMicros,
      requests: total.requests + model.requests,
    }), { micros: 0, requests: 0 })
    expect(summed).toEqual({ micros: statement.totals.costMicros, requests: statement.totals.requests })
  })
})
