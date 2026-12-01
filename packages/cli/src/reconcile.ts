// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs control reconcile` — the nightly invoice reconciliation.
 *
 * The tree has no job runner and inventing one is not this ticket, so the job
 * is an idempotent command a cron entry or a systemd timer runs:
 *
 * ```console
 * $ aifudogs control reconcile --period 2026-10 --invoice invoice.json --json
 * ```
 *
 * It is idempotent per `(period, invoice)`: replaying the same invoice updates
 * the same run and exits with the same code. The exit code is the monitoring
 * contract: `0` reconciled and price writes open, `3` the month did not
 * reconcile **or** the organization's price writes are on hold (this run or an
 * earlier one — the hold is sticky until a human accepts it), `1` an error, and
 * `2` a malformed invocation (the CLI's existing usage-error code).
 *
 * It talks to the control plane's database, not its HTTP API, because the job
 * must run whether or not the listener is up; the freeze it writes is read by
 * the running control plane on the next catalog report.
 */

import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ControlPlaneStore, InvoiceReconciler, reconciliationReportJson, SqliteAdminAudit, SqliteDatabase } from '@aifudogs/gateway-control'
import type { PriceFreeze, ReconciliationRun } from '@aifudogs/gateway-control'
import type { InvoiceLine } from '@aifudogs/gateway-chargeback'
import { t } from '@aifudogs/gateway-i18n'
import { UsageError } from './args.ts'
import { isRecord } from './record.ts'
import { printJson } from './output.ts'
import type { CliConfig } from './config.ts'
import { controlConnectionOf } from './control.ts'
import type { ControlCommand } from './control.ts'

/** The reconcile command's shape. */
export type ReconcileCommand = Extract<ControlCommand, { sub: 'reconcile' }>

/**
 * The control-plane database the job opens.
 *
 * Delegates to the same resolver `control serve` and `keys` use, so the job
 * cannot reconcile a database nobody reads.
 * @param config - the loaded config.
 * @returns the absolute database path.
 */
export function controlDatabasePath(config: CliConfig): string {
  return controlConnectionOf(config).database
}

/** The default actor for an unattended run. */
function defaultActor(): string {
  return process.env.AIFUDOGS_ACTOR ?? process.env.USER ?? process.env.USERNAME ?? 'reconcile-job'
}

/**
 * An invoice document.
 *
 * The file is the provider's outside truth, in the gateway's own unit: integer
 * micros per SKU, in the line's currency (USD when absent). It is deliberately
 * not a floating-point amount — a float would put a rounding error into the
 * drift the threshold is measured against. A line naming another currency is
 * carried through so the comparison can refuse it without a rate.
 */
interface InvoiceDocument {
  /** The lines, in the gateway's unit. */
  readonly lines: readonly InvoiceLine[]
  /** The month the invoice is for, when the document names one. */
  readonly period?: string
}

/**
 * Read an invoice file.
 * @param path - the file.
 * @returns the lines, and the month when the document names one.
 * @throws {UsageError} when the file is missing, malformed, or not an invoice.
 */
async function readInvoice(path: string): Promise<InvoiceDocument> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    throw new UsageError(t('cli.reconcile.invoiceUnreadable', { path }), 'aifudogs control reconcile --help')
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    throw new UsageError(t('cli.reconcile.invoiceInvalidJson', { path }), 'aifudogs control reconcile --help')
  }
  const named = isRecord(document) ? document.period : undefined
  if (named !== undefined && (typeof named !== 'string' || !/^\d{4}-\d{2}$/.test(named))) {
    throw new UsageError(t('cli.reconcile.badPeriod', { period: String(named) }), 'aifudogs control reconcile --help')
  }
  const lines = Array.isArray(document)
    ? document
    : isRecord(document) && Array.isArray(document.lines)
      ? document.lines
      : undefined
  if (lines === undefined) {
    throw new UsageError(t('cli.reconcile.invoiceShape'), 'aifudogs control reconcile --help')
  }
  const parsed = lines.map((line, index) => {
    const entry = line as { skuId?: unknown; costMicros?: unknown; currency?: unknown }
    if (typeof entry.skuId !== 'string' || entry.skuId.length === 0) {
      throw new UsageError(t('cli.reconcile.invoiceLine', { line: index + 1 }), 'aifudogs control reconcile --help')
    }
    if (typeof entry.costMicros !== 'number' || !Number.isSafeInteger(entry.costMicros) || entry.costMicros < 0) {
      throw new UsageError(t('cli.reconcile.invoiceLine', { line: index + 1 }), 'aifudogs control reconcile --help')
    }
    const currency: 'USD' | 'CNY' | undefined =
      entry.currency === 'USD' || entry.currency === 'CNY' ? entry.currency : undefined
    if (entry.currency !== undefined && currency === undefined) {
      throw new UsageError(t('cli.reconcile.invoiceLine', { line: index + 1 }), 'aifudogs control reconcile --help')
    }
    return {
      skuId: entry.skuId,
      costMicros: entry.costMicros,
      ...(currency === undefined ? {} : { currency }),
    }
  })
  return { lines: parsed, ...(typeof named === 'string' ? { period: named } : {}) }
}

