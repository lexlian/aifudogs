// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  CatalogFrozenError,
  ControlPlaneStore,
  InvoiceReconciler,
  SqliteAdminAudit,
  SqliteDatabase,
  periodWindow,
  priceFingerprint,
  reconciliationRunId,
} from '@aifudogs/gateway-control'
import type { InvoiceLine } from '@aifudogs/gateway-chargeback'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'

/**
 * The reconciliation job.
 *
 * The integration test proves the month, the HTTP freeze, and the CLI. These
 * are the properties that are cheaper to pin here: the run key, idempotency,
 * the sticky hold, unpriced rows, and the price fingerprint the freeze
 * compares.
 */

/** A priced row in October 2026. */
function row(overrides: Partial<LedgerRecord> = {}): LedgerRecord {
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
    costMicros: 1_000,
    skuId: 'mock:mock-chat:-:-:text',
    ...overrides,
  }
}

/** A reconciler over an in-memory database, with its collaborators. */
async function setup(): Promise<{
  database: SqliteDatabase
  store: ControlPlaneStore
  reconciler: InvoiceReconciler
  audit: SqliteAdminAudit
  scope: { orgId: string }
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const reconciler = new InvoiceReconciler(database, { usage: store, audit })
  return { database, store, reconciler, audit, scope: { orgId: 'acme' } }
}

/** An invoice inside the threshold for the rows above. */
const INVOICE: readonly InvoiceLine[] = [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }]

/** An invoice 10% below the gateway's cost. */
const DRIFT: readonly InvoiceLine[] = [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 900 }]

describe('the reconciliation run key', () => {
  it('ignores line order and changes with the amount', () => {
    const a: InvoiceLine = { skuId: 'a', costMicros: 1 }
    const b: InvoiceLine = { skuId: 'b', costMicros: 2 }
    expect(reconciliationRunId('2026-10', 'UTC', 0.005, [a, b]))
      .toBe(reconciliationRunId('2026-10', 'UTC', 0.005, [b, a]))
    expect(reconciliationRunId('2026-10', 'UTC', 0.005, [a, b]))
      .not.toBe(reconciliationRunId('2026-10', 'UTC', 0.005, [a, { skuId: 'b', costMicros: 3 }]))
    expect(reconciliationRunId('2026-10', 'UTC', 0.005, [a]))
      .not.toBe(reconciliationRunId('2026-10', 'Europe/Paris', 0.005, [a]))
  })
})

describe('the period window', () => {
  it('reads a superset of the local month', () => {
    const { from, to } = periodWindow('2026-10')
    expect(from < '2026-10-01T00:00:00.000Z').toBe(true)
    expect(to > '2026-11-01T00:00:00.000Z').toBe(true)
    // The window now shares the chargeback package's validator, so a
    // month that does not exist is refused instead of producing a window.
    expect(() => periodWindow('2026-13')).toThrow(/YYYY-MM/)
    expect(() => periodWindow('October')).toThrow(/YYYY-MM/)
  })
})

describe('the price fingerprint', () => {
  it('compares prices only, in any key order', () => {
    const a = { generatedAt: '2026-11-01T00:00:00Z', rateCard: { version: 'v1', skus: { b: { in: 2 }, a: { in: 1 } } } }
    const b = { generatedAt: '2026-11-02T00:00:00Z', rateCard: { skus: { a: { in: 1 }, b: { in: 2 } }, version: 'v1' } }
    expect(priceFingerprint(a)).toBe(priceFingerprint(b))
    expect(priceFingerprint({ ...a, rateCard: { version: 'v2', skus: a.rateCard.skus } }))
      .not.toBe(priceFingerprint(a))
    expect(priceFingerprint({ generatedAt: 'x', models: [], rateCard: null })).toBe('')
  })
})

