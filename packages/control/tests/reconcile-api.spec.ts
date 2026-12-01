// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument, Subject } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  InvoiceReconciler,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest } from '@aifudogs/gateway-control'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'

/**
 * The reconciliation admin route.
 *
 * The job is tested in `reconcile.spec.ts`; this is the HTTP contract: the
 * router authorizes it, the actor comes from the subject, the report shape is
 * the CLI's `--json` shape, and every run lands in the admin audit.
 */

const signer = createHmacSigner('reconcile-route-secret')

/** The policy: an org admin and a read-only auditor. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'auditor', actions: ['usage:read', 'audit:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'auditor@acme', role: 'auditor', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

/** A settled, priced October row. */
function row(costMicros = 1_000): LedgerRecord {
  return {
    requestId: `req-${Math.random().toString(16).slice(2)}`,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-10-05T10:00:00.000Z',
    completedAt: '2026-10-05T10:00:01.000Z',
    durationMs: 10,
    costMicros,
    skuId: 'mock:mock-chat:-:-:text',
  }
}

/** The API over an in-memory database, with the reconciler wired in. */
async function build(options: { readonly withReconciler?: boolean } = {}): Promise<{
  api: ControlPlaneApi
  store: ControlPlaneStore
  audit: SqliteAdminAudit
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(options.withReconciler === false
      ? {}
      : { reconciler: new InvoiceReconciler(database, { usage: store, audit }) }),
    // A header stands in for the session so the test controls the subject
    // exactly; the route under test never reads a body actor.
    authenticate: async (headers) => {
      const raw = headers['x-test-user']
      const user = typeof raw === 'string' ? raw : undefined
      if (user === undefined) return undefined
      return {
        principalId: user,
        principalType: 'user',
        scope: { orgId: 'acme' },
        roles: [],
        attributes: {},
      } satisfies Subject
    },
  })
  return { api, store, audit }
}

/** A request for the given user. */
function request(method: ApiRequest['method'], path: string, user: string, body?: unknown): ApiRequest {
  return {
    method,
    path,
    headers: { 'x-test-user': user },
    ...(body === undefined ? {} : { body }),
  }
}

const INVOICE = [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }]
const DRIFT = [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 900 }]