/** The freeze's `frozen` state, as the human output renders it. */
function describeFreeze(freeze: PriceFreeze): string {
  if (!freeze.frozen) return t('cli.reconcile.unfrozen')
  const drift = freeze.drift === undefined ? '' : `, ${(freeze.drift * 100).toFixed(2)}%`
  return t('cli.reconcile.frozen', {
    period: freeze.period ?? '',
    drift,
    actor: freeze.frozenBy ?? '',
    at: freeze.frozenAt ?? '',
  })
}

/** Print a run as the operator reads it. */
function printReport(report: Awaited<ReturnType<InvoiceReconciler['run']>>): void {
  const { run, freeze, outcome } = report
  console.log(t('cli.reconcile.header', {
    period: run.period,
    lines: String(run.result.skus.length),
  }))
  console.log(t('cli.reconcile.drift', {
    drift: (run.result.drift * 100).toFixed(4),
    threshold: (run.result.threshold * 100).toFixed(2),
  }))
  console.log(t('cli.reconcile.outcome', { outcome }))
  if (run.result.unpricedRequests > 0) {
    console.log(t('cli.reconcile.incomplete', { count: String(run.result.unpricedRequests) }))
  }
  for (const sku of run.result.skus.filter(entry => entry.exceeds)) {
    console.log(t('cli.reconcile.sku', {
      sku: sku.skuId,
      drift: (sku.drift * 100).toFixed(4),
      gateway: String(sku.gatewayMicros),
      invoice: String(sku.invoiceMicros),
    }))
  }
  console.log(`  ${describeFreeze(freeze)}`)
  console.log(t('cli.reconcile.runs', { runs: String(run.runs), runId: run.runId }))
}

/** Print the freeze and the newest run for `--status`. */
function printStatus(freeze: PriceFreeze, run: ReconciliationRun | undefined): void {
  console.log(`  ${describeFreeze(freeze)}`)
  if (run === undefined) {
    console.log(t('cli.reconcile.noRun'))
    return
  }
  console.log(t('cli.reconcile.statusRun', {
    period: run.period,
    drift: (run.result.drift * 100).toFixed(4),
    threshold: (run.result.threshold * 100).toFixed(2),
    at: run.ranAt,
  }))
}

/**
 * Run `control reconcile`.
 * @param command - the parsed command.
 * @param config - the loaded config.
 * @returns the process exit code.
 * @throws {UsageError} on a malformed invocation.
 */
export async function runControlReconcile(command: ReconcileCommand, config: CliConfig): Promise<number> {
  const orgId = controlConnectionOf(config, { org: command.org }).org
  const databasePath = controlDatabasePath(config)
  // `node:sqlite` will not create a parent directory; the job may run before
  // the control plane ever started on this host.
  mkdirSync(dirname(databasePath), { recursive: true })

  const database = new SqliteDatabase(databasePath)
  try {
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    const audit = new SqliteAdminAudit(database)
    const reconciler = new InvoiceReconciler(database, { usage: store, audit })
    const scope = { orgId }

    if (command.status) {
      const freeze = await reconciler.freeze(scope)
      const run = await reconciler.latest(scope, command.period)
      if (command.json) {
        printJson({ orgId, period: command.period ?? null, freeze, run: run ?? null })
      } else {
        printStatus(freeze, run)
      }
      return freeze.frozen ? 3 : 0
    }

    if (command.accept) {
      const actor = command.actor ?? process.env.AIFUDOGS_ACTOR
      if (actor === undefined || actor.trim().length === 0) {
        throw new UsageError(t('cli.reconcile.acceptNeedsActor'), 'aifudogs control reconcile --accept --actor name')
      }
      const result = await reconciler.accept(scope, {
        actor,
        ...(command.reason === undefined ? {} : { reason: command.reason }),
      })
      if (command.json) {
        printJson({ orgId, accepted: result.changed, freeze: result.freeze })
      } else {
        console.log(result.changed ? t('cli.reconcile.accepted', { actor }) : t('cli.reconcile.notFrozen'))
      }
      return 0
    }

    if (command.invoice === undefined) {
      throw new UsageError(t('cli.reconcile.needsInvoice'), 'aifudogs control reconcile --period 2026-10 --invoice invoice.json')
    }
    const invoice = await readInvoice(command.invoice)
    // The period may come from the command or from the invoice document, but
    // never from a disagreement between them: reconciling October's rows
    // against September's invoice is the one mistake that would make the
    // drift meaningless.
    if (command.period !== undefined && invoice.period !== undefined && invoice.period !== command.period) {
      throw new UsageError(
        t('cli.reconcile.periodMismatch', { requested: command.period, invoice: invoice.period }),
        'aifudogs control reconcile --invoice invoice.json',
      )
    }
    const period = command.period ?? invoice.period
    if (period === undefined) {
      throw new UsageError(t('cli.reconcile.needsPeriod'), 'aifudogs control reconcile --period 2026-10 --invoice invoice.json')
    }
    const report = await reconciler.run(scope, {
      period,
      invoice: invoice.lines,
      actor: command.actor ?? defaultActor(),
      ...(command.timezone === undefined ? {} : { timezone: command.timezone }),
      ...(command.threshold === undefined ? {} : { threshold: command.threshold }),
    })

    if (command.json) {
      printJson(reconciliationReportJson(report))
    } else {
      printReport(report)
    }
    // A hold that is still in place is a non-zero exit even when this invoice
    // reconciles: the job is the only thing that will tell an operator about a
    // freeze nobody cleared.
    return report.outcome === 'reconciled' && !report.freeze.frozen ? 0 : 3
  } finally {
    await database.close()
  }
}
