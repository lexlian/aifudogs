// SPDX-License-Identifier: Apache-2.0
/**
 * Invoice reconciliation over a closed month.
 *
 * `reconcileInvoice()` in `@aifudogs/gateway-chargeback` is the comparison;
 * this module is the *job* around it: it reads the shipped usage of one
 * month, persists the result, and holds the organization's price writes while
 * the drift is unexplained.
 *
 * The design is deliberately small because the tree has no job runner:
 *
 * - **Idempotent.** A run is keyed by `(org, period, runId)`, where the run id
 *   fingerprints the invoice (period, timezone, threshold, and the sorted
 *   lines). Replaying the same invoice updates the same row and increments its
 *   `runs` counter; it never duplicates state or repeats an audit entry.
 * - **Sticky freeze.** A run can only *set* the freeze. Clearing it is a
 *   separate, attributed act ({@link InvoiceReconciler.accept}), because a
 *   provider re-issuing a corrected invoice must not silently release a hold a
 *   human has not reviewed yet.
 * - **Visible.** Entering the freeze appends an admin-audit entry
 *   (`reconcile.freeze`, outcome `deny`) with the drift and the actor. The
 *   actor is the job's identity, or the operator who ran it by hand.
 *
 * The freeze is read by `ControlPlaneStore.saveCatalog`: while frozen, a
 * catalog report whose rate card differs from the stored one is refused, so
 * the control plane's record of prices cannot move while a month is
 * unreconciled. There is no automated price-push path today (D41 keeps the
 * catalog read-only); if one is added it must consult
 * {@link InvoiceReconciler.freeze}.
 */

import { canonicalJson } from '@aifudogs/gateway-budget'
import { createHash } from 'node:crypto'
import { DEFAULT_DRIFT_THRESHOLD, monthReadWindow, reconcileInvoice } from '@aifudogs/gateway-chargeback'
import type { InvoiceLine, ReconciliationResult } from '@aifudogs/gateway-chargeback'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import { scopePath } from '@aifudogs/gateway-core'
import type { AdminAudit } from './audit.ts'
import { rewritePlaceholders } from './sql.ts'
import type { SqlDatabase } from './sql.ts'
import type { TenantScope } from './store.ts'

/** Why the organization's price writes are on hold. */
export type FreezeReason = 'drift'

/** The price-write hold for one organization. */
export interface PriceFreeze {
  /** Whether price writes are on hold. */
  readonly frozen: boolean
  /** Why, when they are. */
  readonly reason?: FreezeReason
  /** The month that raised it. */
  readonly period?: string
  /** The reconciliation run that raised it. */
  readonly runId?: string
  /** The drift that crossed the threshold, as a ratio. */
  readonly drift?: number
  /** When the hold was raised. */
  readonly frozenAt?: string
  /** The actor that raised it. */
  readonly frozenBy?: string
  /** When a human cleared it. */
  readonly clearedAt?: string
  /** The actor that cleared it. */
  readonly clearedBy?: string
  /** The human's note on clearing it. */
  readonly clearedReason?: string
}

/** One persisted reconciliation run. */
export interface ReconciliationRun {
  /** The organization. */
  readonly orgId: string
  /** The month (`YYYY-MM`). */
  readonly period: string
  /** The invoice fingerprint. */
  readonly runId: string
  /** The actor that ran it. */
  readonly actor: string
  /** When this invoice was first reconciled. */
  readonly firstRanAt: string
  /** When it was last reconciled. */
  readonly ranAt: string
  /** How many times this invoice has been reconciled. */
  readonly runs: number
  /** Whether this run's result put price writes on hold. */
  readonly freeze: boolean
  /** The full comparison. */
  readonly result: ReconciliationResult
}

/** The outcome of a run, as a nightly job reports it. */
export type ReconcileOutcome = 'reconciled' | 'drift' | 'incomplete'

/** What one {@link InvoiceReconciler.run} call produced. */
export interface ReconcileReport {
  /** The persisted run. */
  readonly run: ReconciliationRun
  /** The hold as it stands *after* the run (it may predate this invoice). */
  readonly freeze: PriceFreeze
  /** The job's verdict for this invoice. */
  readonly outcome: ReconcileOutcome
  /** Whether this call was the first to see this invoice. */
  readonly first: boolean
}

/**
 * The machine-readable report a caller renders.
 *
 * The CLI's `--json` output and the admin route both use this shape, so an
 * operator and the console cannot read two different contracts for one run.
 * @param report - what {@link InvoiceReconciler.run} produced.
 * @returns the report as the JSON document.
 */
