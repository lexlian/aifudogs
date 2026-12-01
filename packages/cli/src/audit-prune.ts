// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs control audit-prune` — operator-driven retention of the control
 * plane's admin audit trail.
 *
 * ```console
 * $ aifudogs control audit-prune --before 2026-11-17T04:00:00.000Z --actor ops --json
 * ```
 *
 * It talks to the control plane's database, not its HTTP API, so it runs
 * whether or not the listener is up — the same seam `control reconcile` uses.
 * Deletion is an explicit, attributed, audited act: the rows are removed in
 * one `BEGIN IMMEDIATE` transaction together with the `audit:prune` entry that
 * names the operator and the number of rows removed. Replaying the same cutoff
 * deletes 0 rows and is not an error.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { scopePath } from '@aifudogs/gateway-core'
import { ControlPlaneStore, SqliteAdminAudit, SqliteDatabase } from '@aifudogs/gateway-control'
import { t } from '@aifudogs/gateway-i18n'
import { isIsoTimestamp, UsageError } from './args.ts'
import { printJson } from './output.ts'
import type { CliConfig } from './config.ts'
import { controlConnectionOf } from './control.ts'
import type { ControlCommand } from './control.ts'
import { controlDatabasePath } from './reconcile.ts'

/** The prune command's shape. */
export type AuditPruneCommand = Extract<ControlCommand, { sub: 'audit-prune' }>

/** Next step a human can copy when the invocation is malformed. */
const NEXT = 'aifudogs control audit-prune --before 2026-11-17T04:00:00.000Z'

/** The machine-readable result. */
export interface AuditPruneReport {
  readonly orgId: string
  /** The cutoff exactly as the operator spelled it. */
  readonly before: string
  /** The normalized UTC instant the database compared against. */
  readonly cutoff: string
  readonly actor: string
  readonly deleted: number
  readonly at: string
}

/**
 * Run `control audit-prune`.
 * @param command - the parsed command.
 * @param config - the loaded config.
 * @returns the process exit code (always 0 on a completed prune, including a
 *   replay that deletes nothing).
 * @throws {UsageError} when `--before` is missing or not an ISO timestamp.
 */
export async function runControlAuditPrune(command: AuditPruneCommand, config: CliConfig): Promise<number> {
  const before = command.before
  if (before === undefined || before.trim().length === 0) {
    throw new UsageError(t('cli.auditPrune.needsBefore'), NEXT)
  }
  if (!isIsoTimestamp(before)) {
    throw new UsageError(t('cli.auditPrune.badBefore', { before }), NEXT)
  }
  // `admin_audit.at` is stored as a UTC ISO string. Comparing the operator's
  // spelling directly would be lexicographic — `...:00.001Z` sorts before
  // `...:00Z`, and an offset spelling would not compare chronologically at
  // all. Normalize to the canonical form for the DELETE, but record the value
  // the operator actually typed as the audit entry's target.
  const cutoff = new Date(before).toISOString()
  const orgId = controlConnectionOf(config, { org: command.org }).org
  const actor = command.actor ?? 'cli'
  const at = new Date().toISOString()
  const databasePath = controlDatabasePath(config)
  // `node:sqlite` will not create a parent directory; the job may run before
  // the control plane ever started on this host.
  mkdirSync(dirname(databasePath), { recursive: true })

  const database = new SqliteDatabase(databasePath)
  try {
    await ControlPlaneStore.migrate(database)
    const audit = new SqliteAdminAudit(database)
    const deleted = await (async (): Promise<number> => {
      await database.exec('BEGIN IMMEDIATE')
      try {
        const count = await database.run('DELETE FROM admin_audit WHERE at < ?', [cutoff])
        await audit.append({
          orgId,
          requestId: `audit-prune-${randomUUID()}`,
          actor,
          action: 'audit:prune',
          target: before,
          scope: scopePath({ orgId }),
          outcome: 'allow',
          at,
          payload: JSON.stringify({ deleted: count }),
        })
        await database.exec('COMMIT')
        return count
      } catch (error) {
        await database.exec('ROLLBACK')
        throw error
      }
    })()

    if (command.json) {
      const report: AuditPruneReport = { orgId, before, cutoff, actor, deleted, at }
      printJson(report)
    } else {
      console.log(t('cli.auditPrune.pruned', { count: String(deleted), before }))
    }
    return 0
  } finally {
    await database.close()
  }
}