describe('the reconciliation admin route', () => {
  it('runs the reconciliation and returns the CLI report shape', async () => {
    const { api, store } = await build()
    await store.upsertUsage({ orgId: 'acme' }, [row()])

    const response = await api.handle(request('POST', '/admin/chargeback/reconciliations', 'admin@acme', {
      period: '2026-10',
      invoice: INVOICE,
    }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      outcome: 'reconciled',
      period: '2026-10',
      runs: 1,
      first: true,
      threshold: 0.005,
      drift: 0,
      unpricedRequests: 0,
      freeze: { frozen: false },
    })
    expect(typeof (response.body as { runId: unknown }).runId).toBe('string')
    expect(Array.isArray((response.body as { skus: unknown }).skus)).toBe(true)
  })

  it('audits the run with the authenticated actor and the period as the target', async () => {
    const { api, store, audit } = await build()
    await store.upsertUsage({ orgId: 'acme' }, [row()])

    // The body's `actor` is a decoy: attribution must come from the subject.
    await api.handle(request('POST', '/admin/chargeback/reconciliations', 'admin@acme', {
      period: '2026-10',
      invoice: INVOICE,
      actor: 'someone-else',
    }))
    const entries = await audit.query({ orgId: 'acme' })
    const run = entries.find(entry => entry.action === 'reconcile.run')
    expect(run).toMatchObject({
      actor: 'admin@acme',
      target: '2026-10',
      outcome: 'allow',
    })
  })

  it('records the freeze and clears it through the accept route', async () => {
    const { api, store, audit } = await build()
    await store.upsertUsage({ orgId: 'acme' }, [row()])

    const drifting = await api.handle(request('POST', '/admin/chargeback/reconciliations', 'admin@acme', {
      period: '2026-10',
      invoice: DRIFT,
    }))
    expect(drifting.status).toBe(200)
    expect(drifting.body).toMatchObject({
      outcome: 'drift',
      freeze: { frozen: true, reason: 'drift', period: '2026-10' },
    })

    const accepted = await api.handle(request('POST', '/admin/chargeback/reconciliations/accept', 'admin@acme', {
      reason: 'the provider reissued the invoice',
    }))
    expect(accepted.status).toBe(200)
    expect(accepted.body).toMatchObject({ changed: true, freeze: { frozen: false } })
    const actions = (await audit.query({ orgId: 'acme' })).map(entry => entry.action)
    expect(actions).toContain('reconcile.freeze')
    expect(actions).toContain('reconcile.accept')
    // The accept entry names the human and the held period.
    const accept = (await audit.query({ orgId: 'acme' })).find(entry => entry.action === 'reconcile.accept')
    expect(accept).toMatchObject({ actor: 'admin@acme', target: '2026-10' })
  })

  it('reads the newest run and the hold', async () => {
    const { api, store } = await build()
    await store.upsertUsage({ orgId: 'acme' }, [row()])
    await api.handle(request('POST', '/admin/chargeback/reconciliations', 'admin@acme', {
      period: '2026-10',
      invoice: INVOICE,
    }))

    const all = await api.handle(request('GET', '/admin/chargeback/reconciliations', 'admin@acme'))
    expect(all.status).toBe(200)
    expect(all.body).toMatchObject({ latest: { period: '2026-10', runs: 1 }, freeze: { frozen: false } })

    const one = await api.handle(request('GET', '/admin/chargeback/reconciliations/2026-10', 'admin@acme'))
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ latest: { period: '2026-10' } })

    const missing = await api.handle(request('GET', '/admin/chargeback/reconciliations/2026-09', 'admin@acme'))
    expect(missing.status).toBe(200)
    expect(missing.body).toMatchObject({ latest: null })
  })

  it('denies a read-only caller the write routes, and leaves the store untouched', async () => {
    const { api, store, audit } = await build()
    await store.upsertUsage({ orgId: 'acme' }, [row()])

    const run = await api.handle(request('POST', '/admin/chargeback/reconciliations', 'auditor@acme', {
      period: '2026-10',
      invoice: INVOICE,
    }))
    expect(run.status).toBe(403)
    const accept = await api.handle(request('POST', '/admin/chargeback/reconciliations/accept', 'auditor@acme', {}))
    expect(accept.status).toBe(403)
    // The read route is allowed.
    expect((await api.handle(request('GET', '/admin/chargeback/reconciliations', 'auditor@acme'))).status).toBe(200)
    // The router audits the two denials; no domain action ever ran.
    const actions = (await audit.query({ orgId: 'acme' })).map(entry => entry.action)
    expect(actions.filter(action => action === 'reconcile.run')).toEqual([])
    expect(actions.filter(action => action === 'reconcile.accept')).toEqual([])
  })

  it('answers 501 when no reconciler is configured', async () => {
    const { api } = await build({ withReconciler: false })
    const response = await api.handle(request('GET', '/admin/chargeback/reconciliations', 'admin@acme'))
    expect(response.status).toBe(501)
    expect(response.body).toMatchObject({ error: { code: 'not_configured' } })
  })

  it('rejects a malformed invoice and a malformed period', async () => {
    const { api } = await build()
    expect((await api.handle(request('POST', '/admin/chargeback/reconciliations', 'admin@acme', {
      period: 'October',
      invoice: INVOICE,
    }))).status).toBe(400)
    const badLine = await api.handle(request('POST', '/admin/chargeback/reconciliations', 'admin@acme', {
      period: '2026-10',
      invoice: [{ skuId: 'x', costMicros: -1 }],
    }))
    expect(badLine.status).toBe(400)
    expect(badLine.body).toMatchObject({ error: { message: expect.stringContaining('costMicros') } })
  })
})