describe('the invoice reconciliation job', () => {
  it('persists a run and increments it on replay, without repeating the audit', async () => {
    const { store, reconciler, audit, scope } = await setup()
    await store.upsertUsage(scope, [row()])

    const first = await reconciler.run(scope, { period: '2026-10', invoice: INVOICE, actor: 'job' })
    expect(first.outcome).toBe('reconciled')
    expect(first.first).toBe(true)
    expect(first.run.runs).toBe(1)
    expect(first.freeze.frozen).toBe(false)
    expect(first.run.result.drift).toBe(0)

    const second = await reconciler.run(scope, { period: '2026-10', invoice: INVOICE, actor: 'job' })
    expect(second.first).toBe(false)
    expect(second.run.runs).toBe(2)
    expect(second.run.runId).toBe(first.run.runId)
    expect(await audit.count(scope)).toBe(0)
    expect((await reconciler.latest(scope, '2026-10'))?.runs).toBe(2)
  })

  it('freezes on drift, records the actor, and never clears itself', async () => {
    const { store, reconciler, audit, scope } = await setup()
    await store.upsertUsage(scope, [row()])

    const drifted = await reconciler.run(scope, { period: '2026-10', invoice: DRIFT, actor: 'job' })
    expect(drifted.outcome).toBe('drift')
    expect(drifted.freeze).toMatchObject({ frozen: true, reason: 'drift', period: '2026-10', frozenBy: 'job' })
    expect(await reconciler.freeze(scope)).toMatchObject({ frozen: true })

    const entries = await audit.query(scope)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor: 'job', action: 'reconcile.freeze', target: '2026-10', outcome: 'deny' })
    expect(JSON.parse(entries[0]!.payload)).toMatchObject({ drift: (1_000 - 900) / 900, threshold: 0.005 })

    // Replaying the same drifting invoice does not raise a second hold.
    await reconciler.run(scope, { period: '2026-10', invoice: DRIFT, actor: 'job' })
    expect(await audit.count(scope)).toBe(1)

    // A corrected invoice reconciles but does not release the hold.
    const corrected = await reconciler.run(scope, { period: '2026-10', invoice: INVOICE, actor: 'job' })
    expect(corrected.outcome).toBe('reconciled')
    expect(corrected.freeze.frozen).toBe(true)
    expect(await reconciler.freeze(scope)).toMatchObject({ frozen: true })
  })

  it('clears the hold only through an attributed accept, once', async () => {
    const { store, reconciler, audit, scope } = await setup()
    await store.upsertUsage(scope, [row()])
    await reconciler.run(scope, { period: '2026-10', invoice: DRIFT, actor: 'job' })

    await expect(reconciler.accept(scope, { actor: ' ' })).rejects.toThrow(/actor/)
    const cleared = await reconciler.accept(scope, { actor: 'cfo', reason: 'credit note' })
    expect(cleared.changed).toBe(true)
    expect(cleared.freeze).toMatchObject({ frozen: false, clearedBy: 'cfo', clearedReason: 'credit note' })

    const again = await reconciler.accept(scope, { actor: 'cfo' })
    expect(again.changed).toBe(false)
    const entries = await audit.query(scope)
    expect(entries.filter(entry => entry.action === 'reconcile.accept')).toHaveLength(1)
  })

  it('reports unpriced requests instead of reconciling a month that cannot be priced', async () => {
    const { store, reconciler, scope } = await setup()
    await store.upsertUsage(scope, [row(), row({ costMicros: undefined, requestId: 'unpriced' })])

    const report = await reconciler.run(scope, { period: '2026-10', invoice: INVOICE, actor: 'job' })
    expect(report.run.result.unpricedRequests).toBe(1)
    expect(report.outcome).toBe('incomplete')
    expect(report.freeze.frozen).toBe(false)
  })

  it('holds each organization separately and requires a scope', async () => {
    const { store, reconciler, scope } = await setup()
    await store.upsertUsage(scope, [row()])
    await reconciler.run(scope, { period: '2026-10', invoice: DRIFT, actor: 'job' })

    expect((await reconciler.freeze({ orgId: 'globex' })).frozen).toBe(false)
    await expect(reconciler.run({ orgId: '' }, { period: '2026-10', invoice: INVOICE, actor: 'job' }))
      .rejects.toThrow(/tenant scope/)
  })

  it('refuses a catalog price change while frozen, and allows an unchanged one', async () => {
    const { store, reconciler, scope } = await setup()
    await store.upsertUsage(scope, [row()])
    await store.saveCatalog(scope, { generatedAt: 'a', rateCard: { version: 'v1', skus: { a: { in: 1 } } } })
    await reconciler.run(scope, { period: '2026-10', invoice: DRIFT, actor: 'job' })

    // A restart with the same prices is not a price change.
    await expect(store.saveCatalog(scope, {
      generatedAt: 'b',
      rateCard: { skus: { a: { in: 1 } }, version: 'v1' },
    })).resolves.toBeUndefined()

    await expect(store.saveCatalog(scope, {
      generatedAt: 'c',
      rateCard: { version: 'v2', skus: { a: { in: 2 } } },
    })).rejects.toBeInstanceOf(CatalogFrozenError)

    await reconciler.accept(scope, { actor: 'cfo' })
    await expect(store.saveCatalog(scope, {
      generatedAt: 'd',
      rateCard: { version: 'v2', skus: { a: { in: 2 } } },
    })).resolves.toBeUndefined()
  })

  it('lets a fresh organization report its first catalog while frozen', async () => {
    const { store, reconciler, scope } = await setup()
    await store.upsertUsage(scope, [row()])
    await reconciler.run(scope, { period: '2026-10', invoice: DRIFT, actor: 'job' })
    // No stored catalog yet: there is nothing to compare, and refusing would
    // leave the console with no document at all.
    await expect(store.saveCatalog(scope, { generatedAt: 'a', rateCard: { version: 'v1' } }))
      .resolves.toBeUndefined()
  })
})
