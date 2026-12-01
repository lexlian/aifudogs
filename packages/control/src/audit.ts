// SPDX-License-Identifier: Apache-2.0
/**
 * The admin audit trail.
 *
 * Every recorded action carries the **actor** (who acted) and the **target**
 * (what they acted on), so a team admin's changes are attributable to the team
 * admin and not to "the team". Mutations, denials and errors are always
 * recorded; routine successful reads are filtered by
 * {@link ControlPlaneApiOptions.auditReads} because a console's polling reads
 * otherwise dominate the table (the default keeps audit/SCIM reads; reading
 * one's own session is not security evidence).
 * The trail is append-only: a row is written, never updated, and the actor
 * cannot edit their own history. Retention is an explicit, attributed
 * `aifudogs control audit-prune` operation, not a silent background delete.
 *
 * The trail is tenant-scoped like everything else: a query names the tenant,
 * and a delegation's actions are visible only under that tenant.
 */

import { rewritePlaceholders } from './sql.ts'
import type { SqlDatabase } from './sql.ts'
import type { TenantScope } from './store.ts'

/** The filters an audit query accepts. */
export interface AuditQueryOptions {
  readonly actor?: string
  readonly target?: string
  readonly since?: string
  readonly limit?: number
  /** Exact action, e.g. `audit:verify:audit`. */
  readonly action?: string
}

/** One admin-audit entry. */
export interface AuditEntry {
  /** The monotonic sequence. */
  readonly seq: number
  /** The tenant. */
  readonly orgId: string
  /** The request id that produced the entry. */
  readonly requestId: string
  /** The actor — the principal who performed the action. */
  readonly actor: string
  /** The action, e.g. `delegation.create`. */
  readonly action: string
  /** The target — what the action was performed on. */
  readonly target: string
  /**
   * The scope the actor exercised, as a scope path (`acme/eng`).
   *
   * The actor's *position* is not the same thing as the authority it used: a
   * delegation over a department is what made the action possible, and the
   * trail records that, not the caller's place in the org tree.
   */
  readonly scope: string
  /** The outcome. */
  readonly outcome: 'allow' | 'deny' | 'error'
  /** When the action happened. */
  readonly at: string
  /** The record's detail, as JSON. */
  readonly payload: string
}

/** A new entry, before its sequence is assigned. */
export type NewAuditEntry = Omit<AuditEntry, 'seq'>

/** The audit index a query runs against. */
export interface AdminAudit {
  /**
   * Append one entry.
   * @param entry - the entry.
   */
  append(entry: NewAuditEntry): Promise<void>
  /**
   * Query the entries of one tenant.
   * @param scope - the tenant.
   * @param options - the query options.
   * @returns the entries, newest first.
   */
  query(
    scope: TenantScope,
    options?: AuditQueryOptions,
  ): Promise<AuditEntry[]>
  /**
   * Count a tenant's entries.
   * @param scope - the tenant.
   * @returns the count.
   */
  count(scope: TenantScope): Promise<number>
}

/** The admin audit, over the control plane's store. */
export class SqliteAdminAudit implements AdminAudit {
  private readonly database: SqlDatabase

  constructor(database: SqlDatabase) {
    this.database = database
  }

  /** Require a tenant scope. */
  private requireOrg(scope: TenantScope): string {
    if (typeof scope?.orgId !== 'string' || scope.orgId.length === 0) {
      throw new Error('an audit query must name a tenant scope')
    }
    return scope.orgId
  }

  async append(entry: NewAuditEntry): Promise<void> {
    await this.database.run(
      rewritePlaceholders(
        'INSERT INTO admin_audit (org_id, request_id, actor, action, target, scope, outcome, at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        this.database.dialect,
      ),
      [entry.orgId, entry.requestId, entry.actor, entry.action, entry.target, entry.scope, entry.outcome, entry.at, entry.payload],
    )
  }

  async query(
    scope: TenantScope,
    options: AuditQueryOptions = {},
  ): Promise<AuditEntry[]> {
    const orgId = this.requireOrg(scope)
    const conditions = ['org_id = ?']
    const params: unknown[] = [orgId]
    if (options.actor !== undefined) {
      conditions.push('actor = ?')
      params.push(options.actor)
    }
    if (options.target !== undefined) {
      conditions.push('target = ?')
      params.push(options.target)
    }
    if (options.since !== undefined) {
      conditions.push('at >= ?')
      params.push(options.since)
    }
    if (options.action !== undefined) {
      conditions.push('action = ?')
      params.push(options.action)
    }
    const limit = options.limit ?? 100
    const sql = `SELECT seq, org_id AS orgId, request_id AS requestId, actor, action, target, scope, outcome, at, payload
      FROM admin_audit WHERE ${conditions.join(' AND ')} ORDER BY seq DESC LIMIT ${limit}`
    return this.database.all<AuditEntry>(rewritePlaceholders(sql, this.database.dialect), params)
  }

  async count(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    const row = await this.database.get<{ count: number }>(
      rewritePlaceholders('SELECT COUNT(*) AS count FROM admin_audit WHERE org_id = ?', this.database.dialect),
      [orgId],
    )
    return row?.count ?? 0
  }
}
