// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane is the authority on which usage rows it has accepted. The
 * watermark it exposes lets the data plane replay only the unshipped tail of
 * its ledger instead of the whole file on every restart.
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

const signer = createHmacSigner('usage-cursor')
const NOW = new Date('2026-11-18T14:00:00.000Z')
const scope = { orgId: 'acme' }

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

function row(requestId: string, completedAt: string): LedgerRecord {
  return {
    requestId, completedAt, tenant: 'acme',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    estimated: false, outcome: 'completed', aborted: false,
    terminatedByGuardrail: false, startedAt: completedAt, durationMs: 1,
  } as LedgerRecord
}

async function build(): Promise<{ api: ControlPlaneApi; store: ControlPlaneStore; token: () => Promise<string> }> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database, { now: () => NOW })
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore(() => NOW.getTime())
  const api = new ControlPlaneApi({
    store, audit, policy, now: () => NOW,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return {
    api, store,
    token: async () => (await sessions.create({
      principalId: 'admin@acme', principalType: 'user', orgId: 'acme', roles: ['admin'],
    })).token,
  }
}

const request = (token: string): ApiRequest => ({
  method: 'GET', path: '/admin/usage/cursor', headers: { authorization: `Bearer ${token}` },
})

describe('usage ship cursor', () => {
  it('is absent before any row is accepted', async () => {
    const { store } = await build()
    expect(await store.usageCursor(scope)).toBeUndefined()
  })

  it('tracks the newest accepted completion instant across batches', async () => {
    const { store } = await build()
    await store.upsertUsage(scope, [row('req-1', '2026-11-18T12:00:00.000Z')])
    expect(await store.usageCursor(scope)).toBe('2026-11-18T12:00:00.000Z')
    await store.upsertUsage(scope, [row('req-2', '2026-11-18T13:00:00.000Z')])
    expect(await store.usageCursor(scope)).toBe('2026-11-18T13:00:00.000Z')
  })

  it('serves the watermark through the admin route', async () => {
    const { api, store, token } = await build()
    await store.upsertUsage(scope, [row('req-1', '2026-11-18T13:00:00.000Z')])
    const response = await api.handle(request(await token()))
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ completedAt: '2026-11-18T13:00:00.000Z' })
  })

  it('reports null rather than a fabricated instant when empty', async () => {
    const { api, token } = await build()
    const response = await api.handle(request(await token()))
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ completedAt: null })
  })
})