export function reconciliationReportJson(report: ReconcileReport): Record<string, unknown> {
  const { run, freeze, outcome, first } = report
  return {
    outcome,
    period: run.period,
    runId: run.runId,
    runs: run.runs,
    first,
    threshold: run.result.threshold,
    drift: run.result.drift,
    timezone: run.result.timezone,
    currency: run.result.currency,
    ...(run.result.fx === undefined ? {} : { fx: run.result.fx }),
    unpricedRequests: run.result.unpricedRequests,
    skus: run.result.skus,
    freeze,
  }
}

/** The usage the reconciler reads. `ControlPlaneStore` satisfies it. */
export interface ReconcileUsageSource {
  /** Read the rows that could fall in a UTC window. */
  usageRecords(scope: TenantScope, from: string, to: string): Promise<LedgerRecord[]>
  /** The organization's IANA timezone. */
  budgetTimezone(scope: TenantScope): Promise<string>
}

/** The options the reconciler is built with. */
export interface InvoiceReconcilerOptions {
  /** The usage source. */
  readonly usage: ReconcileUsageSource
  /** The admin audit the freeze decisions are recorded in. */
  readonly audit: AdminAudit
  /** The clock; defaults to the wall clock. */
  readonly now?: () => Date
  /** The request-id generator; defaults to a random UUID. */
  readonly requestId?: () => string
}

/** What a run accepts. */
export interface ReconcileInput {
  /** The month (`YYYY-MM`). */
  readonly period: string
  /** The provider's invoice lines, in micro-USD. */
  readonly invoice: readonly InvoiceLine[]
  /** The actor running the reconciliation. */
  readonly actor: string
  /** The organization's IANA timezone; defaults to the budget config's. */
  readonly timezone?: string
  /** The drift threshold; defaults to 0.5%. */
  readonly threshold?: number
}

/** What clearing a freeze accepts. */
export interface AcceptInput {
  /** The actor clearing it. */
  readonly actor: string
  /** The human's note. */
  readonly reason?: string
}

/** The schema, in the dialect's own types. */
function schemaSql(dialect: SqlDatabase['dialect']): string {
  const { text, integer, json, timestamp } = dialect.types
  return `
CREATE TABLE IF NOT EXISTS invoice_reconciliation (
  org_id ${text} NOT NULL,
  period ${text} NOT NULL,
  run_id ${text} NOT NULL,
  actor ${text} NOT NULL,
  first_ran_at ${timestamp} NOT NULL,
  ran_at ${timestamp} NOT NULL,
  runs ${integer} NOT NULL,
  frozen ${integer} NOT NULL,
  payload ${json} NOT NULL,
  PRIMARY KEY (org_id, period, run_id)
);
CREATE INDEX IF NOT EXISTS invoice_reconciliation_period ON invoice_reconciliation (org_id, period);
${priceFreezeSchema(dialect)}
`
}

/**
 * The price-write hold table.
 *
 * It lives in its own exported statement because the store's schema owns the
 * tables a migrated control plane always has, while the reconciler is written
 * to work against a bare database too (the CLI's job, the tests).
 * @param dialect - the database's dialect.
 * @returns the DDL.
 */
export function priceFreezeSchema(dialect: SqlDatabase['dialect']): string {
  const { text, integer, timestamp } = dialect.types
  return `
CREATE TABLE IF NOT EXISTS price_freeze (
  org_id ${text} PRIMARY KEY,
  frozen ${integer} NOT NULL,
  reason ${text},
  period ${text},
  run_id ${text},
  drift ${text},
  frozen_at ${timestamp},
  frozen_by ${text},
  cleared_at ${timestamp},
  cleared_by ${text},
  cleared_reason ${text},
  updated_at ${timestamp} NOT NULL
);
`
}

/** A stored run row, as the dialect returns it. */
interface RunRow {
  readonly org_id: string
  readonly period: string
  readonly run_id: string
  readonly actor: string
  readonly first_ran_at: string
  readonly ran_at: string
  readonly runs: number | string
  readonly frozen: number | string
  readonly payload: string | ReconciliationRun
}

/** A stored freeze row, as the dialect returns it. */
interface FreezeRow {
  readonly frozen: number | string
  readonly reason: string | null
  readonly period: string | null
  readonly run_id: string | null
  readonly drift: string | number | null
  readonly frozen_at: string | null
  readonly frozen_by: string | null
  readonly cleared_at: string | null
  readonly cleared_by: string | null
  readonly cleared_reason: string | null
}

/** Parse a numeric column that a driver may return as a string. */
function asNumber(value: number | string): number {
  return typeof value === 'number' ? value : Number(value)
}

/** Parse an optional numeric column. */
function asOptionalNumber(value: string | number | null): number | undefined {
  if (value === null) return undefined
  const parsed = asNumber(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * The invoice fingerprint a run is keyed by.
 * @param period - the month.
 * @param timezone - the organization's zone.
 * @param threshold - the drift threshold applied.
 * @param invoice - the lines.
 * @returns a stable 32-character digest.
 */
export function reconciliationRunId(
  period: string,
  timezone: string,
  threshold: number,
  invoice: readonly InvoiceLine[],
): string {
  const lines = invoice
    // A currency is appended only when the invoice names one, so an historical
    // USD invoice keeps its existing run id.
    .map(line => `${line.skuId}\u0000${String(line.costMicros)}${line.currency === undefined ? '' : `\u0000${line.currency}`}`)
    .sort()
    .join('\n')
  return createHash('sha256')
    .update(`${period}\n${timezone}\n${String(threshold)}\n${lines}`)
    .digest('hex')
    .slice(0, 32)
}

/**
 * The UTC window a calendar month can touch.
 *
 * The rule has one home — `monthReadWindow()` in the chargeback package — so
 * the close route and the reconciliation cannot read different windows. The
 * local month can begin up to a day either side of the UTC month; the margin
 * makes the database read a superset, and the caller filters exactly by the
 * organization timezone.
 * @param period - the month (`YYYY-MM`).
 * @returns the inclusive lower and exclusive upper bounds.
 */
export function periodWindow(period: string): { readonly from: string; readonly to: string } {
  return monthReadWindow(period)
}

/**
 * The price fingerprint of a reported catalog.
 *
 * The catalog report carries `{ generatedAt, models, rateCard }`; only the
 * rate card is a price. `generatedAt` changes on every report, so it must not
 * be part of the comparison, and neither is the model list: a model added or
 * removed without a price change is not what the freeze holds back.
 *
 * The serialization is `canonicalJson()` from the budget package — the same
 * sorted-key rule the signed snapshot uses. It was a private copy here, with
 * slightly different null handling, which is exactly the kind of divergence a
 * fingerprint must not have.
 * @param catalog - the reported catalog.
 * @returns a stable fingerprint; the empty string when the report has no rate card.
 */
export function priceFingerprint(catalog: unknown): string {
  if (catalog === null || typeof catalog !== 'object') return ''
  const rateCard = (catalog as { rateCard?: unknown }).rateCard
  return rateCard === undefined || rateCard === null ? '' : canonicalJson(rateCard)
}

/** A catalog report that would move prices while the organization is frozen. */
export class CatalogFrozenError extends Error {
  /** The hold that refused the report. */
  readonly freeze: PriceFreeze

  constructor(freeze: PriceFreeze) {
    const drift = freeze.drift === undefined ? '' : `, drift ${(freeze.drift * 100).toFixed(2)}%`
    super(
      `the price catalog is frozen for ${freeze.period ?? 'the reconciled period'}${drift}: `
      + 'reconcile the invoice, then run `aifudogs control reconcile --accept`',
    )
    this.name = 'CatalogFrozenError'
    this.freeze = freeze
  }
}

/** The reconciler: the job around `reconcileInvoice()`. */export class InvoiceReconciler {
  private readonly database: SqlDatabase
  private readonly options: InvoiceReconcilerOptions
  private migrated: Promise<void> | undefined

  constructor(database: SqlDatabase, options: InvoiceReconcilerOptions) {
    this.database = database
    this.options = options
  }

  /** Create the reconciler's tables once. */
  private async migrate(): Promise<void> {
    this.migrated ??= this.database.exec(schemaSql(this.database.dialect))
    return this.migrated
  }

  /** Require a tenant scope. */
  private requireOrg(scope: TenantScope): string {
    if (typeof scope?.orgId !== 'string' || scope.orgId.length === 0) {
      throw new Error('a reconciliation must name a tenant scope')
    }
    return scope.orgId
  }

  /** The clock. */
  private now(): Date {
    return this.options.now?.() ?? new Date()
  }

  /** A request id for an audit entry. */
  private requestId(): string {
    return this.options.requestId?.() ?? globalThis.crypto.randomUUID()
  }

  /**
   * Reconcile one month against the provider's invoice.
   *
   * Idempotent per `(period, invoice)`. A run may set the freeze; it never
   * clears one — that is {@link accept}.
   * @param scope - the organization.
   * @param input - the month, the invoice, and the actor.
   * @returns the persisted run, the current hold, and the job's verdict.
   */
  async run(scope: TenantScope, input: ReconcileInput): Promise<ReconcileReport> {
    const orgId = this.requireOrg(scope)
    const timezone = input.timezone ?? await this.options.usage.budgetTimezone(scope)
    const threshold = input.threshold ?? DEFAULT_DRIFT_THRESHOLD
    const { from, to } = periodWindow(input.period)
    await this.migrate()

    const rows = await this.options.usage.usageRecords(scope, from, to)
    const result = reconcileInvoice(rows, input.invoice, { period: input.period, timezone, threshold })
    const runId = reconciliationRunId(input.period, timezone, threshold, input.invoice)
    const at = this.now().toISOString()

    const existing = await this.getRun(orgId, input.period, runId)
    const run: ReconciliationRun = {
      orgId,
      period: input.period,
      runId,
      actor: input.actor,
      firstRanAt: existing?.firstRanAt ?? at,
      ranAt: at,
      runs: existing === undefined ? 1 : existing.runs + 1,
      freeze: result.freeze,
      result,
    }

    await this.database.run(
      rewritePlaceholders(
        `INSERT INTO invoice_reconciliation (org_id, period, run_id, actor, first_ran_at, ran_at, runs, frozen, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (org_id, period, run_id) DO UPDATE
           SET actor = excluded.actor,
               ran_at = excluded.ran_at,
               runs = excluded.runs,
               frozen = excluded.frozen,
               payload = excluded.payload`,
        this.database.dialect,
      ),
      [orgId, run.period, run.runId, run.actor, run.firstRanAt, run.ranAt, run.runs, run.freeze ? 1 : 0, JSON.stringify(run)],
    )

    const current = await this.freeze(scope)
    if (run.freeze) {
      return {
        run,
        freeze: await this.raiseFreeze(scope, run, input.actor, at),
        outcome: 'drift',
        first: existing === undefined,
      }
    }
    return {
      run,
      freeze: current,
      outcome: result.unpricedRequests > 0 ? 'incomplete' : 'reconciled',
      first: existing === undefined,
    }
  }

  /**
   * Raise the freeze, unless this invoice already raised it.
   *
   * Replaying the same drifting invoice is a no-op: the hold is already in
   * place and the trail already names the run, so a nightly cron does not
   * flood the audit log.
   */
  private async raiseFreeze(
    scope: TenantScope,
    run: ReconciliationRun,
    actor: string,
    at: string,
  ): Promise<PriceFreeze> {
    const orgId = this.requireOrg(scope)
    const current = await this.freeze(scope)
    if (current.frozen && current.runId === run.runId) return current

    await this.database.run(
      rewritePlaceholders(
        `INSERT INTO price_freeze
           (org_id, frozen, reason, period, run_id, drift, frozen_at, frozen_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (org_id) DO UPDATE
           SET frozen = excluded.frozen,
               reason = excluded.reason,
               period = excluded.period,
               run_id = excluded.run_id,
               drift = excluded.drift,
               frozen_at = excluded.frozen_at,
               frozen_by = excluded.frozen_by,
               cleared_at = NULL,
               cleared_by = NULL,
               cleared_reason = NULL,
               updated_at = excluded.updated_at`,
        this.database.dialect,
      ),
      [orgId, 1, 'drift', run.period, run.runId, String(run.result.drift), at, actor, at],
    )

    await this.options.audit.append({
      orgId,
      requestId: this.requestId(),
      actor,
      action: 'reconcile.freeze',
      target: run.period,
      scope: scopePath({ orgId }),
      outcome: 'deny',
      at,
      payload: JSON.stringify({
        runId: run.runId,
        period: run.period,
        drift: run.result.drift,
        threshold: run.result.threshold,
        skus: run.result.skus.filter(entry => entry.exceeds),
        unpricedRequests: run.result.unpricedRequests,
      }),
    })

    return this.freeze(scope)
  }

  /**
   * Clear the freeze, with attribution.
   *
   * Idempotent: clearing an unfrozen organization changes nothing and appends
   * nothing, so an operator can run it twice after a timeout.
   * @param scope - the organization.
   * @param input - the actor and the note.
   * @returns whether this call cleared a hold, and the hold afterwards.
   */
  async accept(
    scope: TenantScope,
    input: AcceptInput,
  ): Promise<{ readonly changed: boolean; readonly freeze: PriceFreeze }> {
    const orgId = this.requireOrg(scope)
    await this.migrate()
    if (input.actor.trim().length === 0) throw new Error('clearing a price freeze needs an actor')
    const current = await this.freeze(scope)
    if (!current.frozen) return { changed: false, freeze: current }

    const at = this.now().toISOString()
    await this.database.run(
      rewritePlaceholders(
        'UPDATE price_freeze SET frozen = 0, cleared_at = ?, cleared_by = ?, cleared_reason = ?, updated_at = ? WHERE org_id = ?',
        this.database.dialect,
      ),
      [at, input.actor, input.reason ?? null, at, orgId],
    )
    await this.options.audit.append({
      orgId,
      requestId: this.requestId(),
      actor: input.actor,
      action: 'reconcile.accept',
      target: current.period ?? '',
      scope: scopePath({ orgId }),
      outcome: 'allow',
      at,
      payload: JSON.stringify({
        runId: current.runId,
        period: current.period,
        drift: current.drift,
        frozenAt: current.frozenAt,
        frozenBy: current.frozenBy,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }),
    })
    return { changed: true, freeze: await this.freeze(scope) }
  }

  /**
   * Read the organization's price-write hold.
   * @param scope - the organization.
   * @returns the hold; unfrozen when none is recorded.
   */
  async freeze(scope: TenantScope): Promise<PriceFreeze> {
    const orgId = this.requireOrg(scope)
    await this.migrate()
    const row = await this.database.get<FreezeRow>(
      rewritePlaceholders('SELECT * FROM price_freeze WHERE org_id = ?', this.database.dialect),
      [orgId],
    )
    if (row === undefined) return { frozen: false }
    const drift = asOptionalNumber(row.drift)
    return {
      frozen: asNumber(row.frozen) === 1,
      ...(row.reason === null ? {} : { reason: row.reason as FreezeReason }),
      ...(row.period === null ? {} : { period: row.period }),
      ...(row.run_id === null ? {} : { runId: row.run_id }),
      ...(drift === undefined ? {} : { drift }),
      ...(row.frozen_at === null ? {} : { frozenAt: row.frozen_at }),
      ...(row.frozen_by === null ? {} : { frozenBy: row.frozen_by }),
      ...(row.cleared_at === null ? {} : { clearedAt: row.cleared_at }),
      ...(row.cleared_by === null ? {} : { clearedBy: row.cleared_by }),
      ...(row.cleared_reason === null ? {} : { clearedReason: row.cleared_reason }),
    }
  }

  /**
   * Read the newest run of a month, or of the organization.
   * @param scope - the organization.
   * @param period - the month; omit for the newest run overall.
   * @returns the run, when there is one.
   */
  async latest(scope: TenantScope, period?: string): Promise<ReconciliationRun | undefined> {
    const orgId = this.requireOrg(scope)
    await this.migrate()
    const rows = await this.database.all<RunRow>(
      rewritePlaceholders(
        `SELECT * FROM invoice_reconciliation WHERE org_id = ?${period === undefined ? '' : ' AND period = ?'}
          ORDER BY ran_at DESC, period DESC, run_id DESC LIMIT 1`,
        this.database.dialect,
      ),
      period === undefined ? [orgId] : [orgId, period],
    )
    const row = rows[0]
    return row === undefined ? undefined : this.toRun(row)
  }

  /** Read one run by its key, when it exists. */
  private async getRun(orgId: string, period: string, runId: string): Promise<ReconciliationRun | undefined> {
    const row = await this.database.get<RunRow>(
      rewritePlaceholders(
        'SELECT * FROM invoice_reconciliation WHERE org_id = ? AND period = ? AND run_id = ?',
        this.database.dialect,
      ),
      [orgId, period, runId],
    )
    return row === undefined ? undefined : this.toRun(row)
  }

  /** Rehydrate a stored run. */
  private toRun(row: RunRow): ReconciliationRun {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) as ReconciliationRun : row.payload
    return {
      ...payload,
      // The columns are the source of truth for the mutable counters; the
      // payload carries the comparison.
      orgId: row.org_id,
      period: row.period,
      runId: row.run_id,
      actor: row.actor,
      firstRanAt: row.first_ran_at,
      ranAt: row.ran_at,
      runs: asNumber(row.runs),
      freeze: asNumber(row.frozen) === 1,
    }
  }
}
