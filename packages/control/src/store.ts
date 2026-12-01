// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane's store.
 *
 * **Tenant scoping is structural, not advisory.** Every row in every table
 * carries an `org_id`, and every query the store runs names the tenant it
 * belongs to. A query without a tenant scope fails — the store refuses to
 * run it — so a tenant's data cannot leak into another tenant's result by a
 * forgotten predicate.
 *
 * The store is written once, against the SQL seam: the same methods run on
 * SQLite (the OSS tier) and on Postgres (the hosted tier, whose driver is
 * injected). The queries use `?` placeholders; the seam rewrites them for
 * the Postgres dialect.
 */

import { GatewayError, attributionBudgetTags, scopePath } from '@aifudogs/gateway-core'
import type { ConsoleRole } from './org.ts'
import type { SqlDatabase } from './sql.ts'
import { rewritePlaceholders } from './sql.ts'
import { renderSql } from './sql/render.ts'
import { addColumn, deleteTenantRow, informationSchemaColumns, tableInfo, tenantRowExists } from './sql/templates.ts'
import type { SqlStatementName } from './sql/generated.ts'
import { costOf, isPriced } from '@aifudogs/gateway-accounting'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import type { ChargebackStatement } from '@aifudogs/gateway-chargeback'
import { budgetTagList, normaliseEntitlementList } from '@aifudogs/gateway-identity'
import type { VirtualKeyRecord } from '@aifudogs/gateway-identity'
import { anchorAtFor, resolveTimezone, windowStart } from '@aifudogs/gateway-budget'
import { isValidTimeZone } from '@aifudogs/gateway-budget/src/window.ts'
import type { BudgetSnapshot } from '@aifudogs/gateway-budget'
import type {
  BudgetConsumptionEntry,
  BudgetTargetKind,
  BudgetUnit,
  BudgetWindowName,
  CreateBudgetExceptionInput,
  CreateBudgetLimitInput,
  CreateBudgetTagInput,
  CreateRateLimitInput,
  StoredBudgetException,
  StoredBudgetLimit,
  StoredRateLimit,
  UpdateBudgetLimitInput,
  UpdateRateLimitInput,
} from './budget.ts'
import {
  isBudgetTargetKind,
  isBudgetWindow,
} from './budget.ts'
import type {
  Application,
  CostCentre,
  CostCentreNode,
  CreateOrgUnitInput,
  DefineOrgUnitKindInput,
  Delegation,
  Department,
  OrgUnit,
  OrgUnitKind,
  OrgUnitRemoval,
  Organization,
  Project,
  Team,
  UpdateOrgUnitKindInput,
} from './org.ts'
import { CONSOLE_ROLES, isConsoleRole, OrgTreeError } from './org.ts'
import type { ScimSnapshot } from '@aifudogs/gateway-identity'
import { parseScopePath } from '@aifudogs/gateway-policy'
import type { AbacRule, RoleMappingSpec } from '@aifudogs/gateway-policy'
import { CatalogFrozenError, priceFingerprint, priceFreezeSchema } from './reconcile.ts'

/** The tenant a query runs under. */
export interface TenantScope {
  /** The organization. */
  readonly orgId: string
}

/** A query that names no tenant is refused. */
export class TenantScopeError extends Error {
  constructor() {
    super('a control-plane query must name a tenant scope')
    this.name = 'TenantScopeError'
  }
}

/** The identity of a newly created row. */
export interface CreatedRow {
  /** The row's id. */
  readonly id: string
}

// --- GatewayConfigBundle storage -----------------------

/** The lifecycle of a bundle version. Activated versions are never mutated; rollback is a new forward version. */
export type BundleVersionState = 'draft' | 'validated' | 'active' | 'superseded'

/** The active pointer's "nothing activated yet" token, so the first activate is still a CAS. */
export const NO_ACTIVE_BUNDLE_VERSION = 0

/** A persisted strict-version mode override. */
export interface BundlePublishModeRow {
  /** `true` keeps draft → activate; `false` auto-publishes. */
  readonly strict: boolean
  readonly updatedAt: string
  readonly updatedBy: string
}

/** The fields written when a bundle version is created. The store owns the monotonic `version`. */
export interface BundleVersionInput<TDocument = unknown> {
  /**
   * The version stamped inside the signed envelope.
   *
   * Compilation needs the number before the row exists, so the caller passes
   * the same version it signed. The version is unique per tenant; a second
   * writer reusing it fails the primary key instead of silently storing a
   * document whose envelope names a different version.
   */
  readonly version?: number
  /** The compatibility gate from the envelope. */
  readonly formatVersion: number
  /** The envelope's content-addressed generation. */
  readonly generation: string
  /** The signed envelope (or any document the caller wants to persist). */
  readonly document: TDocument
  /** The per-section digests, keyed by section name. */
  readonly sectionDigests: Readonly<Record<string, string>>
  /** Initial lifecycle state; defaults to `draft`. */
  readonly state?: BundleVersionState
  /** The earlier version a rollback was derived from. */
  readonly derivedFrom?: number
  /** The principal that authored the version. */
  readonly authoredBy?: string
  /** The principal that confirmed it. */
  readonly confirmedBy?: string
  /** The operator's reason, shown in history and the audit trail. */
  readonly reason?: string
  /** The shared validator's diagnostics. */
  readonly validation?: unknown
  /** The artifact interlock references, resolved again at activation. */
  readonly artifactDependencies: readonly unknown[]
  /** `ed25519:<base64>` from the envelope. */
  readonly signature: string
  /** The signing key identity. */
  readonly kid: string
}

/** A stored bundle version, with its JSON columns round-tripped. */
export interface StoredBundleVersion<TDocument = unknown> {
  readonly orgId: string
  readonly version: number
  readonly formatVersion: number
  readonly generation: string
  readonly document: TDocument
  readonly sectionDigests: Record<string, string>
  readonly state: BundleVersionState
  readonly derivedFrom?: number
  readonly authoredBy?: string
  readonly confirmedBy?: string
  readonly reason?: string
  readonly validation?: unknown
  readonly artifactDependencies: unknown[]
  readonly signature: string
  readonly kid: string
  readonly createdAt: string
  readonly activatedAt?: string
}

/** One approval on a version. A principal may approve a version at most once. */
export interface BundleApproval {
  readonly orgId: string
  readonly version: number
  readonly principalId: string
  readonly role: string
  readonly reason?: string
  readonly at: string
}

/** Input for {@link ControlPlaneStore.addBundleApproval}. */
export interface BundleApprovalInput {
  readonly principalId: string
  readonly role: string
  readonly reason?: string
  readonly at?: string
}

/** A data plane's last report about the bundle it has installed. */
export interface BundleInstanceRow {
  readonly orgId: string
  readonly instanceId: string
  readonly appliedVersion?: number
  readonly pendingSections: string[]
  readonly lastError?: string
  readonly restartedAt?: string
  readonly reportedAt: string
}

/** Input for {@link ControlPlaneStore.recordBundleInstance}. */
export interface BundleInstanceInput {
  readonly instanceId: string
  readonly appliedVersion?: number
  readonly pendingSections: readonly string[]
  readonly lastError?: string
  readonly restartedAt?: string
  readonly reportedAt?: string
}

/** A raw version row, before JSON columns are parsed and numbers normalized. */
interface BundleVersionRow {
  readonly orgId: string
  readonly version: number | string
  readonly formatVersion: number | string
  readonly generation: string
  readonly document: string | Record<string, unknown>
  readonly sectionDigests: string | Record<string, string>
  readonly state: string
  readonly derivedFrom: number | string | null
  readonly authoredBy: string | null
  readonly confirmedBy: string | null
  readonly reason: string | null
  readonly validation: string | Record<string, unknown> | null
  readonly artifactDependencies: string | unknown[]
  readonly signature: string
  readonly kid: string
  readonly createdAt: string
  readonly activatedAt: string | null
}

/** Normalize a possibly-null numeric column. */
function bundleOptionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value)
}

/** Normalize a possibly-null text column. */
function bundleOptionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

/** Parse a JSON column that may already be an object on a JSONB dialect. */
function bundleJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'string') return value as T
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

/** Map a raw version row into the store's typed shape. */
function mapBundleVersion<TDocument>(row: BundleVersionRow): StoredBundleVersion<TDocument> {
  const derivedFrom = bundleOptionalNumber(row.derivedFrom)
  const authoredBy = bundleOptionalString(row.authoredBy)
  const confirmedBy = bundleOptionalString(row.confirmedBy)
  const reason = bundleOptionalString(row.reason)
  const activatedAt = bundleOptionalString(row.activatedAt)
  return {
    orgId: String(row.orgId),
    version: Number(row.version),
    formatVersion: Number(row.formatVersion),
    generation: String(row.generation),
    document: bundleJson<TDocument>(row.document, {} as TDocument),
    sectionDigests: bundleJson<Record<string, string>>(row.sectionDigests, {}),
    state: row.state as BundleVersionState,
    ...(derivedFrom === undefined ? {} : { derivedFrom }),
    ...(authoredBy === undefined ? {} : { authoredBy }),
    ...(confirmedBy === undefined ? {} : { confirmedBy }),
    ...(reason === undefined ? {} : { reason }),
    ...(row.validation === null ? {} : { validation: bundleJson<unknown>(row.validation, null) }),
    artifactDependencies: bundleJson<unknown[]>(row.artifactDependencies, []),
    signature: String(row.signature),
    kid: String(row.kid),
    createdAt: String(row.createdAt),
    ...(activatedAt === undefined ? {} : { activatedAt }),
  }
}

/**
 * The five fixed windows the telemetry and actual-spend reads share.
 *
 * The ids are the console's `TelemetryPeriod`; the durations are the data
 * plane's own seconds, so a "1h" spend read and a "1h" trend line cover the
 * same span.
 */
export const SPEND_WINDOWS = {
  '1m': 60_000,
  '5m': 300_000,
  '1h': 3_600_000,
  '1d': 86_400_000,
  '1w': 604_800_000,
} as const

/** One spend-window id. */
export type SpendWindow = keyof typeof SPEND_WINDOWS

/** Whether a string names one of the five spend windows. */
export function isSpendWindow(value: unknown): value is SpendWindow {
  return typeof value === 'string' && Object.hasOwn(SPEND_WINDOWS, value)
}

/** One dimension row of the actual-spend breakdown. */
export interface SpendBreakdownRow {
  /** The internal id; never the primary display value. */
  readonly id: string
  /** The live display name, falling back to the id. */
  readonly name: string
  /** A name-only, root-inclusive org path; absent when not resolvable. */
  readonly path?: string
  readonly requests: number
  readonly costMicros: number
  readonly inputTokens: number
  readonly outputTokens: number
  /**
   * How many settled rows in this bucket had no price. Present only when the
   * bucket contains such a row: a priced row is never given a fabricated zero
   * and an honest zero price is never called unpriced.
   */
  readonly unpricedRequests?: number
  /** Why the rows in this bucket were unpriced, with one count per reason. */
  readonly unpricedReasons?: readonly { readonly reason: string; readonly requests: number }[]
}

/** Actual spending over one fixed window, by four independent dimensions. */
export interface SpendBreakdown {
  readonly window: SpendWindow
  /** The injected clock's instant at evaluation. */
  readonly computedAt: string
  readonly orgUnits: readonly SpendBreakdownRow[]
  readonly budgetTags: readonly SpendBreakdownRow[]
  readonly apiKeys: readonly SpendBreakdownRow[]
  readonly models: readonly SpendBreakdownRow[]
  /**
   * The unpriced settled rows in the window, named rather than silently billed
   * as zero. Absent when every row in the window was priced.
   */
  readonly unpriced?: {
    readonly requests: number
    readonly reasons: readonly { readonly reason: string; readonly requests: number }[]
  }
}

/** The price-write hold row (`reconcile.ts` owns the table). */
interface PriceFreezeRow {
  readonly frozen: number | string
  readonly reason: string | null
  readonly period: string | null
  readonly run_id: string | null
  readonly drift: string | null
}

/** The input to a team creation. */
export interface CreateTeamInput {
  readonly id?: string
  readonly departmentId: string
  readonly name: string
}

/** The input to a project creation. */
export interface CreateProjectInput {
  readonly id?: string
  readonly departmentId: string
  readonly teamId: string
  readonly name: string
}

/** The input to an application creation. */
export interface CreateApplicationInput {
  readonly id?: string
  readonly departmentId: string
  readonly teamId: string
  readonly projectId: string
  readonly name: string
}

/** The input to a cost-centre creation. */
export interface CreateCostCentreInput {
  readonly id?: string
  readonly code: string
  readonly name: string
  readonly parentId?: string
}

/** A stored role mapping (D-role-mapping). */
export interface RoleMappingRecord {
  /** The row's id. */
  readonly id: string
  /** The tenant. */
  readonly orgId: string
  /** The role the IdP, key, or directory asserts. */
  readonly externalRole: string
  /** The gateway role the asserted role becomes. */
  readonly gatewayRole: string
  /** The scope path the mapping covers. */
  readonly scope: string
}

/** A principal's lifecycle state (D-offboarding), independent of its roles. */
export interface PrincipalStatusRecord {
  /** The tenant. */
  readonly orgId: string
  /** The principal whose lifecycle this row records. */
  readonly principalId: string
  /** Whether the principal may authenticate. */
  readonly status: 'active' | 'revoked'
  /** When the principal was revoked, when it was. */
  readonly revokedAt?: string
  /** Why the principal was revoked, when the caller supplied a reason. */
  readonly reason?: string
  /** Who wrote the status. */
  readonly updatedBy: string
  /** When the status last changed. */
  readonly updatedAt: string
}

/** The input to a principal-status write. */
export interface SetPrincipalStatusInput {
  readonly principalId: string
  readonly status: 'active' | 'revoked'
  readonly reason?: string
  readonly updatedBy: string
}

/** The input to a role-mapping creation. */
export interface CreateRoleMappingInput {
  /** The row's id; generated when omitted. */
  readonly id?: string
  /** The role the IdP, key, or directory asserts. */
  readonly externalRole: string
  /** The gateway role it maps to. */
  readonly gatewayRole: string
  /** The scope path the mapping covers; defaults to the organization. */
  readonly scope?: string
}

/**
 * Rebuild the delegations table when it predates D84.
 *
 * The old table carried a role name and three level columns; the new one
 * carries the one node whose subtree the grant covers. A column cannot be
 * dropped with `ALTER`, so the table is renamed, recreated, copied and the old
 * one dropped — inside one transaction, and only when the old shape is
 * present, so a second run is a no-op.
 *
 * The copy resolves the old scope to the deepest node it named: a delegation
 * over `dept/eng/platform` becomes a grant at `platform`, which is the
 * same subtree. A role-only grant becomes a grant at the organization root.
 * @param database - the database.
 */
async function rebuildDelegations(database: SqlDatabase): Promise<void> {
  const rows = database.dialect.name === 'sqlite'
    ? await database.all<Record<string, unknown>>(tableInfo('delegations'))
    : await database.all<Record<string, unknown>>(
      rewritePlaceholders(informationSchemaColumns(), database.dialect),
      ['delegations'],
    )
  const columns = rows.map(row => String(row.name ?? row.column_name ?? ''))
  if (columns.includes('scope_unit_id') || !columns.includes('role')) return
  await database.transaction(async () => {
    await database.exec(renderSql('org.rebuildDelegations.rename', database.dialect))
    await database.exec(schemaSql(database.dialect))
    await database.exec(renderSql('org.rebuildDelegations.copy', database.dialect))
    await database.exec(renderSql('org.rebuildDelegations.drop', database.dialect))
  })
}

/**
 * Split the single-row `price_catalog` into one `draft` and one `active` row.
 *
 * The legacy schema stored one row per org; the current one adds a `kind`
 * discriminator and a composite key. SQLite cannot drop a PRIMARY KEY with
 * `ALTER`, so this is a guarded rename/recreate/copy/drop in one transaction:
 * the legacy row becomes the draft, and a second run sees `kind` and is a
 * no-op.
 * @param database - the database.
 */
async function rebuildPriceCatalog(database: SqlDatabase): Promise<void> {
  const rows = database.dialect.name === 'sqlite'
    ? await database.all<Record<string, unknown>>(tableInfo('price_catalog'))
    : await database.all<Record<string, unknown>>(
      rewritePlaceholders(informationSchemaColumns(), database.dialect),
      ['price_catalog'],
    )
  const columns = rows.map(row => String(row.name ?? row.column_name ?? ''))
  if (columns.includes('kind')) return
  await database.transaction(async () => {
    await database.exec(renderSql('price.rebuildCatalog.rename', database.dialect))
    await database.exec(schemaSql(database.dialect))
    await database.exec(renderSql('price.rebuildCatalog.copy', database.dialect))
    await database.exec(renderSql('price.rebuildCatalog.drop', database.dialect))
  })
}

/**
 * Move legacy `capability = 'revoked'` rows to `principal_status`.
 *
 * Before D-offboarding had a principal status, the console wrote the user's
 * lifecycle into the delegation's role. That value is not a role and makes the
 * policy document uncompilable. The migration records the revoked principal
 * and normalizes the stored capability to the least-privilege real role. It
 * never deletes the delegation: the row remains for attribution and the audit
 * trail, and the revoked principal cannot authenticate anyway.
 * Idempotent: after the update, the source query returns no rows.
 * @param database - the database.
 */
async function migrateLegacyRevokedDelegations(database: SqlDatabase): Promise<void> {
  const rows = await database.all<{ orgId: string; principalId: string }>(
    renderSql('identity.listLegacyRevokedDelegations', database.dialect),
  )
  if (rows.length === 0) return
  const now = new Date().toISOString()
  await database.transaction(async () => {
    for (const row of rows) {
      await database.run(renderSql('identity.upsertPrincipalStatus', database.dialect), [
        row.orgId,
        row.principalId,
        'revoked',
        now,
        'migrated from the legacy delegation capability=revoked; role normalized to viewer',
        'migration',
        now,
      ])
    }
    for (const row of rows) {
      await database.run(renderSql('identity.normalizeLegacyRevokedDelegations', database.dialect), [row.orgId])
    }
  })
}

/**
 * Whether the `key_entitlement` projection already carries the v3 CHECK.
 *
 * `CREATE TABLE IF NOT EXISTS` cannot alter a CHECK, so the store inspects the
 * table's own DDL (SQLite) or its check constraint (Postgres). An unknown
 * answer — a database whose constraint list cannot be read — is treated as
 * "rebuild", because the rebuild preserves every row and is idempotent.
 * @param database - the database.
 * @returns `true` when the v3 kind is accepted, `false` when the v2 shape is
 * present, `undefined` when the shape cannot be determined.
 */
async function keyEntitlementKindIsCurrent(database: SqlDatabase): Promise<boolean | undefined> {
  if (database.dialect.name === 'sqlite') {
    const row = await database.get<{ sql: string | null }>(
      renderSql('identity.keyEntitlementTableSql', database.dialect),
    )
    if (row === undefined) return true
    const ddl = row.sql ?? ''
    return ddl.includes("'virtual_model'") && !ddl.includes("'group'")
  }
  const rows = await database.all<{ definition?: string | null }>(
    renderSql('identity.keyEntitlementConstraints', database.dialect),
    ['key_entitlement'],
  )
  const definition = rows
    .map(row => row.definition ?? '')
    .filter(entry => entry.length > 0)
    .join(' ')
  if (definition.length === 0) return undefined
  return definition.includes("'virtual_model'")
}

/**
 * Rebuild `key_entitlement` when it predates the v3 kind.
 *
 * The v2 projection spelled a virtual-model reference `'group'`; the CHECK is
 * part of the table, so the table is renamed, recreated with the v3 CHECK,
 * copied with `group` mapped to `virtual_model`, and the old table dropped —
 * inside one transaction, and only when the old shape is present, so a second
 * run is a no-op. The payload in `virtual_key` stays authoritative; the
 * `groups[]` → `virtualModels[]` rewrite is done on the payload's own
 * read/write path.
 * @param database - the database.
 */
async function rebuildKeyEntitlements(database: SqlDatabase): Promise<void> {
  const current = await keyEntitlementKindIsCurrent(database)
  if (current === true) return
  await database.transaction(async () => {
    await database.exec(renderSql('identity.rebuildKeyEntitlements.rename', database.dialect))
    await database.exec(renderSql('identity.rebuildKeyEntitlements.create', database.dialect))
    await database.exec(renderSql('identity.rebuildKeyEntitlements.copy', database.dialect))
    await database.exec(renderSql('identity.rebuildKeyEntitlements.drop', database.dialect))
    await database.exec(renderSql('identity.rebuildKeyEntitlements.index', database.dialect))
  })
}

/**
 * Read a stored key payload in the v3 shape.
 *
 * `groups[]` is the one-release alias of `virtualModels[]`; a payload written
 * by an older release is read as the v3 field, and `saveKeyRecord` writes only
 * the v3 field, so the two are never stored side by side.
 * @param record - the parsed payload.
 * @returns the record, with `virtualModels` and without `groups`.
 */
function migratedKeyRecord(record: VirtualKeyRecord): VirtualKeyRecord {
  if (record.groups === undefined) return record
  const virtualModels = record.virtualModels ?? record.groups
  const { groups: _groups, virtualModels: _virtualModels, ...rest } = record
  return {
    ...rest,
    ...(virtualModels.length > 0 ? { virtualModels } : {}),
  }
}

/** The canonical UUID shape used by immutable org-unit ids. */
const ORG_UNIT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Turn a materialized org path into a name-only display path.
 *
 * This is the store-side twin of the console's `displayPath()`: index 0 is the
 * organization root, the paired grammar is `<slug>/<id>/…` (a UUID or a known
 * short id), and every id is replaced by the live unit's name. Neither an id
 * nor a stale slug leaks into a label. A path that is not in the live tree is
 * not rendered at all.
 * @param path - the unit's materialized path.
 * @param names - the live unit names, keyed by id.
 * @returns the root-inclusive name path.
 */
function spendDisplayPath(path: string, names: ReadonlyMap<string, string>): string {
  const parts = path.split('/').filter(part => part.length > 0)
  if (parts.length === 0) return ''
  // The console recognizes the paired grammar by its UUID shape. Seed and
  // migrated trees can carry short ids in the same `<slug>/<id>` slots, so a
  // known id preceded by a non-id segment is the same grammar: the id is what
  // must be skipped, never the slug that names the node.
  const isPaired = (index: number): boolean => {
    const part = parts[index]
    if (part === undefined) return false
    if (ORG_UNIT_UUID.test(part)) return true
    return names.has(part) && !names.has(parts[index - 1] ?? '')
  }
  const paired = parts.some((_part, index) => index >= 2 && index % 2 === 0 && isPaired(index))
  if (!paired) {
    return parts
      .map((part, index) => (index === 0 ? part : names.get(part) ?? part))
      .join('/')
  }
  const display = [parts[0]!]
  for (let index = 1; index < parts.length; index += 2) {
    const slug = parts[index]!
    const uuid = parts[index + 1]
    display.push((uuid === undefined ? undefined : names.get(uuid))
      ?? names.get(slug)
      ?? slug)
  }
  return display.join('/')
}

/** Whether one materialized path is at or below a scope's root. */
function spendWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

/**
 * Rewrite every stored payload that still carries the `groups[]` alias.
 *
 * The projection migration is eager, so the payload rewrite is too: a v2 row
 * must not keep a field the v3 readers no longer write. The pass runs in one
 * transaction, touches only rows that carry the alias (a second run finds
 * none), and leaves `updated_at` alone — a storage migration is not a key
 * edit. A payload that does not parse is skipped: it is already broken, and
 * the reader surfaces it rather than the migration failing the control plane.
 * @param database - the database.
 */
async function rewriteLegacyKeyPayloads(database: SqlDatabase): Promise<void> {
  const rows = await database.all<{ orgId: string; id: string; payload: string | VirtualKeyRecord }>(
    renderSql('identity.listKeyPayloads', database.dialect),
  )
  const rewritten: Array<{ readonly orgId: string; readonly id: string; readonly payload: string }> = []
  for (const row of rows) {
    let record: VirtualKeyRecord
    try {
      record = typeof row.payload === 'string' ? JSON.parse(row.payload) as VirtualKeyRecord : row.payload
    } catch {
      continue
    }
    // A driver row with no payload is not a key (a fake/partial driver, or a
    // row another writer left half-built); leave it to the reader to surface.
    if (typeof record !== 'object' || record === null) continue
    if (record.groups === undefined) continue
    rewritten.push({ orgId: row.orgId, id: row.id, payload: JSON.stringify(migratedKeyRecord(record)) })
  }
  if (rewritten.length === 0) return
  const statement = renderSql('identity.saveKeyPayload', database.dialect)
  await database.transaction(async () => {
    for (const row of rewritten) {
      await database.run(statement, [row.payload, row.orgId, row.id])
    }
  })
}

/** The store's schema, in the dialect's own types. */
export function schemaSql(dialect: SqlDatabase['dialect']): string {
  return `\n${renderSql('schema.all', dialect)}\n${priceFreezeSchema(dialect)}\n`
}

/**
 * Add a column a table predates.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves an existing table alone, so a database
 * created by an older release keeps its old columns. The presence check is
 * dialect-specific; the `ALTER` itself is the same statement.
 * @param database - the database.
 * @param table - the table.
 * @param column - the column.
 * @param definition - the column's type and constraints.
 */
/**
 * Fill the usage ledger's byte-length column for rows written before it
 * existed. Bounded so a long-lived ledger does not block startup; the
 * measurement is the exact UTF-8 length of the stored serialization, never a
 * character count.
 */
async function backfillUsageBytes(database: SqlDatabase): Promise<void> {
  const select = renderSql('ledger.usageRowsWithoutBytes', database.dialect)
  const update = renderSql('ledger.setUsageBytes', database.dialect)
  for (;;) {
    const rows = await database.all<{ orgId: string; requestId: string; payload: string | object }>(select)
    if (rows.length === 0) return
    let changed = 0
    for (const row of rows) {
      if (typeof row.orgId !== 'string' || typeof row.requestId !== 'string' || row.payload === undefined || row.payload === null) continue
      const payload = typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload)
      changed += await database.run(update, [Buffer.byteLength(payload, 'utf8'), row.orgId, row.requestId])
    }
    if (changed === 0) return
  }
}

async function ensureColumn(
  database: SqlDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const rows = database.dialect.name === 'sqlite'
    ? await database.all<Record<string, unknown>>(tableInfo(table))
    : await database.all<Record<string, unknown>>(
      rewritePlaceholders(informationSchemaColumns(), database.dialect),
      [table],
    )
  const present = rows.some((row) => {
    const name = row.name ?? row.column_name
    return name === column
  })
  if (present) return
  await database.exec(addColumn(table, column, definition))
}

/** One seeded org-unit kind (D26). The segments are the legacy scope names. */
interface KindSeed {
  readonly kind: string
  readonly rank: number
  readonly parents: readonly string[]
  readonly segment: string
  readonly singletonPerParent: boolean
}

/**
 * The nine kinds the open tree ships (D80).
 *
 * The matrix is **data**: a tenant adds a kind through the admin API, not
 * through a migration. The legacy segments (`dept`, `team`, `project`, `app`)
 * are preserved so every grant path written before D26 still resolves.
 */
const SEEDED_KINDS: readonly KindSeed[] = [
  { kind: 'org', rank: 0, parents: [], segment: 'org', singletonPerParent: true },
  { kind: 'group', rank: 1, parents: ['org'], segment: 'group', singletonPerParent: false },
  { kind: 'subsidiary', rank: 2, parents: ['org', 'group'], segment: 'subsidiary', singletonPerParent: false },
  { kind: 'division', rank: 3, parents: ['org', 'group', 'subsidiary'], segment: 'division', singletonPerParent: false },
  { kind: 'department', rank: 4, parents: ['org', 'group', 'subsidiary', 'division'], segment: 'dept', singletonPerParent: false },
  { kind: 'team', rank: 5, parents: ['org', 'group', 'subsidiary', 'division', 'department'], segment: 'team', singletonPerParent: false },
  { kind: 'person', rank: 6, parents: ['org', 'group', 'subsidiary', 'division', 'department', 'team'], segment: 'person', singletonPerParent: false },
  { kind: 'project', rank: 7, parents: ['org', 'group', 'subsidiary', 'division', 'department', 'team'], segment: 'project', singletonPerParent: false },
  { kind: 'application', rank: 8, parents: ['org', 'group', 'subsidiary', 'division', 'department', 'team', 'project'], segment: 'app', singletonPerParent: false },
]

/**
 * The allowed-parent JSON the four kinds above used to be seeded with.
 *
 * These are the exact strings `JSON.stringify` produced for the old defaults.
 * The migration compares against them byte-for-byte, so a tenant that edited
 * its own matrix is never overwritten — only an untouched old default moves.
 */
const LEGACY_SEEDED_PARENTS: Readonly<Record<string, string>> = {
  team: '["department","division"]',
  person: '["department","team","division","subsidiary","group"]',
  project: '["department","team","division"]',
  application: '["project","department","team"]',
}

/** The shape a kind's name and its segment must have. */
const KIND_NAME = /^[a-z][a-z0-9_]*$/

/** One node of the children listing, with its non-disabled direct-child count. */
export interface OrgUnitNode {
  readonly id: string
  readonly parentId?: string
  readonly kind: string
  readonly name: string
  readonly path: string
  readonly childCount: number
  /** The optional operator-entered short reference, or `null` when unset. */
  readonly orgCode: string | null
}

/** One row of the kind registry, as the database stores it. */
interface OrgUnitKindRow {
  readonly kind: string
  /** `BIGINT` on Postgres, `INTEGER` on SQLite; both are read as a number. */
  readonly rank: number | string
  readonly allowedParents: string
  readonly segment: string
  readonly singletonPerParent: string
}

/** One org unit, with the fields the write path needs. */
interface OrgUnitStateRow {
  readonly kind: string
  readonly parentId: string | null
  readonly path: string
  readonly disabledAt: string | null
}

/**
 * Read a kind's stored `allowed_parents` column.
 *
 * A malformed column is a corrupted row, not a shrug: it is reported, because
 * a silently empty parent list would widen every node the kind may sit under.
 * @param value - the JSON text.
 * @returns the parent kinds.
 */
function parseAllowedParents(value: string): readonly string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(`the kind registry holds a malformed allowed-parent list: ${value}`)
  }
  if (!Array.isArray(parsed) || parsed.some(entry => typeof entry !== 'string')) {
    throw new Error(`the kind registry holds a malformed allowed-parent list: ${value}`)
  }
  return parsed as string[]
}

/**
 * Whether a credential names an org unit.
 *
 * The materialized path is the authority when the credential carries one: a
 * tenant-defined kind cannot be named by the four legacy fields. A credential
 * without a path is matched on the fields it does carry.
 * @param record - the credential.
 * @param unit - the unit.
 * @returns whether the credential names the unit or something beneath it.
 */
function namesUnit(
  record: VirtualKeyRecord,
  unit: { readonly id: string; readonly path: string },
): boolean {
  const path = record.path
  if (path !== undefined && path.length > 0) {
    return path === unit.path || path.startsWith(`${unit.path}/`)
  }
  return record.orgUnitId === unit.id
}

/** The default bundle-version cap. */
export const DEFAULT_BUNDLE_KEEP_VERSIONS = 50

/**
 * A publish would push a validated bundle version outside the retention window.
 *
 * The refusal is raised **before** the version row is written, so an approval is
 * never deleted silently. The API maps it to `409 retention_conflict`.
 */
export class BundleRetentionConflictError extends Error {
  /** The approved version the cap would have deleted. */
  readonly version: number
  /** The cap that protected it. */
  readonly keepVersions: number

  constructor(version: number, keepVersions: number) {
    super(
      `retention_conflict: version ${version} is validated but would fall outside keepVersions=${keepVersions}; `
      + 'activate or discard it, or raise keepVersions',
    )
    this.name = 'BundleRetentionConflictError'
    this.version = version
    this.keepVersions = keepVersions
  }
}

/** The options the store is built with. */
export interface ControlPlaneStoreOptions {
  /** The id generator; defaults to a short random id. */
  readonly id?: () => string
  /** The clock; defaults to the wall clock. */
  readonly now?: () => Date
  /** How many telemetry hour rows to retain; defaults to 168 (one week). */
  readonly telemetryHourBuckets?: number
  /** The gateway timezone used when an organization has no override; defaults to the host zone. */
  readonly timezone?: string
  /** How many gateway bundle versions to retain; defaults to 50. Validated below 2. */
  readonly keepVersions?: number
}

/** A unit's identity fields, as read while a tree is being rebuilt. */
interface UnitIdentityRow {
  readonly id: string
  readonly parentId: string | null
  readonly kind: string
  readonly name: string
  readonly segment: string
  readonly path: string
  readonly pathVersion: number | string
}

/**
 * The mutable display slug derived from a unit's name.
 *
 * Lowercase, runs of non-alphanumeric characters become `-`, the ends are
 * trimmed, and a name with no alphanumeric character falls back to `unit`.
 * Uniqueness among siblings is added by the caller (with the unit's id).
 * @param name - the display name.
 * @returns the base slug.
 */
export function segmentOf(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug : 'unit'
}

/**
 * Rewrite a key payload's identity through the old→new maps.
 *
 * A key may name the unit itself or a descendant; in the latter case the
 * longest matching old-path prefix is replaced so its subtree still resolves.
 * @param record - the stored key.
 * @param paths - old path → new path.
 * @param ids - old unit id → new unit id.
 * @returns the rewritten record, or the original when nothing changed.
 */
function remapKeyRecord(
  record: VirtualKeyRecord,
  paths: ReadonlyMap<string, string>,
  ids: ReadonlyMap<string, string>,
): VirtualKeyRecord {
  let path = record.path
  if (path !== undefined && path.length > 0 && paths.size > 0) {
    const exact = paths.get(path)
    if (exact !== undefined) {
      path = exact
    } else {
      let longest: string | undefined
      for (const candidate of paths.keys()) {
        if (path.startsWith(`${candidate}/`) && (longest === undefined || candidate.length > longest.length)) {
          longest = candidate
        }
      }
      if (longest !== undefined) path = `${paths.get(longest)}${path.slice(longest.length)}`
    }
  }
  const orgUnitId = record.orgUnitId === undefined
    ? undefined
    : (ids.get(record.orgUnitId) ?? record.orgUnitId)
  if (path === record.path && orgUnitId === record.orgUnitId) return record
  return {
    ...record,
    ...(path === undefined ? {} : { path }),
    ...(orgUnitId === undefined ? {} : { orgUnitId }),
  }
}

/** Read a row's id. */
interface IdRow {
  readonly id: string
}

/** One phase's counters in a persisted telemetry hour. */
export interface TelemetryPhaseCounts {
  /** Requests that entered the phase. */
  readonly entered: number
  /** Requests the phase refused. */
  readonly refused: number
  /** Faults the phase produced. */
  readonly faults: number
}

/** One persisted hour of request-path telemetry, grouped by phase. */
export interface TelemetryHourRow {
  /** The hour's ISO 8601 start. */
  readonly hourStart: string
  /** Per-phase counters for the hour. */
  readonly phases: Record<string, TelemetryPhaseCounts>
  /** Cache/compression counters for the same hour, when the producer reports them. */
  readonly kpis?: {
    readonly cache?: { readonly hits: number; readonly misses: number; readonly l1Hits: number; readonly l1Misses: number }
    readonly compression?: {
      readonly requests: number
      readonly applied: number
      readonly skipped: number
      readonly degraded: number
      readonly tokensBefore: number
      readonly tokensAfter: number
    }
  }
}

/** What one price-source acquisition attempt did. */
export type PriceSourceOutcome = 'updated' | 'unchanged' | 'stale' | 'skipped'

/**
 * The last document a declared price source accepted.
 *
 * One row per organization and source; `outcome` is the most recent attempt,
 * not the state of the bytes (`digest`/`fetchedAt` always describe the last
 * accepted document). The bytes themselves stay on disk under their digest,
 * so this row is the pointer an operator can query after the fact.
 */
export interface PriceSourceStateRow {
  readonly sourceId: string
  readonly kind: 'website' | 'file'
  readonly url: string | null
  readonly ref: string | null
  readonly loader: string
  readonly version: string
  readonly digest: string
  readonly etag: string | null
  readonly encoding: string
  readonly bytes: number
  readonly priced: number
  readonly skipped: number
  readonly fetchedAt: string
  readonly checkedAt: string
  readonly nextCheckAt: string | null
  readonly outcome: PriceSourceOutcome
  readonly lastError: string | null
  readonly updatedAt: string
}

/** The fields written when a source commits a new last-known-good document. */
export interface PriceSourceStateInput {
  readonly sourceId: string
  readonly kind: 'website' | 'file'
  readonly loader: string
  readonly version: string
  readonly digest: string
  readonly bytes: number
  readonly fetchedAt: string
  readonly checkedAt: string
  readonly outcome: PriceSourceOutcome
  readonly url?: string
  readonly ref?: string
  readonly etag?: string
  readonly encoding?: string
  readonly priced?: number
  readonly skipped?: number
  readonly nextCheckAt?: string
  readonly lastError?: string
}

/**
 * One observed acquisition attempt.
 *
 * A `304`, a same-digest `200` and a refused body all produce a row, so the
 * history answers "was the feed checked, and what did it say?" rather than
 * only "when did the prices last change?".
 */
export interface PriceSourceFetchInput {
  readonly sourceId: string
  readonly kind: 'website' | 'file'
  readonly loader: string
  readonly outcome: PriceSourceOutcome
  /** The instant the attempt finished (the source's clock, not the store's). */
  readonly fetchedAt: string
  readonly url?: string
  readonly ref?: string
  readonly version?: string
  readonly digest?: string
  readonly etag?: string
  readonly httpStatus?: number
  readonly bytes?: number
  readonly priced?: number
  readonly skipped?: number
  readonly durationMs?: number
  readonly error?: string
}

/** A persisted acquisition attempt. */
export interface PriceSourceFetchRow {
  readonly seq: number
  readonly sourceId: string
  readonly kind: 'website' | 'file'
  readonly url: string | null
  readonly ref: string | null
  readonly loader: string
  readonly version: string | null
  readonly digest: string | null
  readonly etag: string | null
  readonly httpStatus: number | null
  readonly bytes: number | null
  readonly outcome: PriceSourceOutcome
  readonly priced: number | null
  readonly skipped: number | null
  readonly durationMs: number | null
  readonly error: string | null
  readonly fetchedAt: string
}

/** How many attempts per source the store retains; the oldest is pruned. */
const PRICE_SOURCE_FETCH_HISTORY = 200

/** The persisted console override for pricing settings. */
export interface PricingSettingsRow {
  readonly currency: string
  /** JSON array of currency codes. */
  readonly currencies: string
  readonly baseCurrency: string
  /** JSON object of quote → rate, or `null` when no rate is set. */
  readonly exchange: string | null
  /** The effective rate source: 'config' | 'manual' | 'safe' | 'none'. */
  readonly source: string
  readonly asOf: string | null
  readonly setBy: string | null
  readonly updatedAt: string
}

/** The input to a settings write. */
export interface PricingSettingsInput {
  readonly currency: string
  readonly currencies: readonly string[]
  readonly baseCurrency: string
  readonly exchange: Readonly<Record<string, number>> | undefined
  readonly source: string
  readonly asOf?: string
  readonly setBy?: string
}

/** The persisted selected price source. */
export interface PriceSourceSelectionRow {
  readonly sourceId: string
  readonly authoredFrom: string | null
}

/** The two rows in `price_catalog`: one draft, one active generation. */
export type PriceCatalogKind = 'active' | 'draft'

/** A persisted price-catalog row. `publishedAt` is set on the active row only. */
export interface PriceCatalogRow {
  readonly kind: PriceCatalogKind
  readonly generation: number
  /** JSON of the authored catalog document. */
  readonly document: string
  readonly updatedAt: string
  readonly updatedBy: string
  readonly publishedAt?: string | null
  readonly publishedBy?: string | null
}

/** @deprecated The draft is one {@link PriceCatalogRow}; kept for existing callers. */
export type PriceCatalogDraftRow = PriceCatalogRow

/** Coerce a driver's integer column (SQLite number, Postgres bigint string). */
function normalizePriceSourceState(row: PriceSourceStateRow): PriceSourceStateRow {
  return {
    ...row,
    bytes: Number(row.bytes),
    priced: Number(row.priced),
    skipped: Number(row.skipped),
  }
}

/** Coerce a persisted catalog row's generation (Postgres bigint is a string). */
function normalizePriceCatalogRow(row: PriceCatalogRow): PriceCatalogRow {
  return { ...row, generation: Number(row.generation) }
}

/**
 * Present an authored catalog as the `CatalogSnapshotLike` the bundle compiler
 * consumes. Only the billed currency's rates become the rate card; the
 * per-currency authored lists remain in the document for the console. Provenance
 * is carried from the row, never invented.
 */
function priceRowToSnapshot(document: Record<string, unknown>, row: PriceCatalogRow): Record<string, unknown> {
  const items = Array.isArray(document['items']) ? document['items'] as readonly Record<string, unknown>[] : []
  const billing = typeof document['currency'] === 'string' ? document['currency'] : undefined
  const skus: Record<string, unknown> = {}
  for (const item of items) {
    const sku = typeof item['sku'] === 'string' ? item['sku'] : undefined
    if (sku === undefined) continue
    const lists = item['lists']
    const currency = typeof item['billingCurrency'] === 'string'
      ? item['billingCurrency']
      : billing
    const list = currency !== undefined && lists !== null && typeof lists === 'object'
      ? (lists as Record<string, unknown>)[currency]
      : undefined
    const rates = list !== null && typeof list === 'object'
      ? (list as Record<string, unknown>)['rates']
      : undefined
    skus[sku] = rates !== undefined && typeof rates === 'object' ? rates : {}
  }
  return {
    source: document['source'],
    generation: row.generation,
    publishedAt: row.publishedAt,
    publishedBy: row.publishedBy,
    catalog: {
      source: document['source'],
      fetchedAt: document['updatedAt'],
    },
    rateCard: {
      version: String(row.generation),
      // The bundle compiler hashes this card, and canonical JSON refuses an
      // undefined field. Publication time is when these rates take effect and
      // is stable across restarts, so it never mints a spurious new version;
      // an active row predating provenance falls back to the epoch.
      validFrom: row.publishedAt ?? '1970-01-01T00:00:00Z',
      skus,
    },
  }
}

/** Coerce a nullable integer column. */
function nullableNumber(value: number | null): number | null {
  return value === null ? null : Number(value)
}

/** Coerce every integer column of a persisted attempt. */
function normalizePriceSourceFetch(row: PriceSourceFetchRow): PriceSourceFetchRow {
  return {
    ...row,
    seq: Number(row.seq),
    httpStatus: nullableNumber(row.httpStatus),
    bytes: nullableNumber(row.bytes),
    priced: nullableNumber(row.priced),
    skipped: nullableNumber(row.skipped),
    durationMs: nullableNumber(row.durationMs),
  }
}

/**
 * The kinds the `key_entitlement` projection holds.
 *
 * One typed owner for this closed set: the type and the SQL `CHECK` authored in
 * `src/sql/identity.sql` are derived from / checked against this tuple. It is
 * deliberately a **different** set from `BUDGET_TARGET_KINDS` — they share only
 * `budget_tag` — so the two must not be conflated.
 */
export const KEY_ENTITLEMENT_KINDS = ['model', 'virtual_model', 'operation', 'budget_tag'] as const

/** One `key_entitlement.kind`; derived from {@link KEY_ENTITLEMENT_KINDS}. */
export type KeyEntitlementKind = (typeof KEY_ENTITLEMENT_KINDS)[number]

/**
 * A key's four entitlement lists.
 *
 * One list per axis; `budgetTags` is 0-N and flat, `operations` may be
 * the single literal `All`, and a `virtualModels` entry is a live reference.
 */
export interface KeyEntitlements {
  /** The direct model refs, `<provider>/<model>`. */
  readonly models: readonly string[]
  /** The virtual-model refs, one slash-free id each. */
  readonly virtualModels: readonly string[]
  /** The operations, or `['All']`. */
  readonly operations: readonly string[]
  /** The flat budget tags. */
  readonly budgetTags: readonly string[]
}

/** The control plane's store. */
/** A stored console credential: the Argon2id digest, its salt and when it changed. */
export interface StoredCredential {
  readonly hash: string
  readonly salt: string
  readonly updatedAt: string
}

export class ControlPlaneStore {
  private readonly database: SqlDatabase
  private readonly options: ControlPlaneStoreOptions
  private readonly keepVersions: number

  constructor(database: SqlDatabase, options: ControlPlaneStoreOptions = {}) {
    this.database = database
    this.options = options
    this.keepVersions = options.keepVersions ?? DEFAULT_BUNDLE_KEEP_VERSIONS
    if (!Number.isInteger(this.keepVersions) || this.keepVersions < 2) {
      throw new Error(`keepVersions must be an integer >= 2 (received ${String(options.keepVersions)})`)
    }
  }

  /** The database the store talks to. */
  get db(): SqlDatabase {
    return this.database
  }

  /**
   * Create the schema.
   * @param database - the database.
   */
  static async migrate(database: SqlDatabase): Promise<void> {
    await database.exec(schemaSql(database.dialect))
    // `CREATE TABLE IF NOT EXISTS` does not alter a table that predates a
    // column, and a control-plane database outlives a release.
    await ensureColumn(database, 'admin_audit', 'scope', `${database.dialect.types.text} NOT NULL DEFAULT ''`)
    await ensureColumn(database, 'delegations', 'project_id', database.dialect.types.text)
    // D80: a node that has carried spend is deactivated rather than deleted.
    await ensureColumn(database, 'org_unit', 'disabled_at', database.dialect.types.text)
    // D83: a unit may nominate a default budget tag.
    await ensureColumn(database, 'org_unit', 'default_budget_tag_id', database.dialect.types.text)
    // The display slug is a newer column on a long-lived org_unit table.
    await ensureColumn(database, 'org_unit', 'segment', `${database.dialect.types.text} NOT NULL DEFAULT ''`)
    // An optional operator-entered short reference on a unit.
    await ensureColumn(database, 'org_unit', 'org_code', database.dialect.types.text)
    // The usage ledger records the exact serialized byte length on each row so
    // its size can be reported without reading every payload (console UI).
    await ensureColumn(database, 'usage_record', 'payload_bytes', 'INTEGER NOT NULL DEFAULT 0')
    await backfillUsageBytes(database)
    // The one-row catalog becomes an active/draft pair.
    await rebuildPriceCatalog(database)
    // D84: the delegation says WHERE, never what. The old table had a role and
    // three level columns; a column cannot be removed with ALTER, so this is a
    // rebuild. It runs only when the old shape is present, so it is idempotent.
    await rebuildDelegations(database)
    // A legacy revocation overloaded the delegation's role with "revoked".
    // Move the fact to principal_status and remove the corrupt role before the
    // policy document is built.
    await migrateLegacyRevokedDelegations(database)
    // The projection's `group` kind became `virtual_model`. The CHECK
    // is part of the table, so this is a rebuild, guarded by the table's own
    // DDL; the payload's `groups[]` alias is rewritten in the same pass.
    await rebuildKeyEntitlements(database)
    await rewriteLegacyKeyPayloads(database)
  }

  /** The current time, ISO 8601. */
  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString()
  }

  /**
   * Generate an id. Every non-root unit is named by an immutable UUID; the
   * injected generator is the test seam and is otherwise unused.
   */
  private id(prefix: string): string {
    const injected = this.options.id?.()
    if (injected !== undefined) return injected
    void prefix
    return globalThis.crypto.randomUUID()
  }

  /**
   * Require a tenant scope.
   * @param scope - the scope.
   * @returns the org id.
   */
  private requireOrg(scope: TenantScope): string {
    if (typeof scope?.orgId !== 'string' || scope.orgId.length === 0) {
      throw new TenantScopeError()
    }
    return scope.orgId
  }

  /** Render a named statement for this database's dialect. */
  private sql(name: SqlStatementName): string {
    return renderSql(name, this.database.dialect)
  }

  /** Run a query, rewritten into the dialect's placeholder form. */
  private async all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.database.all<T>(rewritePlaceholders(sql, this.database.dialect), params)
  }

  /** Run a query, returning the first row. */
  private async get<T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    return this.database.get<T>(rewritePlaceholders(sql, this.database.dialect), params)
  }

  /** Run a statement. */
  private async run(sql: string, params: readonly unknown[] = []): Promise<number> {
    return this.database.run(rewritePlaceholders(sql, this.database.dialect), params)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Organizations
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create an organization.
   * @param name - the organization's name.
   * @returns the organization.
   */
  async createOrganization(name: string): Promise<Organization> {
    const id = this.id('org')
    const createdAt = this.now()
    await this.run(this.sql('org.createOrganization'), [id, name, createdAt])
    return { id, name, createdAt }
  }

  /**
   * Read an organization.
   * @param id - the organization's id.
   * @returns the organization, or `undefined`.
   */
  async getOrganization(id: string): Promise<Organization | undefined> {
    const row = await this.get<Organization>(this.sql('org.getOrganization'), [id])
    return row
  }

  /**
   * List the organizations.
   * @returns the organizations.
   */
  async listOrganizations(): Promise<Organization[]> {
    return this.all<Organization>(this.sql('org.listOrganizations'))
  }

  // ─────────────────────────────────────────────────────────────────────────
  // The org tree (D26)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Seed a tenant's tree and migrate its legacy rows, once.
   *
   * The kinds are data, not code: a tenant may add `division` or
   * `business_unit` through the admin API without a migration. The legacy
   * segments (`dept`, `team`, `project`, `app`) are preserved so every
   * existing grant path still resolves after the migration.
   *
   * A kind already in the registry is left alone: the seed installs the
   * default matrix, it does not overwrite what the tenant has changed.
   * @param orgId - the tenant.
   */
  private async ensureTree(orgId: string): Promise<void> {
    for (const seed of SEEDED_KINDS) {
      await this.run(
        this.sql('org.ensureTree'),
        [orgId, seed.kind, seed.rank, JSON.stringify(seed.parents), seed.segment, seed.singletonPerParent ? 'true' : 'false'],
      )
    }
    // INSERT OR IGNORE leaves an existing tenant's registry rows alone. Move
    // only the four kinds still carrying the old default JSON onto the new
    // matrix; the WHERE guard is that old string, so a tenant's own edit is
    // preserved and every later run matches nothing.
    for (const seed of SEEDED_KINDS) {
      const oldParents = LEGACY_SEEDED_PARENTS[seed.kind]
      if (oldParents === undefined) continue
      await this.run(this.sql('org.updateSeededParents'), [
        JSON.stringify(seed.parents), orgId, seed.kind, oldParents,
      ])
    }
    const root = await this.get<{ id: string }>(
      this.sql('org.ensureTree.2'),
      [orgId, 'org'],
    )
    if (root === undefined) {
      await this.run(
        this.sql('org.ensureTree.3'),
        [orgId, orgId, 'org', orgId, scopePath({ orgId }), this.now()],
      )
    }
    // The legacy rows move in first so the units they create are covered
    // by the same one-time pass. The backfill runs before the path rebuild on
    // purpose: it reads the original (legacy) paths for its history rows, then
    // rebuilds paths and references from ids and names. `path_version` is the
    // witness for any row still carrying an older path: the writer stamps 3.
    const migrated = await this.get<{ orgId: string }>(
      this.sql('org.ensureTree.4'),
      [orgId],
    )
    if (migrated === undefined) {
      await this.migrateLegacyTree(orgId)
      await this.run(this.sql('org.ensureTree.5'), [orgId, this.now()])
    }
    await this.backfillIdentity(orgId)
    await this.migratePaths(orgId)
  }

  /**
   * Parent-first order, so a unit's path is only computed after its parent's.
   * A cycle or an orphan is visited once and then left untouched.
   */
  private orderByParent(rows: readonly UnitIdentityRow[]): UnitIdentityRow[] {
    const byId = new Map(rows.map(row => [row.id, row]))
    const visited = new Set<string>()
    const result: UnitIdentityRow[] = []
    const visit = (row: UnitIdentityRow, seen: Set<string>): void => {
      if (visited.has(row.id) || seen.has(row.id)) return
      seen.add(row.id)
      if (row.parentId !== null && row.parentId !== row.id) {
        const parent = byId.get(row.parentId)
        if (parent !== undefined) visit(parent, seen)
      }
      seen.delete(row.id)
      if (visited.has(row.id)) return
      visited.add(row.id)
      result.push(row)
    }
    const sorted = [...rows].sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id))
    for (const row of sorted) visit(row, new Set())
    return result
  }

  /**
   * Recompute every unit's display slug and materialized path.
   *
   * The path is `<org>/<segment>/<id>/<segment>/<id>…`; the leaf is the unit's
   * id (a UUID for every non-root unit) and the kind stays a column. The root
   * keeps `path = orgId`. `idMap` is supplied by the backfill, which changes
   * ids; a plain path rebuild uses the existing ids.
   * @param rows - the units.
   * @param orgId - the tenant.
   * @param idMap - old id → new id, when identities are being replaced.
   * @returns the new segments and a map of current path → new path.
   */
  private rebuildPaths(
    rows: readonly UnitIdentityRow[],
    orgId: string,
    idMap: ReadonlyMap<string, string> = new Map(),
  ): { readonly segments: Map<string, string>; readonly paths: Map<string, string> } {
    const segments = new Map<string, string>()
    const paths = new Map<string, string>()
    // Keyed by both the old and the new id: a backfill rewrites parent_id but
    // the parent is read before its children in this walk.
    const pathById = new Map<string, string>()
    const newIdOf = (id: string): string => idMap.get(id) ?? id
    const claimed = new Map<string, Set<string>>()
    for (const row of this.orderByParent(rows)) {
      const id = newIdOf(row.id)
      if (row.id === orgId) {
        segments.set(row.id, 'org')
        paths.set(row.path, orgId)
        pathById.set(row.id, orgId)
        continue
      }
      const oldParentId = row.parentId === null ? orgId : row.parentId
      const parentId = newIdOf(oldParentId)
      const parentPath = pathById.get(parentId) ?? pathById.get(oldParentId)
      if (parentPath === undefined) continue
      const base = segmentOf(row.name)
      const key = `${parentId}\u0000${base}`
      const taken = claimed.get(key) ?? new Set<string>()
      let segment = base
      if (taken.has(segment)) {
        const suffixed = `${base}-${id.slice(0, 8)}`
        segment = taken.has(suffixed) ? `${base}-${id}` : suffixed
      }
      claimed.set(key, new Set([...taken, segment]))
      segments.set(row.id, segment)
      const path = `${parentPath}/${segment}/${id}`
      paths.set(row.path, path)
      pathById.set(row.id, path)
      pathById.set(id, path)
    }
    return { segments, paths }
  }

  /**
   * The display slug a new unit should carry, disambiguated among siblings.
   * @param orgId - the tenant.
   * @param parentId - the parent.
   * @param id - the new unit's id.
   * @param name - its display name.
   * @returns the slug.
   */
  private async segmentFor(orgId: string, parentId: string, id: string, name: string): Promise<string> {
    const base = segmentOf(name)
    const rows = await this.all<{ segment: string }>(
      this.sql('org.siblingSegments'),
      [orgId, parentId, id],
    )
    const taken = new Set(rows.map(row => row.segment))
    if (!taken.has(base)) return base
    const suffixed = `${base}-${id.slice(0, 8)}`
    if (!taken.has(suffixed)) return suffixed
    for (let size = 9; size <= id.length; size += 1) {
      const candidate = `${base}-${id.slice(0, size)}`
      if (!taken.has(candidate)) return candidate
    }
    return `${base}-${id}`
  }

  /**
   * Rewrite the stored `path` (and, on backfill, `orgUnitId`) of every key that
   * names a changed unit or one of its descendants. The payload is updated
   * directly, as in the legacy-alias migration: a storage rewrite is not a key
   * edit and leaves `updated_at` alone.
   */
  private async rewriteKeyPaths(
    orgId: string,
    paths: ReadonlyMap<string, string>,
    ids: ReadonlyMap<string, string>,
  ): Promise<void> {
    if (paths.size === 0 && ids.size === 0) return
    await this.database.transaction(async () => {
      await this.applyKeyPathRewrites(orgId, paths, ids)
    })
  }

  /** The key-payload half of {@link rewriteKeyPaths}, for an open transaction. */
  private async applyKeyPathRewrites(
    orgId: string,
    paths: ReadonlyMap<string, string>,
    ids: ReadonlyMap<string, string>,
  ): Promise<void> {
    const records = await this.listKeyRecords({ orgId })
    const changed: Array<{ readonly id: string; readonly payload: string }> = []
    for (const record of records) {
      const next = remapKeyRecord(record, paths, ids)
      if (next === record) continue
      changed.push({ id: next.id, payload: JSON.stringify(next) })
    }
    if (changed.length === 0) return
    const statement = this.sql('identity.saveKeyPayload')
    for (const row of changed) await this.run(statement, [row.payload, orgId, row.id])
  }

  /**
   * Rebuild the tree's materialized paths with the paired grammar.
   *
   * Rows stamped `path_version >= 3` are already current. A legacy row is
   * recomputed from its parent chain and its name-derived slug, and the keys
   * that carried the old path are rewritten to the new one.
   * @param orgId - the tenant.
   */
  private async migratePaths(orgId: string): Promise<void> {
    const rows = await this.all<UnitIdentityRow>(this.sql('org.listUnitPaths'), [orgId])
    if (rows.length === 0 || rows.every(row => Number(row.pathVersion) >= 3)) return
    const { segments, paths } = this.rebuildPaths(rows, orgId)
    const statement = this.sql('org.setUnitPath')
    for (const row of rows) {
      const segment = segments.get(row.id)
      const path = paths.get(row.path)
      if (segment === undefined || path === undefined) continue
      await this.run(statement, [segment, path, orgId, row.id])
    }
    await this.rewriteKeyPaths(orgId, paths, new Map())
  }

  /**
   * Convert every existing non-root unit id to a UUID, once per tenant.
   *
   * A tenant created by an older release named its units with human-chosen
   * ids. This pass replaces them in place, rebuilds the paths (the id is the
   * path's leaf), and rewrites every live reference: budget targets,
   * delegations and virtual-key payloads. Append-only ledger and audit rows
   * are deliberately left alone; an identity-history row records the mapping
   * so their old snapshots can still be correlated. The witness table makes a
   * second run a no-op.
   * @param orgId - the tenant.
   */
  private async backfillIdentity(orgId: string): Promise<void> {
    const witness = await this.get<{ orgId: string }>(this.sql('org.identityBackfillDone'), [orgId])
    if (witness !== undefined) return
    const rows = await this.all<UnitIdentityRow>(this.sql('org.listUnitPaths'), [orgId])
    const ids = new Map<string, string>()
    for (const row of rows) {
      if (row.id !== orgId) ids.set(row.id, globalThis.crypto.randomUUID())
    }
    const { segments, paths } = this.rebuildPaths(rows, orgId, ids)
    await this.database.transaction(async () => {
      const update = this.sql('org.setUnitIdentity')
      const history = this.sql('org.insertIdentityHistory')
      for (const row of rows) {
        const newId = row.id === orgId ? orgId : (ids.get(row.id) ?? row.id)
        const parentId = row.parentId === null || row.parentId === orgId
          ? row.parentId
          : (ids.get(row.parentId) ?? row.parentId)
        const segment = segments.get(row.id) ?? ''
        const path = paths.get(row.path) ?? row.path
        await this.run(update, [newId, parentId, segment, path, orgId, row.id])
        if (newId !== row.id) {
          await this.run(history, [orgId, row.id, newId, row.path, path, this.now()])
        }
      }
      const limitStatement = this.sql('org.rewriteBudgetLimitTarget')
      const exceptionStatement = this.sql('org.rewriteBudgetExceptionTarget')
      const rateStatement = this.sql('org.rewriteRateLimitTarget')
      const delegationStatement = this.sql('org.rewriteDelegationScope')
      for (const [oldId, newId] of ids) {
        await this.run(limitStatement, [newId, orgId, oldId])
        await this.run(exceptionStatement, [newId, orgId, oldId])
        await this.run(rateStatement, [newId, orgId, oldId])
        await this.run(delegationStatement, [newId, orgId, oldId])
      }
      // The key rewrites and the witness share the transaction: a failure
      // rolls the whole pass back, so a retry sees the original ids again.
      await this.applyKeyPathRewrites(orgId, paths, ids)
      await this.run(this.sql('org.markIdentityBackfill'), [orgId, this.now()])
    })
  }

  /**
   * Move the five legacy tables into `org_unit`, once per tenant.
   *
   * The legacy tables stay (read-only) so a downgrade still boots; nothing
   * writes them again.
   * @param orgId - the tenant.
   */
  private async migrateLegacyTree(orgId: string): Promise<void> {
    const departments = await this.all<{ id: string; name: string }>(
      this.sql('org.migrateLegacyTree'),
      [orgId],
    )
    for (const row of departments) {
      const segment = await this.segmentFor(orgId, orgId, row.id, row.name)
      await this.insertUnit(orgId, {
        id: row.id,
        parentId: orgId,
        kind: 'department',
        name: row.name,
        segment,
        path: await this.unitPath(orgId, orgId, row.id, segment),
      })
    }
    const teams = await this.all<{ id: string; departmentId: string; name: string }>(
      this.sql('org.migrateLegacyTree.2'),
      [orgId],
    )
    for (const row of teams) {
      const segment = await this.segmentFor(orgId, row.departmentId, row.id, row.name)
      await this.insertUnit(orgId, {
        id: row.id,
        parentId: row.departmentId,
        kind: 'team',
        name: row.name,
        segment,
        path: await this.unitPath(orgId, row.departmentId, row.id, segment),
      })
    }
    const projects = await this.all<{ id: string; teamId: string; name: string }>(
      this.sql('org.migrateLegacyTree.3'),
      [orgId],
    )
    for (const row of projects) {
      const segment = await this.segmentFor(orgId, row.teamId, row.id, row.name)
      await this.insertUnit(orgId, {
        id: row.id,
        parentId: row.teamId,
        kind: 'project',
        name: row.name,
        segment,
        path: await this.unitPath(orgId, row.teamId, row.id, segment),
      })
    }
    const applications = await this.all<{ id: string; projectId: string; name: string }>(
      this.sql('org.migrateLegacyTree.5'),
      [orgId],
    )
    for (const row of applications) {
      const project = await this.get<{ path: string }>(
        this.sql('org.unitPath'),
        [orgId, row.projectId],
      )
      if (project === undefined) continue
      const segment = await this.segmentFor(orgId, row.projectId, row.id, row.name)
      await this.insertUnit(orgId, {
        id: row.id,
        parentId: row.projectId,
        kind: 'application',
        name: row.name,
        segment,
        path: await this.unitPath(orgId, row.projectId, row.id, segment),
      })
    }
  }

  /**
   * Insert one unit, refusing a duplicate.
   * @param orgId - the tenant.
   * @param unit - the unit.
   */
  private async insertUnit(orgId: string, unit: {
    readonly id: string
    readonly parentId: string
    readonly kind: string
    readonly name: string
    readonly segment: string
    readonly path: string
    readonly defaultBudgetTagId?: string
  }): Promise<void> {
    if (unit.defaultBudgetTagId !== undefined) {
      await this.assertBudgetTarget(orgId, 'budget_tag', unit.defaultBudgetTagId)
    }
    await this.run(
      this.sql('org.insertUnit'),
      [orgId, unit.id, unit.parentId, unit.kind, unit.name, unit.segment, unit.path, this.now(), unit.defaultBudgetTagId ?? null],
    )
  }

  /**
   * Refuse a unit whose parent is missing or whose kind may not sit there.
   *
   * The rule is the registry's, so it is enforced wherever the registry is
   * read: the per-level routes and the generic one alike.
   * @param orgId - the tenant.
   * @param kind - the child's kind.
   * @param parentId - the parent.
   * @returns the parent's kind.
   */
  private async assertParent(orgId: string, kind: string, parentId: string): Promise<string> {
    const rule = await this.get<{ allowedParents: string }>(
      this.sql('org.assertParent'),
      [orgId, kind],
    )
    if (rule === undefined) throw new OrgTreeError(`no kind named "${kind}" is registered`)
    const parent = await this.get<{ kind: string }>(
      this.sql('org.assertParent.2'),
      [orgId, parentId],
    )
    if (parent === undefined) throw new OrgTreeError(`no org unit with the id "${parentId}"`)
    const allowed = parseAllowedParents(rule.allowedParents)
    if (!allowed.includes(parent.kind)) {
      throw new OrgTreeError(`a ${kind} may not sit under a ${parent.kind}`)
    }
    return parent.kind
  }

  /**
   * The paired path a new unit will have: the parent's path plus this unit's
   * display slug and id. The leaf is always the id; kind is a column.
   * @param orgId - the tenant.
   * @param parentId - the parent.
   * @param id - the child's id.
   * @param segment - the child's display slug.
   * @returns the path.
   */
  private async unitPath(orgId: string, parentId: string, id: string, segment: string): Promise<string> {
    const parent = await this.get<{ path: string }>(
      this.sql('org.unitPath'),
      [orgId, parentId],
    )
    if (parent === undefined) throw new Error(`no org unit with the id "${parentId}"`)
    return `${parent.path}/${segment}/${id}`
  }

  /**
   * Create a department under the organization root.
   * @param scope - the tenant.
   * @param input - the department.
   * @returns the department.
   */
  async createDepartment(scope: TenantScope, input: { readonly id?: string; readonly name: string }): Promise<Department> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const id = input.id ?? this.id('dept')
    await this.assertParent(orgId, 'department', orgId)
    const segment = await this.segmentFor(orgId, orgId, id, input.name)
    const path = await this.unitPath(orgId, orgId, id, segment)
    await this.insertUnit(orgId, { id, parentId: orgId, kind: 'department', name: input.name, segment, path })
    return { id, orgId, name: input.name }
  }

  /**
   * List a tenant's departments.
   * @param scope - the tenant.
   * @returns the departments.
   */
  async listDepartments(scope: TenantScope): Promise<Department[]> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    return this.all<Department>(
      this.sql('org.listDepartments'),
      [orgId],
    )
  }

  /**
   * Delete a department and everything beneath it.
   * @param scope - the tenant.
   * @param id - the department's id.
   * @returns whether the department existed.
   */
  /**
   * Rename an org unit.
   *
   * The id is immutable, but the display slug is derived from the name, so the
   * unit's own path changes and every descendant path moves with it. The
   * rewrite bumps `path_version` on each affected row and rewrites the `path`
   * stored in every key that names a moved unit or one of its descendants.
   * The organization root keeps `id = orgId` and `path = orgId`.
   * @param scope - the tenant.
   * @param id - the unit id.
   * @param name - the new name.
   * @returns whether the unit existed.
   */
  async renameUnit(scope: TenantScope, id: string, name: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    if (typeof name !== 'string' || name.length === 0) throw new Error('a unit needs a name')
    const row = await this.get<{
      readonly id: string
      readonly name: string
      readonly segment: string
      readonly path: string
      readonly parentId: string | null
    }>(this.sql('org.renameUnit'), [orgId, id])
    if (row === undefined) return false
    if (id === orgId || row.parentId === null) {
      await this.run(this.sql('org.renameUnit.2'), [name, 'org', orgId, orgId, id])
      return true
    }
    const segment = await this.segmentFor(orgId, row.parentId, id, name)
    const parent = await this.get<{ path: string }>(this.sql('org.unitPath'), [orgId, row.parentId])
    if (parent === undefined) throw new Error(`no org unit with the id "${row.parentId}"`)
    const newPath = `${parent.path}/${segment}/${id}`
    const subtree = await this.all<{ id: string; path: string }>(
      this.sql('org.subtreeByPath'),
      [orgId, id, `${row.path}/%`],
    )
    const paths = new Map<string, string>([[row.path, newPath]])
    for (const child of subtree) {
      if (child.id === id) continue
      paths.set(child.path, `${newPath}${child.path.slice(row.path.length)}`)
    }
    await this.database.transaction(async () => {
      await this.run(this.sql('org.renameUnit.2'), [name, segment, newPath, orgId, id])
      const update = this.sql('org.updateDescendantPath')
      for (const child of subtree) {
        if (child.id === id) continue
        const path = paths.get(child.path)
        if (path !== undefined) await this.run(update, [path, orgId, child.id])
      }
    })
    await this.rewriteKeyPaths(orgId, paths, new Map())
    return true
  }

  /**
   * Set (or clear) a unit's optional operator-entered reference.
   *
   * An empty string clears it just like `null`: the column stores SQL NULL for
   * "no code", never an empty string. The returned value is what is now stored
   * (`null` after a clear), or `undefined` when no such unit exists.
   * @param scope - the tenant.
   * @param id - the unit id.
   * @param orgCode - the new code, or `null`/`''` to clear it.
   * @returns the stored code, or `undefined` when the unit does not exist.
   */
  async setOrgCode(scope: TenantScope, id: string, orgCode: string | null): Promise<string | null | undefined> {
    const orgId = this.requireOrg(scope)
    const value = orgCode === null || orgCode.length === 0 ? null : orgCode
    const changes = await this.run(this.sql('org.setOrgCode'), [value, orgId, id])
    return changes > 0 ? value : undefined
  }

  /**
   * Read a unit's current optional reference.
   * @param scope - the tenant.
   * @param id - the unit id.
   * @returns the code, or `null` when unset or the unit does not exist.
   */
  async orgCodeOf(scope: TenantScope, id: string): Promise<string | null> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ orgCode: string | null }>(this.sql('org.orgCodeOf'), [orgId, id])
    return row?.orgCode ?? null
  }

  /**
   * Delete an org unit of a named kind and everything beneath it.
   * @param scope - the tenant.
   * @param id - the unit id.
   * @param kind - the kind it must have.
   * @returns whether it existed.
   */
  async deleteUnitByKind(scope: TenantScope, id: string, kind: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    return this.deleteUnit(orgId, id, kind)
  }

  async deleteDepartment(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    return await this.deleteUnit(orgId, id, 'department')
  }

  /**
   * Create a team under a department.
   * @param scope - the tenant.
   * @param input - the team.
   * @returns the team.
   */
  async createTeam(scope: TenantScope, input: CreateTeamInput): Promise<Team> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const id = input.id ?? this.id('team')
    await this.assertParent(orgId, 'team', input.departmentId)
    const segment = await this.segmentFor(orgId, input.departmentId, id, input.name)
    const path = await this.unitPath(orgId, input.departmentId, id, segment)
    await this.insertUnit(orgId, {
      id,
      parentId: input.departmentId,
      kind: 'team',
      name: input.name,
      segment,
      path,
    })
    return { id, orgId, departmentId: input.departmentId, name: input.name }
  }

  /**
   * List a tenant's teams.
   * @param scope - the tenant.
   * @param departmentId - the department, when only one is wanted.
   * @returns the teams.
   */
  async listTeams(scope: TenantScope, departmentId?: string): Promise<Team[]> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const rows = await this.all<Team>(
      this.sql('org.listTeams'),
      [orgId],
    )
    return departmentId === undefined ? rows : rows.filter(team => team.departmentId === departmentId)
  }

  /**
   * Create a project under a team.
   * @param scope - the tenant.
   * @param input - the project.
   * @returns the project.
   */
  async createProject(scope: TenantScope, input: CreateProjectInput): Promise<Project> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const id = input.id ?? this.id('proj')
    await this.assertParent(orgId, 'project', input.teamId)
    await this.assertAncestor(orgId, input.teamId, input.departmentId, 'the team does not belong to the department')
    const segment = await this.segmentFor(orgId, input.teamId, id, input.name)
    const path = await this.unitPath(orgId, input.teamId, id, segment)
    await this.insertUnit(orgId, {
      id,
      parentId: input.teamId,
      kind: 'project',
      name: input.name,
      segment,
      path,
    })
    return { id, orgId, departmentId: input.departmentId, teamId: input.teamId, name: input.name }
  }

  /**
   * Create an application under a project.
   * @param scope - the tenant.
   * @param input - the application.
   * @returns the application.
   */
  async createApplication(scope: TenantScope, input: CreateApplicationInput): Promise<Application> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const id = input.id ?? this.id('app')
    await this.assertParent(orgId, 'application', input.projectId)
    const project = await this.unitOf(orgId, input.projectId)
    if (project === undefined) throw new Error(`no org unit with the id "${input.projectId}"`)
    if (project.parentId !== input.teamId) throw new Error('the project does not belong to the team')
    await this.assertAncestor(orgId, input.teamId, input.departmentId, 'the team does not belong to the department')
    const segment = await this.segmentFor(orgId, input.projectId, id, input.name)
    const path = await this.unitPath(orgId, input.projectId, id, segment)
    await this.insertUnit(orgId, {
      id,
      parentId: input.projectId,
      kind: 'application',
      name: input.name,
      segment,
      path,
    })
    return {
      id,
      orgId,
      departmentId: input.departmentId,
      teamId: input.teamId,
      projectId: input.projectId,
      name: input.name,
    }
  }

  /**
   * List a tenant's applications under one project.
   * @param scope - the tenant.
   * @param projectId - the project.
   * @returns the applications.
   */
  async listApplications(scope: TenantScope, projectId: string): Promise<Application[]> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const rows = await this.all<Application>(
      this.sql('org.listApplications'),
      [orgId],
    )
    return rows.filter(application => application.projectId === projectId)
  }

  /**
   * One unit's kind and parent.
   * @param orgId - the tenant.
   * @param id - the unit.
   * @returns the unit, or `undefined`.
   */
  private async unitOf(orgId: string, id: string): Promise<{ readonly kind: string; readonly parentId?: string } | undefined> {
    return this.get<{ kind: string; parentId?: string }>(
      this.sql('org.unitOf'),
      [orgId, id],
    )
  }

  /**
   * Refuse a unit whose ancestor is not the expected one.
   * @param orgId - the tenant.
   * @param id - the unit to start from.
   * @param expected - the id it must sit under.
   * @param message - the refusal message.
   */
  private async assertAncestor(orgId: string, id: string, expected: string, message: string): Promise<void> {
    const unit = await this.unitOf(orgId, id)
    if (unit?.parentId !== expected) throw new Error(message)
  }

  /**
   * Delete a unit and its subtree.
   * @param orgId - the tenant.
   * @param id - the unit.
   * @param kind - the kind it must have.
   * @returns whether it existed.
   */
  private async deleteUnit(orgId: string, id: string, kind: string): Promise<boolean> {
    const unit = await this.unitOf(orgId, id)
    if (unit === undefined || unit.kind !== kind) return false
    const row = await this.get<{ path: string }>(
      this.sql('org.deleteUnit'),
      [orgId, id],
    )
    if (row === undefined) return false
    const changes = await this.database.run(
      rewritePlaceholders(this.sql('org.deleteUnit.2'), this.database.dialect),
      [orgId, id, `${row.path}/%`],
    )
    return changes > 0
  }

  // ─────────────────────────────────────────────────────────────────────────
  // The kind registry (D80)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * List a tenant's registered kinds.
   *
   * The registry is the whole vocabulary of the open tree: the nine seeded
   * kinds plus whatever the tenant has added.
   * @param scope - the tenant.
   * @returns the kinds, in display order.
   */
  async listOrgUnitKinds(scope: TenantScope): Promise<OrgUnitKind[]> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const rows = await this.all<OrgUnitKindRow>(this.sql('org.listOrgUnitKinds'), [orgId])
    return rows.map(row => ({
      kind: row.kind,
      rank: Number(row.rank),
      allowedParents: parseAllowedParents(row.allowedParents),
      segment: row.segment,
      singletonPerParent: String(row.singletonPerParent) === 'true',
    }))
  }

  /**
   * Define a kind.
   *
   * The rules are the registry's, so they hold however the write arrives:
   * the name and the segment are identifiers, the segment belongs to exactly
   * one kind per organization (the path is parsed back into kinds), and every
   * allowed parent is a kind that already exists.
   * @param scope - the tenant.
   * @param input - the kind.
   * @returns the registered kind.
   */
  async defineOrgUnitKind(scope: TenantScope, input: DefineOrgUnitKindInput): Promise<OrgUnitKind> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const existing = await this.get<OrgUnitKindRow>(this.sql('org.getOrgUnitKind'), [orgId, input.kind])
    if (existing !== undefined) {
      throw new OrgTreeError(`a kind named "${input.kind}" is already registered`)
    }
    await this.assertKindFields(orgId, input.kind, {
      rank: input.rank,
      allowedParents: input.allowedParents,
      segment: input.segment,
      singletonPerParent: input.singletonPerParent,
    })
    await this.run(this.sql('org.insertOrgUnitKind'), [
      orgId,
      input.kind,
      input.rank,
      JSON.stringify(input.allowedParents),
      input.segment,
      input.singletonPerParent ? 'true' : 'false',
    ])
    return {
      kind: input.kind,
      rank: input.rank,
      allowedParents: [...input.allowedParents],
      segment: input.segment,
      singletonPerParent: input.singletonPerParent,
    }
  }

  /**
   * Change a kind's rank, allowed parents, segment or singleton flag.
   *
   * An absent field keeps its current value: a partial edit never silently
   * resets the rest of the kind. The `org` kind is the root of every path, so
   * it is never redefined.
   * @param scope - the tenant.
   * @param kind - the kind's name.
   * @param input - the fields to change.
   * @returns the kind, after the change.
   */
  async updateOrgUnitKind(scope: TenantScope, kind: string, input: UpdateOrgUnitKindInput): Promise<OrgUnitKind> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const current = await this.get<OrgUnitKindRow>(this.sql('org.getOrgUnitKind'), [orgId, kind])
    if (current === undefined) throw new OrgTreeError(`no kind named "${kind}" is registered`)
    if (kind === 'org') throw new OrgTreeError('the org kind may not be redefined')
    const rank = input.rank ?? Number(current.rank)
    const allowedParents = input.allowedParents ?? parseAllowedParents(current.allowedParents)
    const segment = input.segment ?? current.segment
    const singletonPerParent = input.singletonPerParent ?? String(current.singletonPerParent) === 'true'
    await this.assertKindFields(orgId, kind, { rank, allowedParents, segment, singletonPerParent })
    if (segment !== current.segment) {
      // The materialized path is parsed back into kinds, so a segment that
      // moves under live nodes would leave every path naming a segment the
      // registry no longer holds.
      const nodes = await this.countUnitsOfKind(orgId, kind)
      if (nodes > 0) {
        throw new OrgTreeError(`the kind "${kind}" still has ${nodes} node(s), so its segment cannot change`)
      }
    }
    if (singletonPerParent && String(current.singletonPerParent) !== 'true') {
      const duplicate = await this.get<{ parentId: string | null }>(
        this.sql('org.duplicateSingleton'),
        [orgId, kind],
      )
      if (duplicate !== undefined) {
        throw new OrgTreeError(
          `the kind "${kind}" still has two nodes under the parent "${duplicate.parentId ?? 'the organization root'}", so it cannot become a singleton`,
        )
      }
    }
    await this.run(this.sql('org.updateOrgUnitKind'), [
      rank,
      JSON.stringify(allowedParents),
      segment,
      singletonPerParent ? 'true' : 'false',
      orgId,
      kind,
    ])
    return { kind, rank, allowedParents: [...allowedParents], segment, singletonPerParent }
  }

  /**
   * Delete a kind.
   *
   * A kind with live nodes is refused: the nodes name it, and the path is
   * parsed back into kinds. The `org` kind is the root of every path and is
   * never deleted.
   * @param scope - the tenant.
   * @param kind - the kind's name.
   * @returns whether the kind was removed.
   */
  async deleteOrgUnitKind(scope: TenantScope, kind: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    if (kind === 'org') throw new OrgTreeError('the org kind may not be deleted')
    const current = await this.get<OrgUnitKindRow>(this.sql('org.getOrgUnitKind'), [orgId, kind])
    if (current === undefined) throw new OrgTreeError(`no kind named "${kind}" is registered`)
    const nodes = await this.countUnitsOfKind(orgId, kind)
    if (nodes > 0) {
      throw new OrgTreeError(`the kind "${kind}" still has ${nodes} node(s), so it cannot be deleted`)
    }
    await this.run(this.sql('org.deleteOrgUnitKind'), [orgId, kind])
    return true
  }

  /**
   * Validate a kind's fields against the registry.
   *
   * @param orgId - the tenant.
   * @param kind - the kind's name.
   * @param fields - the fields to validate.
   */
  private async assertKindFields(orgId: string, kind: string, fields: {
    readonly rank: number
    readonly allowedParents: readonly string[]
    readonly segment: string
    readonly singletonPerParent: boolean
  }): Promise<void> {
    if (typeof kind !== 'string' || !KIND_NAME.test(kind)) {
      throw new OrgTreeError(`the kind name "${kind}" must match ^[a-z][a-z0-9_]*$`)
    }
    if (typeof fields.segment !== 'string' || !KIND_NAME.test(fields.segment)) {
      throw new OrgTreeError(`the segment "${fields.segment}" must match ^[a-z][a-z0-9_]*$`)
    }
    if (!Number.isSafeInteger(fields.rank) || fields.rank < 0) {
      throw new OrgTreeError(`the kind "${kind}" needs a rank of zero or more`)
    }
    const holder = await this.get<{ kind: string }>(
      this.sql('org.kindHoldingSegment'),
      [orgId, fields.segment],
    )
    if (holder !== undefined && holder.kind !== kind) {
      throw new OrgTreeError(`the segment "${fields.segment}" is already used by the kind "${holder.kind}"`)
    }
    const seen = new Set<string>()
    for (const parent of fields.allowedParents) {
      if (parent === kind) {
        throw new OrgTreeError(`the kind "${kind}" may not list itself as an allowed parent`)
      }
      if (seen.has(parent)) {
        throw new OrgTreeError(`the allowed parent "${parent}" is listed twice`)
      }
      seen.add(parent)
      const registered = await this.get<OrgUnitKindRow>(this.sql('org.getOrgUnitKind'), [orgId, parent])
      if (registered === undefined) {
        throw new OrgTreeError(`the allowed parent "${parent}" is not a registered kind`)
      }
    }
    if (kind === 'org') {
      if (fields.allowedParents.length > 0) {
        throw new OrgTreeError('the org kind may not have an allowed parent')
      }
      if (!fields.singletonPerParent) {
        throw new OrgTreeError('the org kind is a singleton under its parent')
      }
    }
  }

  /**
   * How many nodes a kind has.
   * @param orgId - the tenant.
   * @param kind - the kind.
   * @returns the node count.
   */
  private async countUnitsOfKind(orgId: string, kind: string): Promise<number> {
    const row = await this.get<{ count: number | string }>(this.sql('org.unitsOfKind'), [orgId, kind])
    return Number(row?.count ?? 0)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // The generic org units (D80)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a node of any registered kind.
   *
   * The rules are the registry's: the kind must exist, the parent's kind must
   * be one the kind may sit under, and a singleton kind may exist only once
   * under a parent.
   * @param scope - the tenant.
   * @param input - the node.
   * @returns the node, with its materialized path.
   */
  async createOrgUnit(scope: TenantScope, input: CreateOrgUnitInput): Promise<OrgUnit> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    if (typeof input.name !== 'string' || input.name.length === 0) {
      throw new OrgTreeError('a unit needs a name')
    }
    const id = input.id ?? this.id('unit')
    await this.assertParent(orgId, input.kind, input.parentId)
    await this.assertSingleton(orgId, input.kind, input.parentId)
    const segment = await this.segmentFor(orgId, input.parentId, id, input.name)
    const path = await this.unitPath(orgId, input.parentId, id, segment)
    await this.insertUnit(orgId, {
      id,
      parentId: input.parentId,
      kind: input.kind,
      name: input.name,
      segment,
      path,
      ...(input.defaultBudgetTagId !== undefined ? { defaultBudgetTagId: input.defaultBudgetTagId } : {}),
    })
    return {
      id,
      orgId,
      parentId: input.parentId,
      kind: input.kind,
      name: input.name,
      path,
      ...(input.defaultBudgetTagId !== undefined ? { defaultBudgetTagId: input.defaultBudgetTagId } : {}),
    }
  }

  /**
   * The budget tag a key issued under a unit inherits (D83).
   *
   * A deactivated unit has no default: it may not take new credentials.
   * @param scope - the tenant.
   * @param unitId - the node the key names.
   * @returns the tag id, or `undefined` when the unit names none.
   */
  async defaultBudgetTagOf(scope: TenantScope, unitId: string): Promise<string | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ tagId: string | null }>(
      this.sql('org.unitDefaultTag'),
      [orgId, unitId],
    )
    return row?.tagId ?? undefined
  }

  /**
   * Refuse a second node of a singleton kind under the same parent.
   * @param orgId - the tenant.
   * @param kind - the child's kind.
   * @param parentId - the parent.
   */
  private async assertSingleton(orgId: string, kind: string, parentId: string): Promise<void> {
    const rule = await this.get<OrgUnitKindRow>(this.sql('org.getOrgUnitKind'), [orgId, kind])
    if (rule === undefined) throw new OrgTreeError(`no kind named "${kind}" is registered`)
    if (String(rule.singletonPerParent) !== 'true') return
    const existing = await this.get<{ id: string }>(
      this.sql('org.singletonOf'),
      [orgId, kind, parentId],
    )
    if (existing !== undefined) {
      throw new OrgTreeError(
        `the kind "${kind}" may exist only once under a parent, and "${existing.id}" already is one`,
      )
    }
  }

  /**
   * Remove a node.
   *
   * The rules, in order:
   *
   * - a node with children, live keys, a limit or a delegation is **refused**,
   *   naming what holds it;
   * - a node with ledger history is **deactivated**: its row and its history
   *   stay, the ledger rows keep their path snapshot, and the node may not
   *   take new credentials;
   * - a node with no history at all is **deleted**.
   *
   * @param scope - the tenant.
   * @param id - the node's id.
   * @returns what the removal did.
   */
  async removeOrgUnit(scope: TenantScope, id: string): Promise<OrgUnitRemoval> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const unit = await this.get<OrgUnitStateRow>(this.sql('org.unitState'), [orgId, id])
    if (unit === undefined) throw new OrgTreeError(`no org unit with the id "${id}"`)
    if (unit.kind === 'org') throw new OrgTreeError('the organization root cannot be deleted')
    const holds: string[] = []
    const children = await this.countRows(this.sql('org.childUnits'), [orgId, id])
    if (children > 0) holds.push(`${children} child unit${children === 1 ? '' : 's'}`)
    const liveKeys = await this.liveKeysOf(orgId, { id, path: unit.path })
    if (liveKeys > 0) holds.push(`${liveKeys} live key${liveKeys === 1 ? '' : 's'}`)
    const limits = await this.countRows(this.sql('org.unitBudgetLimits'), [orgId, id])
    if (limits > 0) holds.push('a budget limit')
    const rateLimits = await this.countRows(this.sql('org.unitRateLimits'), [orgId, id])
    if (rateLimits > 0) holds.push('a rate limit')
    const delegations = await this.countRows(this.sql('org.unitDelegations'), [orgId, id])
    if (delegations > 0) holds.push('a delegation')
    if (holds.length > 0) {
      throw new OrgTreeError(`the org unit "${id}" cannot be deleted: it holds ${holds.join(', ')}`)
    }
    if (await this.hasLedgerHistory(orgId, unit.path)) {
      const disabledAt = this.now()
      await this.run(this.sql('org.disableUnit'), [disabledAt, orgId, id])
      return { outcome: 'deactivated', id, path: unit.path, disabledAt }
    }
    await this.run(this.sql('org.deleteUnit.2'), [orgId, id, `${unit.path}/%`])
    return { outcome: 'deleted', id, path: unit.path }
  }

  /**
   * Refuse a credential that names a deactivated node.
   *
   * A deactivated node keeps its history but may not take new credentials.
   * A node that does not exist is left to the admission check (D85): the
   * control plane is not where a credential's path is resolved.
   * @param scope - the tenant.
   * @param unitId - the node the credential names.
   */
  async assertUnitActive(scope: TenantScope, unitId: string): Promise<void> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ disabledAt: string | null }>(this.sql('org.unitState'), [orgId, unitId])
    if (row === undefined) return
    if (row.disabledAt !== null && row.disabledAt !== undefined) {
      throw new OrgTreeError(`the org unit "${unitId}" is deactivated and cannot hold new keys`)
    }
  }

  /**
   * Resolve a credential's materialized path to an existing, active node.
   *
   * `keys create --unit` used to store any string: a bare UUID or a path that
   * names nothing was accepted, and the next bundle install failed closed,
   * disabling every key in the policy. A path is only legal when it is the
   * materialized path the tree itself wrote, so the writer validates it here,
   * against the same rows admission reads.
   * @param scope - the tenant.
   * @param path - the supplied materialized path.
   * @returns the node id the path names.
   * @throws {GatewayError} `invalid_unit_path` when the path is malformed or
   *   names no node; `OrgTreeError` when the node is deactivated.
   */
  async resolveUnitPath(scope: TenantScope, path: string): Promise<string> {
    const orgId = this.requireOrg(scope)
    // The root node is seeded lazily; validate against a materialized tree so
    // a key at the organization root (path === orgId) resolves on a fresh
    // store instead of depending on some earlier tree operation.
    await this.ensureTree(orgId)
    const segments = path.split('/')
    const shape = `"${orgId}/<segment>/<id>" (the organization id, then each node's segment and id)`
    if (path.length === 0 || segments.some(segment => segment.length === 0) || segments[0] !== orgId) {
      throw new GatewayError(
        'invalid_request',
        `the key's unit path "${path}" is not a materialized org path; expected ${shape}`,
        { code: 'invalid_unit_path', path, expected: `${orgId}/<segment>/<id>` },
      )
    }
    const row = await this.get<{ id: string; disabledAt: string | null }>(
      this.sql('org.unitByPath'),
      [orgId, path],
    )
    if (row === undefined) {
      throw new GatewayError(
        'invalid_request',
        `the key's unit path "${path}" names no org unit; expected the materialized path of an existing unit, ${shape}`,
        { code: 'invalid_unit_path', path, expected: `${orgId}/<segment>/<id>` },
      )
    }
    if (row.disabledAt !== null && row.disabledAt !== undefined) {
      throw new OrgTreeError(`the org unit "${row.id}" is deactivated and cannot hold new keys`)
    }
    return row.id
  }

  /**
   * How many live keys name a node.
   * @param orgId - the tenant.
   * @param unit - the node.
   * @returns the live key count.
   */
  private async liveKeysOf(orgId: string, unit: { readonly id: string; readonly path: string }): Promise<number> {
    const records = await this.listKeyRecords({ orgId })
    let live = 0
    for (const record of records) {
      if (record.disabled) continue
      if (namesUnit(record, unit)) live += 1
    }
    return live
  }

  /**
   * Whether a node's subtree has ever carried spend.
   *
   * The ledger row is the authority: it keeps the path it was written with,
   * so the search is a prefix test on that snapshot. A node that has carried
   * spend is deactivated, never deleted — a closed period must not lose its
   * charge.
   * @param orgId - the tenant.
   * @param path - the node's materialized path.
   * @returns whether the ledger holds rows for the node or beneath it.
   */
  private async hasLedgerHistory(orgId: string, path: string): Promise<boolean> {
    // The SQL is a superset filter (the JSON rendering differs between the
    // two dialects); the exact test is the one below.
    const rows = await this.all<{ payload: string | LedgerRecord }>(
      this.sql('ledger.usagePayloadsForPath'),
      [orgId, `%"path":%"${path}%`],
    )
    const prefix = `${path}/`
    for (const row of rows) {
      const record = typeof row.payload === 'string' ? JSON.parse(row.payload) as LedgerRecord : row.payload
      const attributed = record.attribution?.path
      if (attributed === undefined) continue
      if (attributed === path || attributed.startsWith(prefix)) return true
    }
    return false
  }

  /**
   * Count the rows a statement names.
   * @param sql - the statement.
   * @param params - the statement's parameters.
   * @returns the count.
   */
  private async countRows(sql: string, params: readonly unknown[]): Promise<number> {
    const row = await this.get<{ count: number | string }>(sql, params)
    return Number(row?.count ?? 0)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Cost centres
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a cost centre.
   * @param scope - the tenant.
   * @param input - the cost centre.
   * @returns the cost centre.
   */
  async createCostCentre(scope: TenantScope, input: CreateCostCentreInput): Promise<CostCentre> {
    const orgId = this.requireOrg(scope)
    if (input.code.length === 0) throw new Error('a cost centre needs a code')
    const id = input.id ?? this.id('cc')
    if (input.parentId !== undefined) {
      await this.assertCostCentreParent(orgId, id, input.parentId)
    }
    await this.run(this.sql('org.createCostCentre'), [id, orgId, input.code, input.name, input.parentId ?? null])
    return {
      id,
      orgId,
      code: input.code,
      name: input.name,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
    }
  }

  /**
   * Refuse a cost-centre parent that does not exist or would close a cycle.
   *
   * A self-parent makes the node unreachable from the tree's roots, so it
   * vanishes from the tree while `listCostCentres` still returns it. The walk
   * is bounded by the visited set, so pre-existing bad data produces a refusal
   * @param orgId - the tenant.
   * @param id - the node being created.
   * @param parentId - the parent it names.
   */
  private async assertCostCentreParent(orgId: string, id: string, parentId: string): Promise<void> {
    if (parentId === id) throw new Error('a cost centre may not be its own parent')
    const visited = new Set<string>()
    let current: string | undefined = parentId
    while (current !== undefined) {
      if (current === id) throw new Error('a cost centre may not be its own ancestor')
      if (visited.has(current)) throw new Error('the cost-centre hierarchy already contains a cycle')
      visited.add(current)
      const row: { readonly parentId?: string | null } | undefined = await this.get<{ parentId?: string | null }>(
        this.sql('org.assertCostCentreParent'),
        [orgId, current],
      )
      if (row === undefined) throw new Error(`no cost centre with the id "${current}"`)
      current = row.parentId ?? undefined
    }
  }

  /**
   * List a tenant's cost centres.
   * @param scope - the tenant.
   * @returns the cost centres.
   */
  async listCostCentres(scope: TenantScope): Promise<CostCentre[]> {
    const orgId = this.requireOrg(scope)
    return this.all<CostCentre>(this.sql('org.listCostCentres'), [orgId])
  }

  /**
   * The cost-centre tree.
   * @param scope - the tenant.
   * @returns the cost centres, nested by parent.
   */
  async costCentreTree(scope: TenantScope): Promise<CostCentreNode[]> {
    const centres = await this.listCostCentres(scope)
    const byId = new Map(centres.map(centre => [centre.id, centre]))
    /** A mutable node, so the tree can be built in place. */
    interface MutableNode {
      readonly id: string
      readonly orgId: string
      readonly code: string
      readonly name: string
      readonly parentId?: string
      children: MutableNode[]
    }
    const nodes = new Map<string, MutableNode>()
    const roots: MutableNode[] = []
    for (const centre of centres) {
      nodes.set(centre.id, { ...centre, children: [] })
    }
    for (const centre of centres) {
      const node = nodes.get(centre.id)!
      if (centre.parentId !== undefined && byId.has(centre.parentId)) {
        nodes.get(centre.parentId)!.children.push(node)
      } else {
        roots.push(node)
      }
    }
    return roots as CostCentreNode[]
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Delegations
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a delegation.
   * @param scope - the tenant.
   * @param input - the delegation.
   * @returns the delegation.
   */
  async createDelegation(scope: TenantScope, input: {
    readonly id?: string
    readonly principalId: string
    readonly scopeUnitId?: string
    readonly capability?: ConsoleRole
  }): Promise<Delegation> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    // D84: an omitted scope is the organization root, which is the
    // organization-wide grant.
    const scopeUnitId = input.scopeUnitId ?? orgId
    if (typeof input.principalId !== 'string' || input.principalId.length === 0) {
      throw new OrgTreeError('a delegation needs a principal')
    }
    await this.assertDelegationTarget(orgId, scopeUnitId)
    const capability: ConsoleRole = input.capability ?? 'operator'
    if (!isConsoleRole(capability)) {
      throw new OrgTreeError(`"${String(capability)}" is not a console role; use ${CONSOLE_ROLES.join(', ')}`)
    }
    const id = input.id ?? this.id('del')
    await this.run(
      this.sql('org.createDelegation'),
      [id, orgId, input.principalId, scopeUnitId, capability],
    )
    return { id, orgId, principalId: input.principalId, scopeUnitId, capability }
  }

  /**
   * Refuse a delegation whose scope names nothing.
   *
   * D84: the scope is one node, of **any** kind. The capability is the
   * principal's, so there is no role shape to check here — only that the node
   * exists, that it is not deactivated, and that it belongs to this tenant.
   * @param orgId - the tenant.
   * @param scopeUnitId - the node whose subtree the grant covers.
   */
  private async assertDelegationTarget(orgId: string, scopeUnitId: string): Promise<void> {
    const unit = await this.get<{ kind: string; disabledAt: string | null }>(
      this.sql('org.unitForDelegation'),
      [orgId, scopeUnitId],
    )
    if (unit === undefined) throw new OrgTreeError(`no org unit with the id "${scopeUnitId}"`)
    if (unit.disabledAt !== null) {
      throw new OrgTreeError(`the org unit "${scopeUnitId}" is deactivated and may not take a new delegation`)
    }
  }

  /**
   * List a tenant's delegations.
   * @param scope - the tenant.
   * @returns the delegations.
   */
  async listDelegations(scope: TenantScope): Promise<Delegation[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      id: string
      orgId: string
      principalId: string
      scopeUnitId: string
      capability: ConsoleRole
    }>(
      this.sql('org.listDelegations'),
      [orgId],
    )
    return rows.map(row => ({
      id: row.id,
      orgId: row.orgId,
      principalId: row.principalId,
      scopeUnitId: row.scopeUnitId,
      capability: row.capability,
    }))
  }

  /**
   * The delegations a principal holds.
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @returns the delegations.
   */
  async delegationsOf(scope: TenantScope, principalId: string): Promise<Delegation[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      id: string
      orgId: string
      principalId: string
      scopeUnitId: string
      capability: ConsoleRole
    }>(
      this.sql('org.delegationsOf'),
      [orgId, principalId],
    )
    return rows.map(row => ({
      id: row.id,
      orgId: row.orgId,
      principalId: row.principalId,
      scopeUnitId: row.scopeUnitId,
      capability: row.capability,
    }))
  }

  /**
   * Delete one delegation without changing the principal's lifecycle state.
   *
   * The deletion and a recovery snapshot commit in the same transaction. The
   * API clears that snapshot only after it has invalidated the target's
   * sessions and published the refreshed policy, so a retry can finish a
   * revocation whose grant row is already gone.
   * @param scope - the tenant.
   * @param id - the delegation's id.
   * @returns whether the delegation existed.
   */
  async deleteDelegation(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    return this.database.transaction(async () => {
      const row = await this.get<{
        id: string
        orgId: string
        principalId: string
        scopeUnitId: string
        capability: ConsoleRole
      }>(this.sql('org.delegationRevocationTarget'), [orgId, id])
      if (row === undefined) return false
      // A recreated grant may share an id with an unfinished revocation; the
      // current row is the authority for what deleting it now has to undo.
      await this.run(this.sql('org.clearDelegationRevocation'), [orgId, id])
      await this.run(
        this.sql('org.insertDelegationRevocation'),
        [row.orgId, row.id, row.principalId, row.scopeUnitId, row.capability, this.now()],
      )
      const changes = await this.run(
        rewritePlaceholders(deleteTenantRow('delegations'), this.database.dialect),
        [orgId, id],
      )
      return changes > 0
    })
  }

  /** The durable recovery snapshot for a deleted grant, when one is pending. */
  async pendingDelegationRevocation(scope: TenantScope, id: string): Promise<Delegation | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{
      id: string
      orgId: string
      principalId: string
      scopeUnitId: string
      capability: ConsoleRole
    }>(this.sql('org.pendingDelegationRevocation'), [orgId, id])
    if (row === undefined) return undefined
    return {
      id: row.id,
      orgId: row.orgId,
      principalId: row.principalId,
      scopeUnitId: row.scopeUnitId,
      capability: row.capability,
    }
  }

  /** Clear a recovery snapshot after every external revocation effect succeeded. */
  async completeDelegationRevocation(scope: TenantScope, delegation: Delegation): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(
      this.sql('org.completeDelegationRevocation'),
      [orgId, delegation.id, delegation.principalId],
    )
  }

  /**
   * One principal's lifecycle state, or `undefined` when no row exists (active).
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @returns the status row, when one was written.
   */
  async principalStatus(scope: TenantScope, principalId: string): Promise<PrincipalStatusRecord | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{
      status: 'active' | 'revoked'
      revokedAt: string | null
      reason: string | null
      updatedBy: string
      updatedAt: string
    }>(this.sql('identity.getPrincipalStatus'), [orgId, principalId])
    if (row === undefined) return undefined
    return {
      orgId,
      principalId,
      status: row.status,
      ...(row.revokedAt === null ? {} : { revokedAt: row.revokedAt }),
      ...(row.reason === null ? {} : { reason: row.reason }),
      updatedBy: row.updatedBy,
      updatedAt: row.updatedAt,
    }
  }

  /**
   * Write one principal's lifecycle state. A response never changes a role.
   * @param scope - the tenant.
   * @param input - principal, status, optional reason and actor.
   * @returns the persisted row.
   */
  async setPrincipalStatus(scope: TenantScope, input: SetPrincipalStatusInput): Promise<PrincipalStatusRecord> {
    const orgId = this.requireOrg(scope)
    if (typeof input.principalId !== 'string' || input.principalId.length === 0) {
      throw new OrgTreeError('a principal status needs a principal')
    }
    if (input.status !== 'active' && input.status !== 'revoked') {
      throw new OrgTreeError('a principal status must be active or revoked')
    }
    const now = this.now()
    const revokedAt = input.status === 'revoked' ? now : null
    await this.run(this.sql('identity.upsertPrincipalStatus'), [
      orgId,
      input.principalId,
      input.status,
      revokedAt,
      input.reason ?? null,
      input.updatedBy,
      now,
    ])
    return {
      orgId,
      principalId: input.principalId,
      status: input.status,
      ...(revokedAt === null ? {} : { revokedAt }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      updatedBy: input.updatedBy,
      updatedAt: now,
    }
  }

  /**
   * Every principal with an explicit status, for the delegation projection.
   * @param scope - the tenant.
   * @returns the rows, ordered by principal.
   */
  async listPrincipalStatuses(scope: TenantScope): Promise<readonly PrincipalStatusRecord[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      principalId: string
      status: 'active' | 'revoked'
      revokedAt: string | null
      reason: string | null
      updatedBy: string
      updatedAt: string
    }>(this.sql('identity.listPrincipalStatuses'), [orgId])
    return rows.map(row => ({
      orgId,
      principalId: row.principalId,
      status: row.status,
      ...(row.revokedAt === null ? {} : { revokedAt: row.revokedAt }),
      ...(row.reason === null ? {} : { reason: row.reason }),
      updatedBy: row.updatedBy,
      updatedAt: row.updatedAt,
    }))
  }

  /**
   * Delete a row by its tenant-scoped primary key.
   * @param table - the table.
   * @param orgId - the tenant.
   * @param id - the row's id.
   * @returns whether a row was deleted.
   */
  private async deleteWhere(table: string, orgId: string, id: string): Promise<boolean> {
    const changes = await this.database.run(
      rewritePlaceholders(deleteTenantRow(table), this.database.dialect),
      [orgId, id],
    )
    return changes > 0
  }

  /**
   * Read the id of one row, tenant-scoped.
   * @param table - the table.
   * @param orgId - the tenant.
   * @param id - the row's id.
   * @returns whether the row exists.
   */
  async exists(table: string, orgId: string, id: string): Promise<boolean> {
    const row = await this.get<IdRow>(tenantRowExists(table), [orgId, id])
    return row !== undefined
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SCIM provisioning
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Load a tenant's provisioned SCIM directory.
   * @param scope - the tenant.
   * @returns the snapshot, or `undefined` when nothing was provisioned.
   */
  async loadScim(scope: TenantScope): Promise<ScimSnapshot | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ payload: string | ScimSnapshot }>(
      this.sql('identity.loadScim'),
      [orgId],
    )
    if (row === undefined) return undefined
    // SQLite stores JSON as text; Postgres' JSONB driver may hand back an
    // object. Both are the same snapshot.
    return typeof row.payload === 'string' ? JSON.parse(row.payload) as ScimSnapshot : row.payload
  }

  /**
   * Persist a tenant's provisioned SCIM directory.
   *
   * One row per tenant. The directory is a document, and a per-user row set
   * would need a diff on every PATCH for no benefit at this size; the
   * storage-shape review is where that changes.
   * @param scope - the tenant.
   * @param snapshot - the directory's snapshot.
   */
  async saveScim(scope: TenantScope, snapshot: ScimSnapshot): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(
      this.sql('identity.saveScim'),
      [orgId, JSON.stringify(snapshot)],
    )
  }

  /**
   * Read a principal's stored console credential.
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @returns the Argon2id hash and salt, or `undefined` when none is set.
   */
  async getUserCredential(scope: TenantScope, principalId: string): Promise<StoredCredential | undefined> {
    const orgId = this.requireOrg(scope)
    if (principalId.trim().length === 0) return undefined
    return await this.get<StoredCredential>(
      this.sql('identity.getUserCredential'),
      [orgId, principalId],
    )
  }

  /**
   * Store a principal's console credential hash, replacing an earlier one.
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @param credential - the hash, salt and update instant.
   */
  async saveUserCredential(
    scope: TenantScope,
    principalId: string,
    credential: StoredCredential,
  ): Promise<void> {
    const orgId = this.requireOrg(scope)
    if (principalId.trim().length === 0) throw new Error('a credential needs a principal id')
    await this.run(
      this.sql('identity.saveUserCredential'),
      [orgId, principalId, credential.hash, credential.salt, credential.updatedAt],
    )
  }

  /**
   * Read a tenant's content-egress guardrail policy.
   *
   * The policy is carried in the signed policy bundle (as `extraConfig.guardrail`)
   * so a data plane applies an edit without a restart. It is stored as one JSON
   * document per tenant; the shape is validated by the API before it is saved.
   * @param scope - the tenant.
   * @returns the policy document, or `undefined` when none was set.
   */
  async loadGuardrailPolicy(scope: TenantScope): Promise<Record<string, unknown> | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ payload: string | Record<string, unknown> }>(
      this.sql('identity.loadGuardrailPolicy'),
      [orgId],
    )
    if (row === undefined) return undefined
    // SQLite returns JSON as text; a Postgres JSONB driver may return an object.
    return typeof row.payload === 'string'
      ? JSON.parse(row.payload) as Record<string, unknown>
      : row.payload
  }

  /**
   * Persist a tenant's content-egress guardrail policy.
   * @param scope - the tenant.
   * @param policy - the validated policy document.
   */
  async saveGuardrailPolicy(scope: TenantScope, policy: unknown): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(
      this.sql('identity.saveGuardrailPolicy'),
      [orgId, JSON.stringify(policy), this.now()],
    )
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Budget tags, limits, exceptions, and the config version
  // ─────────────────────────────────────────────────────────────────────────

  /** One limit row, as SQL returns it. */
  private async readLimit(orgId: string, id: string): Promise<StoredBudgetLimit | undefined> {
    const row = await this.get<{
      id: string
      targetKind: BudgetTargetKind
      targetId: string
      budgetWindow: BudgetWindowName
      warnMicros: number | null
      hardMicros: number | null
      anchorAt: string
      createdAt: string
    }>(
      this.sql('budget.readLimit'),
      [orgId, id],
    )
    if (row === undefined) return undefined
    return {
      id: row.id,
      orgId,
      targetKind: row.targetKind,
      targetId: row.targetId,
      window: row.budgetWindow,
      ...(row.warnMicros !== null ? { warnMicros: Number(row.warnMicros) } : {}),
      ...(row.hardMicros !== null ? { hardMicros: Number(row.hardMicros) } : {}),
      anchorAt: row.anchorAt,
      createdAt: row.createdAt,
    }
  }

  /**
   * Bump a tenant's budget config version.
   *
   * Called inside the write's transaction. The data plane's reload is
   * event-driven; this number is what lets it decide that a delivered snapshot
   * is newer than the one it holds.
   * @param orgId - the tenant.
   * @returns the new version.
   */
  private async bumpBudgetVersion(orgId: string): Promise<number> {
    await this.run(
      this.sql('budget.bumpBudgetVersion'),
      [orgId, this.now()],
    )
    const row = await this.get<{ version: number }>(
      this.sql('budget.bumpBudgetVersion.2'),
      [orgId],
    )
    return Number(row?.version ?? 1)
  }

  /**
   * Read a tenant's budget config version.
   * @param scope - the tenant.
   * @returns the version, 0 when nothing was ever written.
   */
  async budgetVersion(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ version: number }>(
      this.sql('budget.budgetVersion'),
      [orgId],
    )
    return Number(row?.version ?? 0)
  }

  /**
   * Set the organization's IANA timezone for daily and monthly windows.
   * @param scope - the tenant.
   * @param timezone - the IANA name.
   * @returns the new config version.
   */
  async setBudgetTimezone(scope: TenantScope, timezone: string): Promise<number> {
    const orgId = this.requireOrg(scope)
    if (!isValidTimeZone(timezone)) {
      throw new Error(`"${timezone}" is not an IANA timezone`)
    }
    return this.database.transaction(async () => {
      await this.run(
        this.sql('budget.setBudgetTimezone'),
        [orgId, timezone, this.now()],
      )
      const row = await this.get<{ version: number }>(
        this.sql('budget.setBudgetTimezone.2'),
        [orgId],
      )
      return Number(row?.version ?? 1)
    })
  }

  /**
   * Register a budget tag.
   *
   * A tag is flat and registered on purpose: a typo in a key's tag fails to
   * resolve rather than creating a shadow budget (D27).
   * @param scope - the tenant.
   * @param input - the tag.
   * @returns the tag.
   */
  async createBudgetTag(scope: TenantScope, input: CreateBudgetTagInput): Promise<{
    readonly orgId: string
    readonly id: string
    readonly name: string
    readonly createdAt: string
  }> {
    const orgId = this.requireOrg(scope)
    if (typeof input.name !== 'string' || input.name.length === 0) {
      throw new Error('a budget tag needs a name')
    }
    // Names are unique per tenant. The UNIQUE constraint is the last line of
    // defence; check here so a duplicate is a domain error, not a SQL error,
    // and a refused write cannot move the budget generation.
    const existing = await this.get<{ id: string }>(
      this.sql('budget.findBudgetTagByName'),
      [orgId, input.name],
    )
    if (existing !== undefined) throw new Error('a budget tag with this name already exists')
    const id = input.id ?? this.id('btag')
    const createdAt = this.now()
    await this.database.transaction(async () => {
      await this.run(
        this.sql('budget.createBudgetTag'),
        [orgId, id, input.name, createdAt],
      )
      await this.bumpBudgetVersion(orgId)
    })
    return { orgId, id, name: input.name, createdAt }
  }

  /**
   * List the tenant's budget tags.
   * @param scope - the tenant.
   * @returns the tags.
   */
  async listBudgetTags(scope: TenantScope): Promise<Array<{
    readonly orgId: string
    readonly id: string
    readonly name: string
    readonly createdAt: string
  }>> {
    const orgId = this.requireOrg(scope)
    return this.all(
      this.sql('budget.listBudgetTags'),
      [orgId],
    )
  }

  /**
   * Delete a budget tag.
   *
   * Two guards, both of them a live reference:
   *
   * 1. **A key** that carries the tag: the tag is an independent AND gate
   *    on every request the key makes, so deleting it would silently stop
   *    enforcing a budget the operator still believes in.
   * 2. **A limit** that targets it (D32): deleting the tag under a live budget
   *    would orphan the threshold.
   *
   * Both are `invalid_request` with a stable `details.code`, so the admin route
   * answers `400` with a body rather than a `500`. A tag with neither is
   * deletable.
   * @param scope - the tenant.
   * @param id - the tag id.
   * @returns whether the tag existed.
   * @throws {GatewayError} `invalid_request`, `budget_tag_referenced` while a
   * key carries the tag, or `budget_tag_has_limit` while a limit targets it.
   */
  async deleteBudgetTag(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    const keyIds = await this.keysReferencingValue(scope, 'budget_tag', id)
    if (keyIds.length > 0) {
      const shown = keyIds.slice(0, 20)
      const more = keyIds.length > shown.length ? ` and ${keyIds.length - shown.length} more` : ''
      throw new GatewayError(
        'invalid_request',
        `the budget tag "${id}" is still carried by ${keyIds.length} key(s): ${shown.join(', ')}${more}`,
        { code: 'budget_tag_referenced', count: keyIds.length, keyIds: shown },
      )
    }
    const limit = await this.get<IdRow>(
      this.sql('budget.deleteBudgetTag'),
      [orgId, id],
    )
    if (limit !== undefined) {
      throw new GatewayError(
        'invalid_request',
        'the budget tag still has a limit',
        { code: 'budget_tag_has_limit', tagId: id },
      )
    }
    return this.database.transaction(async () => {
      const removed = await this.run(this.sql('budget.deleteBudgetTag.2'), [orgId, id])
      if (removed > 0) await this.bumpBudgetVersion(orgId)
      return removed > 0
    })
  }

  /** Refuse a target that does not exist with the right kind. */
  private async assertBudgetTarget(orgId: string, kind: BudgetTargetKind, id: string): Promise<void> {
    if (kind === 'unit') {
      await this.ensureTree(orgId)
      const unit = await this.get<IdRow>(this.sql('budget.assertBudgetTarget'), [orgId, id])
      if (unit === undefined) throw new Error(`no org unit with the id "${id}"`)
      return
    }
    if (kind === 'budget_tag') {
      const tag = await this.get<IdRow>(this.sql('budget.assertBudgetTarget.2'), [orgId, id])
      if (tag === undefined) throw new Error(`no budget tag with the id "${id}"`)
      return
    }
    if (kind === 'key') {
      const key = await this.get<IdRow>(this.sql('budget.assertBudgetTarget.3'), [orgId, id])
      if (key === undefined) throw new Error(`no virtual key with the id "${id}"`)
      return
    }
    // A principal id can be an OIDC subject that SCIM never provisioned, so it
    // is accepted as an opaque non-empty id (D-BILL-6).
    if (id.trim().length === 0) throw new Error('a principal target needs a principal id')
  }


  /**
   * Refuse a limit that would break its parent's ceiling (D82).
   *
   * A unit's limit is a ceiling for its **whole** subtree. A child's hard
   * threshold may not exceed the parent's unallocated remainder, and the walk
   * continues up the ancestor chain so a node whose own parent has no limit
   * still respects the nearest ancestor that does.
   *
   * `E(parent)` is the parent's own capacity when it has one, and otherwise
   * the grandparent's remainder — which is why an uncapped parent does not
   * break the chain: the grandparent iteration compares this limit against the
   * grandparent's remainder minus the parent's siblings.
   *
   * An **uncapped sibling is permissive** (D82): it contributes zero to the
   * reserved total, so it may still consume the remainder at runtime. What
   * this check prevents is one child *declaring* a limit larger than the room
   * its parent actually has left.
   * @param orgId - the tenant.
   * @param targetId - the unit the limit binds to.
   * @param window - the window the limit applies to; each window is independent.
   * @param hardMicros - the hard threshold being written, when there is one.
   */
  private async assertCeiling(
    orgId: string,
    targetId: string,
    window: BudgetWindowName,
    hardMicros: number | undefined,
  ): Promise<void> {
    if (hardMicros === undefined) return
    await this.ensureTree(orgId)
    let node = await this.unitOf(orgId, targetId)
    if (node === undefined) return
    while (node.parentId !== undefined) {
      const parentId = node.parentId
      const parentCap = await this.hardOf(orgId, parentId, window)
      if (parentCap !== undefined) {
        const siblings = await this.reservedUnder(orgId, parentId, window, targetId)
        const available = parentCap - siblings
        if (hardMicros > available) {
          throw new Error(
            `the limit for "${targetId}" (${hardMicros} micros, ${window}) exceeds its parent's unallocated remainder `
            + `of ${available} micros: "${parentId}" allows ${parentCap} and its other children reserve ${siblings}`,
          )
        }
      }
      node = await this.unitOf(orgId, parentId)
      if (node === undefined) return
    }
  }

  /** The hard threshold of a unit's limit in one window, when it has one. */
  private async hardOf(orgId: string, unitId: string, window: BudgetWindowName): Promise<number | undefined> {
    const row = await this.get<{ hardMicros: number | null }>(
      this.sql('org.budgetHard'),
      [orgId, unitId, window],
    )
    return row?.hardMicros ?? undefined
  }

  /** What a parent's other children reserve in one window. */
  private async reservedUnder(
    orgId: string,
    parentId: string,
    window: BudgetWindowName,
    excludeUnitId: string | undefined,
  ): Promise<number> {
    const row = await this.get<{ reserved: number | null }>(
      this.sql('org.budgetReservedUnder'),
      [orgId, window, parentId, excludeUnitId ?? ''],
    )
    return row?.reserved ?? 0
  }

  /**
   * Create a limit.
   *
   * `anchorAt` is fixed here and never updated: editing a threshold must not
   * reset a 5-hour window.
   * @param scope - the tenant.
   * @param input - the limit.
   * @returns the stored limit.
   */
  async createBudgetLimit(scope: TenantScope, input: CreateBudgetLimitInput): Promise<StoredBudgetLimit> {
    const orgId = this.requireOrg(scope)
    if (!isBudgetTargetKind(input.targetKind)) throw new Error('a limit needs a known target kind')
    if (!isBudgetWindow(input.window)) throw new Error('a limit needs a known window')
    if (typeof input.targetId !== 'string' || input.targetId.length === 0) throw new Error('a limit needs a target id')
    if (input.warnMicros === undefined && input.hardMicros === undefined) {
      throw new Error('a limit needs a warning or a hard threshold')
    }
    for (const value of [input.warnMicros, input.hardMicros]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new Error('a budget threshold must be a non-negative integer of micros')
      }
    }
    if (input.warnMicros !== undefined && input.hardMicros !== undefined && input.warnMicros >= input.hardMicros) {
      throw new Error('a warning threshold must be below the hard threshold')
    }
    await this.assertBudgetTarget(orgId, input.targetKind, input.targetId)
    if (input.targetKind === 'unit') {
      await this.assertCeiling(orgId, input.targetId, input.window, input.hardMicros)
    }

    const now = new Date(this.now())
    const anchorAt = input.anchorAt ?? anchorAtFor(now)
    if (Number.isNaN(Date.parse(anchorAt))) throw new Error('the anchor is not an ISO 8601 instant')
    const id = input.id ?? this.id('blim')
    const createdAt = now.toISOString()
    await this.database.transaction(async () => {
      await this.run(
        this.sql('budget.createBudgetLimit'),
        [
          orgId, id, input.targetKind, input.targetId, input.window,
          input.warnMicros ?? null, input.hardMicros ?? null, anchorAt, createdAt,
        ],
      )
      await this.bumpBudgetVersion(orgId)
    })
    return {
      id,
      orgId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      window: input.window,
      ...(input.warnMicros !== undefined ? { warnMicros: input.warnMicros } : {}),
      ...(input.hardMicros !== undefined ? { hardMicros: input.hardMicros } : {}),
      anchorAt,
      createdAt,
    }
  }

  /**
   * List a tenant's limits.
   * @param scope - the tenant.
   * @returns the limits.
   */
  async listBudgetLimits(scope: TenantScope): Promise<StoredBudgetLimit[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      id: string
      targetKind: BudgetTargetKind
      targetId: string
      budgetWindow: BudgetWindowName
      warnMicros: number | null
      hardMicros: number | null
      anchorAt: string
      createdAt: string
    }>(
      this.sql('budget.listBudgetLimits'),
      [orgId],
    )
    return rows.map(row => ({
      id: row.id,
      orgId,
      targetKind: row.targetKind,
      targetId: row.targetId,
      window: row.budgetWindow,
      ...(row.warnMicros !== null ? { warnMicros: Number(row.warnMicros) } : {}),
      ...(row.hardMicros !== null ? { hardMicros: Number(row.hardMicros) } : {}),
      anchorAt: row.anchorAt,
      createdAt: row.createdAt,
    }))
  }

  /**
   * List a tenant's RPM/TPM limits.
   * @param scope - the tenant.
   * @returns the rate limits.
   */
  async listRateLimits(scope: TenantScope): Promise<StoredRateLimit[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      id: string
      targetKind: BudgetTargetKind
      targetId: string
      rpm: number | null
      tpm: number | null
      createdAt: string
    }>(
      this.sql('budget.listRateLimits'),
      [orgId],
    )
    return rows.map(row => ({
      id: row.id,
      orgId,
      targetKind: row.targetKind,
      targetId: row.targetId,
      ...(row.rpm !== null ? { rpm: Number(row.rpm) } : {}),
      ...(row.tpm !== null ? { tpm: Number(row.tpm) } : {}),
      createdAt: row.createdAt,
    }))
  }

  /**
   * Create one RPM/TPM limit.
   * @param scope - the tenant.
   * @param input - the target and values.
   * @returns the stored limit.
   */
  async createRateLimit(scope: TenantScope, input: CreateRateLimitInput): Promise<StoredRateLimit> {
    const orgId = this.requireOrg(scope)
    if (!isBudgetTargetKind(input.targetKind)) throw new Error('a rate limit needs a known target kind')
    if (typeof input.targetId !== 'string' || input.targetId.length === 0) throw new Error('a rate limit needs a target id')
    for (const value of [input.rpm, input.tpm]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new Error('an RPM or TPM limit must be a positive integer')
      }
    }
    if (input.rpm === undefined && input.tpm === undefined) {
      throw new Error('a rate limit needs an RPM or a TPM value')
    }
    await this.assertBudgetTarget(orgId, input.targetKind, input.targetId)
    const id = input.id ?? this.id('rlim')
    const createdAt = this.now()
    await this.database.transaction(async () => {
      await this.run(
        this.sql('budget.createRateLimit'),
        [orgId, id, input.targetKind, input.targetId, input.rpm ?? null, input.tpm ?? null, createdAt],
      )
      await this.bumpBudgetVersion(orgId)
    })
    return {
      id,
      orgId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      ...(input.rpm !== undefined ? { rpm: input.rpm } : {}),
      ...(input.tpm !== undefined ? { tpm: input.tpm } : {}),
      createdAt,
    }
  }

  /**
   * Update one RPM/TPM limit; `null` removes a value.
   * @param scope - the tenant.
   * @param id - the limit.
   * @param input - the new values.
   * @returns the updated limit, or `undefined` when it does not exist.
   */
  async updateRateLimit(
    scope: TenantScope,
    id: string,
    input: UpdateRateLimitInput,
  ): Promise<StoredRateLimit | undefined> {
    const orgId = this.requireOrg(scope)
    const current = (await this.listRateLimits(scope)).find(limit => limit.id === id)
    if (current === undefined) return undefined
    const rpm = input.rpm === null ? undefined : input.rpm ?? current.rpm
    const tpm = input.tpm === null ? undefined : input.tpm ?? current.tpm
    for (const value of [rpm, tpm]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new Error('an RPM or TPM limit must be a positive integer')
      }
    }
    if (rpm === undefined && tpm === undefined) {
      throw new Error('a rate limit needs an RPM or a TPM value')
    }
    await this.database.transaction(async () => {
      await this.run(
        this.sql('budget.updateRateLimit'),
        [rpm ?? null, tpm ?? null, orgId, id],
      )
      await this.bumpBudgetVersion(orgId)
    })
    return {
      id: current.id,
      orgId: current.orgId,
      targetKind: current.targetKind,
      targetId: current.targetId,
      createdAt: current.createdAt,
      ...(rpm !== undefined ? { rpm } : {}),
      ...(tpm !== undefined ? { tpm } : {}),
    }
  }

  /**
   * Delete one RPM/TPM limit.
   * @param scope - the tenant.
   * @param id - the limit.
   * @returns whether a row was removed.
   */
  async deleteRateLimit(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    let changed = false
    await this.database.transaction(async () => {
      const removed = await this.run(this.sql('budget.deleteRateLimit'), [orgId, id])
      changed = removed > 0
      if (changed) await this.bumpBudgetVersion(orgId)
    })
    return changed
  }

  /**
   * Update a limit's thresholds.
   *
   * The target, window, and anchor are immutable: changing them would move the
   * counter's identity, and editing a budget must not reset its window.
   * @param scope - the tenant.
   * @param id - the limit.
   * @param input - the new thresholds; `null` removes one.
   * @returns the updated limit, or `undefined` when it does not exist.
   */
  async updateBudgetLimit(
    scope: TenantScope,
    id: string,
    input: UpdateBudgetLimitInput,
  ): Promise<StoredBudgetLimit | undefined> {
    const orgId = this.requireOrg(scope)
    const existing = await this.readLimit(orgId, id)
    if (existing === undefined) return undefined
    const warnMicros = input.warnMicros === undefined ? existing.warnMicros : input.warnMicros ?? undefined
    const hardMicros = input.hardMicros === undefined ? existing.hardMicros : input.hardMicros ?? undefined
    if (warnMicros === undefined && hardMicros === undefined) {
      throw new Error('a limit needs a warning or a hard threshold')
    }
    for (const value of [warnMicros, hardMicros]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new Error('a budget threshold must be a non-negative integer of micros')
      }
    }
    if (warnMicros !== undefined && hardMicros !== undefined && warnMicros >= hardMicros) {
      throw new Error('a warning threshold must be below the hard threshold')
    }
    // A raise is the same question as a create: does the parent still have the
    // room this limit claims (D82)?
    if (existing.targetKind === 'unit' && hardMicros !== undefined) {
      await this.assertCeiling(orgId, existing.targetId, existing.window, hardMicros)
    }
    await this.database.transaction(async () => {
      await this.run(
        this.sql('budget.updateBudgetLimit'),
        [warnMicros ?? null, hardMicros ?? null, orgId, id],
      )
      await this.bumpBudgetVersion(orgId)
    })
    return this.readLimit(orgId, id)
  }

  /**
   * Delete a limit.
   * @param scope - the tenant.
   * @param id - the limit.
   * @returns whether it existed.
   */
  async deleteBudgetLimit(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    return this.database.transaction(async () => {
      const removed = await this.run(this.sql('budget.deleteBudgetLimit'), [orgId, id])
      if (removed > 0) await this.bumpBudgetVersion(orgId)
      return removed > 0
    })
  }

  /**
   * Create a temporary exception.
   * @param scope - the tenant.
   * @param input - the exception.
   * @returns the stored exception.
   */
  async createBudgetException(scope: TenantScope, input: CreateBudgetExceptionInput): Promise<StoredBudgetException> {
    const orgId = this.requireOrg(scope)
    if (!isBudgetTargetKind(input.targetKind)) throw new Error('an exception needs a known target kind')
    if (!isBudgetWindow(input.window)) throw new Error('an exception needs a known window')
    if (!Number.isSafeInteger(input.extraMicros) || input.extraMicros <= 0) {
      throw new Error('an exception needs a positive amount of micros')
    }
    if (typeof input.expiresAt !== 'string' || Number.isNaN(Date.parse(input.expiresAt))) {
      throw new Error('an exception needs an ISO 8601 expiry')
    }
    await this.assertBudgetTarget(orgId, input.targetKind, input.targetId)
    const id = input.id ?? this.id('bexc')
    const createdAt = this.now()
    await this.database.transaction(async () => {
      await this.run(
        this.sql('budget.createBudgetException'),
        [orgId, id, input.targetKind, input.targetId, input.window, input.extraMicros, input.expiresAt, createdAt],
      )
      await this.bumpBudgetVersion(orgId)
    })
    return {
      id,
      orgId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      window: input.window,
      extraMicros: input.extraMicros,
      expiresAt: input.expiresAt,
      createdAt,
    }
  }

  /**
   * List a tenant's exceptions, expired ones included.
   * @param scope - the tenant.
   * @returns the exceptions.
   */
  async listBudgetExceptions(scope: TenantScope): Promise<StoredBudgetException[]> {
    const orgId = this.requireOrg(scope)
    return this.all(
      this.sql('budget.listBudgetExceptions'),
      [orgId],
    )
  }

  /**
   * Delete an exception.
   * @param scope - the tenant.
   * @param id - the exception.
   * @returns whether it existed.
   */
  async deleteBudgetException(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    return this.database.transaction(async () => {
      const removed = await this.run(this.sql('budget.deleteBudgetException'), [orgId, id])
      if (removed > 0) await this.bumpBudgetVersion(orgId)
      return removed > 0
    })
  }

  /**
   * Build the unsigned snapshot the data plane verifies.
   * @param scope - the tenant.
   * @returns the snapshot.
   */
  async budgetSnapshot(scope: TenantScope): Promise<BudgetSnapshot> {
    const orgId = this.requireOrg(scope)
    const [version, settings, tags, limits, rateLimits, exceptions] = await Promise.all([
      this.budgetVersion(scope),
      this.get<{ timezone: string }>(
        this.sql('budget.budgetSnapshot'),
        [orgId],
      ),
      this.listBudgetTags(scope),
      this.listBudgetLimits(scope),
      this.listRateLimits(scope),
      this.listBudgetExceptions(scope),
    ])
    return {
      generation: version,
      compiledAt: this.now(),
      timezones: { [orgId]: resolveTimezone(settings?.timezone, this.options.timezone) },
      tags: tags.map(tag => ({ orgId: tag.orgId, id: tag.id, name: tag.name })),
      limits,
      rateLimits,
      exceptions,
    }
  }

  /**
   * List a tenant's org units, for the budget view.
   * @param scope - the tenant.
   * @returns the units.
   */
  async listOrgUnits(scope: TenantScope): Promise<BudgetUnit[]> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const rows = await this.all<{
      id: string
      parentId: string | null
      kind: string
      name: string
      orgCode: string | null
      path: string
    }>(
      this.sql('org.listOrgUnits'),
      [orgId],
    )
    return rows.map(row => ({
      id: row.id,
      ...(row.parentId !== null ? { parentId: row.parentId } : {}),
      kind: row.kind,
      name: row.name,
      orgCode: row.orgCode ?? null,
      path: row.path,
    }))
  }

  /**
   * List one level of non-disabled org units under a parent, inside a scope.
   *
   * With no parent id the visible ROOTS are returned: nodes whose parent is
   * null or lies outside the effective scope, so a delegated admin's subtree
   * starts at its boundary node. The scope prefix is applied in SQL before
   * `LIMIT/OFFSET`, and the level total comes from `COUNT(*) OVER()` — so a
   * paged view still reports how many visible siblings the level has. When the
   * requested page is past the end (no rows), one cheap re-read recovers the
   * total rather than reporting a dishonest zero.
   * @param scope - the tenant.
   * @param input - the parent id, scope prefix, and paging arguments.
   * @returns the visible nodes at that level and the total before paging.
   */
  async listOrgUnitChildren(
    scope: TenantScope,
    input: {
      readonly parentId?: string | null
      readonly scopeRoot: string
      readonly scopePattern: string
      readonly limit: number
      readonly offset: number
    },
  ): Promise<{ readonly units: OrgUnitNode[]; readonly total: number }> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    const parentId = input.parentId === undefined || input.parentId === '' ? null : input.parentId
    interface Row {
      readonly id: string
      readonly parentId: string | null
      readonly kind: string
      readonly name: string
      readonly orgCode: string | null
      readonly path: string
      readonly childCount: number
      readonly levelTotal: number
    }
    const root = parentId === null ? 1 : 0
    const params = [orgId, root, parentId, input.scopeRoot, input.scopePattern, root, input.scopeRoot, input.scopePattern] as const
    const rows = await this.all<Row>(
      this.sql('org.listOrgUnitChildren'),
      [...params, input.limit, input.offset],
    )
    let total = rows[0]?.levelTotal ?? 0
    if (rows.length === 0 && input.offset > 0) {
      const counted = await this.all<{ readonly levelTotal: number }>(
        this.sql('org.listOrgUnitChildren'),
        [...params, 1, 0],
      )
      total = counted[0]?.levelTotal ?? 0
    }
    return {
      units: rows.map(row => ({
        id: row.id,
        ...(row.parentId !== null ? { parentId: row.parentId } : {}),
        kind: row.kind,
        name: row.name,
        orgCode: row.orgCode ?? null,
        path: row.path,
        childCount: row.childCount,
      })),
      total,
    }
  }

  /**
   * Search non-disabled org units by name or path inside a scope.
   *
   * The scope prefix and keyword are both SQL filters before `LIMIT`; the
   * match total comes from `COUNT(*) OVER()` with the same past-the-end
   * recovery as {@link listOrgUnitChildren}.
   * @param scope - the tenant.
   * @param input - the scope prefix, LIKE patterns, and page size.
   * @returns the visible matches in path order and the total before paging.
   */
  async searchOrgUnits(
    scope: TenantScope,
    input: {
      readonly scopeRoot: string
      readonly scopePattern: string
      readonly namePattern: string
      readonly pathPattern: string
      readonly limit: number
    },
  ): Promise<{ readonly units: BudgetUnit[]; readonly total: number }> {
    const orgId = this.requireOrg(scope)
    await this.ensureTree(orgId)
    interface Row {
      readonly id: string
      readonly parentId: string | null
      readonly kind: string
      readonly name: string
      readonly orgCode: string | null
      readonly path: string
      readonly matchTotal: number
    }
    const params = [orgId, input.scopeRoot, input.scopePattern, input.namePattern, input.pathPattern] as const
    const rows = await this.all<Row>(
      this.sql('org.searchOrgUnits'),
      [...params, input.limit],
    )
    // Search has no offset, so an empty page means there were no matches.
    const total = rows[0]?.matchTotal ?? 0
    return {
      units: rows.map(row => ({
        id: row.id,
        ...(row.parentId !== null ? { parentId: row.parentId } : {}),
        kind: row.kind,
        name: row.name,
        orgCode: row.orgCode ?? null,
        path: row.path,
      })),
      total,
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Durable service-account revocation
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Record a revoked assertion.
   *
   * The assertion's own `exp` is stored, so the list can be pruned without
   * guessing: after it, verification fails on expiry regardless.
   * @param scope - the tenant.
   * @param input - the revocation.
   */
  async revokeServiceAccount(scope: TenantScope, input: {
    readonly jti: string
    readonly principalId: string
    readonly expiresAt: string
    readonly reason?: string
  }): Promise<void> {
    const orgId = this.requireOrg(scope)
    if (typeof input.jti !== 'string' || input.jti.length === 0) throw new Error('a revocation needs a jti')
    if (typeof input.principalId !== 'string' || input.principalId.length === 0) {
      throw new Error('a revocation needs a principal id')
    }
    if (Number.isNaN(Date.parse(input.expiresAt))) throw new Error('a revocation needs an ISO 8601 expiry')
    await this.run(
      this.sql('identity.revokeServiceAccount'),
      [orgId, input.jti, input.principalId, input.expiresAt, this.now(), input.reason ?? null],
    )
  }

  /**
   * Whether an assertion has been revoked.
   * @param scope - the tenant.
   * @param jti - the assertion id.
   * @returns whether the row exists.
   */
  async isServiceAccountRevoked(scope: TenantScope, jti: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ jti: string }>(
      this.sql('identity.isServiceAccountRevoked'),
      [orgId, jti],
    )
    return row !== undefined
  }

  /**
   * List a tenant's revocations.
   * @param scope - the tenant.
   * @returns the rows.
   */
  async listServiceAccountRevocations(scope: TenantScope): Promise<Array<{
    readonly orgId: string
    readonly jti: string
    readonly principalId: string
    readonly expiresAt: string
    readonly revokedAt: string
    readonly reason?: string
  }>> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      orgId: string
      jti: string
      principalId: string
      expiresAt: string
      revokedAt: string
      reason: string | null
    }>(
      this.sql('identity.listServiceAccountRevocations'),
      [orgId],
    )
    return rows.map(row => ({
      orgId: row.orgId,
      jti: row.jti,
      principalId: row.principalId,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      ...(row.reason !== null ? { reason: row.reason } : {}),
    }))
  }

  /**
   * Delete revocations whose assertions have expired.
   * @param scope - the tenant.
   * @returns how many rows were removed.
   */
  async pruneServiceAccountRevocations(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    return this.run(
      this.sql('identity.pruneServiceAccountRevocations'),
      [orgId, this.now()],
    )
  }

  // ─────────────────────────────────────────────────────────────────────────
  // The policy-bundle revision (D37)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * The last policy-bundle revision this control plane published.
   *
   * The counter is durable because the data plane is not: it keeps the last
   * verified bundle in its cache and refuses a revision that is not newer
   * (`distribution/src/index.ts`). A process that began again at 1 would have
   * every key edit and policy change ignored until the counter caught up.
   * @param scope - the tenant.
   * @returns the revision, or 0 when nothing has been published.
   */
  async policyVersion(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ version: number }>(this.sql('identity.policyVersion'), [orgId])
    return row === undefined ? 0 : Number(row.version)
  }

  /**
   * Record the revision that was just published.
   * @param scope - the tenant.
   * @param version - the published revision.
   */
  async savePolicyVersion(scope: TenantScope, version: number): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(this.sql('identity.savePolicyVersion'), [orgId, version, this.now()])
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Shipped usage rows and closed statements (D39)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Upsert usage rows the data plane shipped.
   *
   * Idempotent by `(org_id, request_id)`: a retry after a timeout rewrites the
   * same row rather than duplicating it, which is what makes the shipper's
   * at-least-once delivery safe.
   * @param scope - the tenant.
   * @param records - the rows.
   * @returns how many rows were accepted.
   */
  async upsertUsage(scope: TenantScope, records: readonly LedgerRecord[]): Promise<number> {
    const orgId = this.requireOrg(scope)
    const receivedAt = this.now()
    await this.database.transaction(async () => {
      for (const record of records) {
        if (typeof record.requestId !== 'string' || record.requestId.length === 0) {
          throw new Error('a usage row needs a request id')
        }
        if (typeof record.completedAt !== 'string' || Number.isNaN(Date.parse(record.completedAt))) {
          throw new Error(`the usage row "${record.requestId}" has no completion instant`)
        }
        const payload = JSON.stringify(record)
        await this.run(
          this.sql('ledger.upsertUsage'),
          [orgId, record.requestId, record.completedAt, payload, Buffer.byteLength(payload, 'utf8'), receivedAt],
        )
      }
    })
    return records.length
  }

  /**
   * The newest completion instant the control plane has accepted.
   *
   * The data plane reads this before replaying its append-only ledger, so a
   * restart ships only rows after the cursor instead of the whole file. The
   * shipper still uses an overlap window and `(org, request_id)` upserts for
   * at-least-once safety; this is a watermark, not a delivery acknowledgement.
   * @param scope - the tenant.
   * @returns the ISO instant, or `undefined` when nothing has been shipped.
   */
  async usageCursor(scope: TenantScope): Promise<string | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ completedAt: string | null }>(this.sql('ledger.usageCursor'), [orgId])
    return row?.completedAt ?? undefined
  }

  /**
   * Read the usage rows that could fall in a UTC window.
   * @param scope - the tenant.
   * @param from - the inclusive lower bound (ISO 8601).
   * @param to - the exclusive upper bound (ISO 8601).
   * @returns the rows, oldest first.
   */
  async usageRecords(scope: TenantScope, from: string, to: string): Promise<LedgerRecord[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{ payload: string | LedgerRecord }>(
      this.sql('ledger.usageRecords'),
      [orgId, from, to],
    )
    return rows.map(row => (typeof row.payload === 'string' ? JSON.parse(row.payload) as LedgerRecord : row.payload))
  }

  /**
   * Count a tenant's shipped usage rows.
   * @param scope - the tenant.
   * @returns the count.
   */
  async usageCount(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ count: number }>(
      this.sql('ledger.usageCount'),
      [orgId],
    )
    return Number(row?.count ?? 0)
  }

  /**
   * Count a tenant's shipped usage rows and bound their request times.
   *
   * `createdAt` / `updatedAt` are the earliest and latest request settlement
   * instants, not row write times — the control plane has no separate write
   * timestamps for a shipped usage row.
   * @param scope - the tenant.
   * @returns the count and the two bounds, null when there are no rows.
   */
  async usageSummary(scope: TenantScope): Promise<{
    count: number
    createdAt: string | null
    updatedAt: string | null
    sizeBytes: number
  }> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ count: number; createdAt: string | null; updatedAt: string | null; sizeBytes: number | null }>(
      this.sql('ledger.usageSummary'),
      [orgId],
    )
    return {
      count: Number(row?.count ?? 0),
      createdAt: row?.createdAt ?? null,
      updatedAt: row?.updatedAt ?? null,
      sizeBytes: Number(row?.sizeBytes ?? 0),
    }
  }

  /**
   * Roll shipped usage up over one fixed window, by four independent views.
   *
   * The window is `[computedAt - duration, computedAt]` on the injected clock,
   * bounded in SQL on `completed_at` and then checked against the instant
   * mirrored in each payload. Aggregation is in TypeScript because the row is
   * an append-only JSON document and no dialect-specific JSON SQL is needed.
   *
   * A delegated admin sees only rows in its effective subtree. The path is the
   * live unit's when it resolves and the row's request-time snapshot otherwise;
   * an unattributed row cannot prove it belongs to a narrower scope and is
   * hidden there. Names and org paths come from the live tree/registry, so a
   * rename does not leave an id where an operator expects a label.
   *
   * The four views are **not** additive: a request with N budget tags
   * contributes in full to each tag row, and a row can appear in all four
   * views at once. Empty windows return empty arrays, never fabricated zeros.
   * @param scope - the tenant.
   * @param window - the fixed window id.
   * @param scopeRoot - the caller's effective scope path; the organization by default.
   * @returns the breakdown.
   */
  async spendBreakdown(
    scope: TenantScope,
    window: SpendWindow,
    scopeRoot?: string,
  ): Promise<SpendBreakdown> {
    const orgId = this.requireOrg(scope)
    const computedAt = this.now()
    const computedMs = Date.parse(computedAt)
    const since = computedMs - SPEND_WINDOWS[window]
    // The SQL bound is exclusive at its upper end; one millisecond of slack
    // admits a row settled exactly at the clock instant, which the exact test
    // below keeps (the window itself is inclusive at both ends).
    const rows = await this.usageRecords(scope, new Date(since).toISOString(), new Date(computedMs + 1).toISOString())
    const orgRoot = scopePath({ orgId })
    const root = scopeRoot ?? orgRoot
    const units = await this.listOrgUnits(scope)
    const unitById = new Map(units.map(unit => [unit.id, unit]))
    const unitNames = new Map(units.map(unit => [unit.id, unit.name]))
    const [tags, keys] = await Promise.all([this.listBudgetTags(scope), this.listKeyRecords(scope)])
    const tagNames = new Map(tags.map(tag => [tag.id, tag.name]))
    const keyNames = new Map(keys.map(key => [key.id, key.name]))
    const keyById = new Map(keys.map(key => [key.id, key]))

    type Accumulator = {
      id: string
      name: string
      path?: string
      requests: number
      costMicros: number
      inputTokens: number
      outputTokens: number
      unpricedRequests: number
      unpricedReasons: Map<string, number>
    }
    const orgUnits = new Map<string, Accumulator>()
    const budgetTags = new Map<string, Accumulator>()
    const apiKeys = new Map<string, Accumulator>()
    const models = new Map<string, Accumulator>()
    const unpricedReasons = new Map<string, number>()
    let unpricedRequests = 0
    const unpricedReason = (row: LedgerRecord): string =>
      row.unpricedReason ?? 'the settled row carries no price'
    const add = (
      bucket: Map<string, Accumulator>,
      id: string,
      name: string,
      path: string | undefined,
      row: LedgerRecord,
    ): void => {
      const micros = costOf(row).contract.micros
      const inputTokens = row.usage?.inputTokens ?? 0
      const outputTokens = row.usage?.outputTokens ?? 0
      const priced = isPriced(row)
      const reason = priced === false ? unpricedReason(row) : undefined
      const existing = bucket.get(id)
      if (existing === undefined) {
        const reasons = new Map<string, number>()
        if (reason !== undefined) reasons.set(reason, 1)
        bucket.set(id, {
          id, name, ...(path === undefined ? {} : { path }),
          requests: 1, costMicros: micros, inputTokens, outputTokens,
          unpricedRequests: priced === false ? 1 : 0, unpricedReasons: reasons,
        })
        return
      }
      existing.requests += 1
      existing.costMicros += micros
      existing.inputTokens += inputTokens
      existing.outputTokens += outputTokens
      if (reason !== undefined) {
        existing.unpricedRequests += 1
        existing.unpricedReasons.set(reason, (existing.unpricedReasons.get(reason) ?? 0) + 1)
      }
    }
    const namedReasons = (reasons: Map<string, number>): readonly { readonly reason: string; readonly requests: number }[] =>
      [...reasons.entries()]
        .map(([reason, requests]) => ({ reason, requests }))
        .sort((left, right) => right.requests - left.requests || left.reason.localeCompare(right.reason))
    const sorted = (bucket: Map<string, Accumulator>): readonly SpendBreakdownRow[] =>
      [...bucket.values()]
        .map(row => ({
          id: row.id,
          name: row.name,
          ...(row.path === undefined ? {} : { path: row.path }),
          requests: row.requests,
          costMicros: row.costMicros,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          ...(row.unpricedRequests === 0 ? {} : {
            unpricedRequests: row.unpricedRequests,
            unpricedReasons: namedReasons(row.unpricedReasons),
          }),
        }))
        .sort((left, right) => right.costMicros - left.costMicros
          || right.requests - left.requests
          || left.name.localeCompare(right.name)
          || left.id.localeCompare(right.id))

    for (const row of rows) {
      const completed = Date.parse(row.completedAt)
      if (!Number.isFinite(completed) || completed < since || completed > computedMs) continue
      const attribution = row.attribution
      // A row keeps its legacy ids when it predates the open tree; read the
      // deepest one that is present so a row is attributed to one unit only.
      const unitId = attribution?.orgUnitId ?? row.orgUnitId
        ?? attribution?.applicationId ?? row.applicationId
        ?? attribution?.projectId ?? row.projectId
        ?? attribution?.teamId ?? row.teamId
        ?? attribution?.departmentId ?? row.departmentId
      const unit = unitId === undefined ? undefined : unitById.get(unitId)
      const rowPath = unit?.path ?? attribution?.path
      if (root !== orgRoot && (rowPath === undefined || !spendWithin(root, rowPath))) continue

      // The ledger writes the key on the attribution, not on the row's
      // top-level billing fields. The legacy field stays a read fallback for
      // rows written before that projection existed.
      const keyId = attribution?.keyId ?? row.keyId
      if (isPriced(row) === false) {
        unpricedRequests += 1
        const reason = unpricedReason(row)
        unpricedReasons.set(reason, (unpricedReasons.get(reason) ?? 0) + 1)
      }

      if (unitId !== undefined && unitId.length > 0) {
        const name = unit?.name ?? unitId
        const path = unit === undefined ? undefined : spendDisplayPath(unit.path, unitNames)
        add(orgUnits, unitId, name, path, row)
      }
      // D88: a row contributes in full under every tag it carried. A Set stops
      // a duplicated id in one payload from counting that request twice. A row
      // that predates the snapshot (or whose producer omitted it) falls back to
      // the tags the key carried at issuance — the credential is the owner of
      // that fact, not the org unit that happens to hold it today.
      const settledTags = attributionBudgetTags(attribution).ids
      const tagIds = settledTags.length > 0
        ? settledTags
        : keyId === undefined ? [] : budgetTagList(keyById.get(keyId) ?? {})
      for (const tagId of new Set(tagIds)) {
        if (tagId.length === 0) continue
        add(budgetTags, tagId, tagNames.get(tagId) ?? tagId, undefined, row)
      }
      if (keyId !== undefined && keyId.length > 0) {
        add(apiKeys, keyId, keyNames.get(keyId) ?? keyId, undefined, row)
      }
      // A settled row is always a request, even when it has no model (a
      // cache hit or an older row). Name the missing model rather than losing
      // the row from the model dimension entirely.
      const model = row.model || (attribution as { model?: string } | undefined)?.model || 'unknown'
      add(models, model, model, undefined, row)
    }

    return {
      window,
      computedAt,
      orgUnits: sorted(orgUnits),
      budgetTags: sorted(budgetTags),
      apiKeys: sorted(apiKeys),
      models: sorted(models),
      ...(unpricedRequests === 0 ? {} : {
        unpriced: { requests: unpricedRequests, reasons: namedReasons(unpricedReasons) },
      }),
    }
  }

  /**
   * Store the data plane's effective model and price snapshot.
   *
   * The console's routing and pricing screens are read-only (D41); this is the
   * document they read. It is a report, not a control surface.
   *
   * It is, however, the only way a price reaches the control plane, so it is
   * where the reconciliation's freeze is enforced: while the
   * organization is frozen, a report whose rate card differs from the stored
   * one is refused with {@link CatalogFrozenError}. A report with unchanged
   * prices is accepted — a data-plane restart is not a price change — and so
   * is the first report of a fresh deployment, which has nothing to compare.
   * @param scope - the tenant.
   * @param payload - the snapshot.
   * @throws {CatalogFrozenError} when a frozen organization's prices would move.
   */
  async saveCatalog(scope: TenantScope, payload: unknown): Promise<void> {
    const orgId = this.requireOrg(scope)
    const freeze = await this.get<PriceFreezeRow>(
      this.sql('ledger.saveCatalog'),
      [orgId],
    )
    if (freeze !== undefined && Number(freeze.frozen) === 1) {
      const previous = await this.loadCatalog(scope)
      if (previous !== undefined && priceFingerprint(previous) !== priceFingerprint(payload)) {
        throw new CatalogFrozenError({
          frozen: true,
          ...(freeze.reason === null ? {} : { reason: freeze.reason as 'drift' }),
          ...(freeze.period === null ? {} : { period: freeze.period }),
          ...(freeze.run_id === null ? {} : { runId: freeze.run_id }),
          ...(freeze.drift === null ? {} : { drift: Number(freeze.drift) }),
        })
      }
    }
    await this.run(
      this.sql('ledger.saveCatalog.2'),
      [orgId, JSON.stringify(payload), this.now()],
    )
  }

  /**
   * Read the data plane's catalog snapshot.
   * @param scope - the tenant.
   * @returns the snapshot, or `undefined`.
   */
  async loadCatalog(scope: TenantScope): Promise<unknown | undefined> {
    // The authored active generation is the bundle's price source. The
    // composition root reads this method to compile the signed price section,
    // so a published catalog reaches the bundle without a second draft store.
    // Fall back to the data-plane's runtime snapshot before the first publish.
    const active = await this.loadPriceCatalog(scope, 'active')
    if (active !== undefined) {
      const document = typeof active.document === 'string'
        ? JSON.parse(active.document) as Record<string, unknown>
        : active.document as Record<string, unknown>
      return priceRowToSnapshot(document, active)
    }
    return await this.loadReportedCatalog(scope)
  }

  /**
   * Read the raw data-plane catalog snapshot, bypassing the authored active
   * row. This is the `loadedGeneration` the fleet actually bills from before
   * the next bundle activation.
   * @param scope - the tenant.
   */
  async loadReportedCatalog(scope: TenantScope): Promise<unknown | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ payload: string | unknown }>(
      this.sql('ledger.loadCatalog'),
      [orgId],
    )
    if (row === undefined) return undefined
    return typeof row.payload === 'string' ? JSON.parse(row.payload) as unknown : row.payload
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Price-source acquisition record
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Record one acquisition attempt, optionally committing its state.
   *
   * `state` is the pointer *after* the attempt: a new document when one was
   * accepted, or the unchanged document fields with a refreshed `checkedAt`
   * when a revalidation found nothing new. It is absent only when the source
   * has no document to point at — a failure before the first successful
   * commit. Both writes share a transaction, so the history can never name a
   * document the state does not point at. The history is pruned to the most
   * recent {@link PRICE_SOURCE_FETCH_HISTORY} attempts per source.
   * @param scope - the tenant.
   * @param fetch - the attempt.
   * @param state - the source's state after the attempt, when it has one.
   */
  async recordPriceSourceFetch(
    scope: TenantScope,
    fetch: PriceSourceFetchInput,
    state?: PriceSourceStateInput,
  ): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.database.transaction(async () => {
      if (state !== undefined) {
        await this.run(this.sql('price.saveSourceState'), [
          orgId, state.sourceId, state.kind, state.url ?? null, state.ref ?? null,
          state.loader, state.version, state.digest, state.etag ?? null,
          state.encoding ?? 'identity', state.bytes, state.priced ?? 0, state.skipped ?? 0,
          state.fetchedAt, state.checkedAt, state.nextCheckAt ?? null, state.outcome,
          state.lastError ?? null, this.now(),
        ])
      }
      await this.run(this.sql('price.appendSourceFetch'), [
        orgId, fetch.sourceId, fetch.kind, fetch.url ?? null, fetch.ref ?? null,
        fetch.loader, fetch.version ?? null, fetch.digest ?? null, fetch.etag ?? null,
        fetch.httpStatus ?? null, fetch.bytes ?? null, fetch.outcome,
        fetch.priced ?? null, fetch.skipped ?? null, fetch.durationMs ?? null,
        fetch.error ?? null, fetch.fetchedAt,
      ])
      await this.run(this.sql('price.pruneSourceFetches'), [
        orgId, fetch.sourceId, orgId, fetch.sourceId, PRICE_SOURCE_FETCH_HISTORY,
      ])
    })
  }

  /**
   * Read a source's last-known-good document.
   * @param scope - the tenant.
   * @param sourceId - the configured source id.
   * @returns the state, or `undefined` when the source has never committed.
   */
  async loadPriceSourceState(scope: TenantScope, sourceId: string): Promise<PriceSourceStateRow | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<PriceSourceStateRow>(
      this.sql('price.loadSourceState'),
      [orgId, sourceId],
    )
    return row === undefined ? undefined : normalizePriceSourceState(row)
  }

  /**
   * List every source this organization has a committed document for.
   * @param scope - the tenant.
   * @returns the states, ordered by source id.
   */
  async listPriceSourceStates(scope: TenantScope): Promise<PriceSourceStateRow[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<PriceSourceStateRow>(this.sql('price.listSourceStates'), [orgId])
    return rows.map(normalizePriceSourceState)
  }

  /**
   * Read the acquisition history for one source, newest first.
   * @param scope - the tenant.
   * @param sourceId - the configured source id.
   * @param limit - at most this many attempts; defaults to 50.
   * @returns the attempts.
   */
  async listPriceSourceFetches(
    scope: TenantScope,
    sourceId: string,
    limit = 50,
  ): Promise<PriceSourceFetchRow[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<PriceSourceFetchRow>(
      this.sql('price.listSourceFetches'),
      [orgId, sourceId, Math.max(1, Math.trunc(limit))],
    )
    return rows.map(normalizePriceSourceFetch)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Pricing settings, source selection and catalog draft
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Read the console override for pricing settings.
   * @param scope - the tenant.
   * @returns the row, or `undefined` when config is still the seed.
   */
  async loadPricingSettings(scope: TenantScope): Promise<PricingSettingsRow | undefined> {
    const orgId = this.requireOrg(scope)
    return this.get<PricingSettingsRow>(this.sql('price.loadSettings'), [orgId])
  }

  /**
   * Persist a console override for pricing settings.
   * @param scope - the tenant.
   * @param settings - the override.
   */
  async savePricingSettings(scope: TenantScope, settings: PricingSettingsInput): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(this.sql('price.saveSettings'), [
      orgId,
      settings.currency,
      JSON.stringify(settings.currencies),
      settings.baseCurrency,
      settings.exchange === undefined ? null : JSON.stringify(settings.exchange),
      settings.source,
      settings.asOf ?? null,
      settings.setBy ?? null,
      this.now(),
    ])
  }

  /**
   * Clear the console override so the config seed wins again.
   * @param scope - the tenant.
   */
  async clearPricingSettings(scope: TenantScope): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(this.sql('price.clearSettings'), [orgId])
  }

  /**
   * Read the selected price source, or `undefined` when config's seed is in force.
   * @param scope - the tenant.
   * @returns the selection.
   */
  async loadPriceSourceSelection(scope: TenantScope): Promise<PriceSourceSelectionRow | undefined> {
    const orgId = this.requireOrg(scope)
    return this.get<PriceSourceSelectionRow>(this.sql('price.loadSourceSelection'), [orgId])
  }

  /**
   * Persist an audited `Activate` selection.
   * @param scope - the tenant.
   * @param sourceId - the newly selected source id.
   * @param authoredFrom - the previous selection, when there was one.
   * @param actor - the principal that selected it.
   */
  async savePriceSourceSelection(
    scope: TenantScope,
    sourceId: string,
    authoredFrom: string | undefined,
    actor: string,
  ): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(this.sql('price.saveSourceSelection'), [
      orgId, sourceId, authoredFrom ?? null, this.now(), actor,
    ])
  }

  /**
   * Read one side of the price catalog.
   * @param scope - the tenant.
   * @param kind - the `draft` (authored) or `active` (billed) row.
   * @returns the row, or `undefined` before the first sync/publish.
   */
  async loadPriceCatalog(
    scope: TenantScope,
    kind: PriceCatalogKind = 'draft',
  ): Promise<PriceCatalogRow | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<PriceCatalogRow>(this.sql('price.loadCatalog'), [orgId, kind])
    return row === undefined ? undefined : normalizePriceCatalogRow(row)
  }

  /**
   * Read the price-catalog draft and its generation.
   * @param scope - the tenant.
   * @returns the draft, or `undefined` before the first sync.
   */
  async loadPriceCatalogDraft(scope: TenantScope): Promise<PriceCatalogDraftRow | undefined> {
    return await this.loadPriceCatalog(scope, 'draft')
  }

  /**
   * Read the published (billed) generation and its provenance.
   * @param scope - the tenant.
   */
  async loadPriceCatalogActive(scope: TenantScope): Promise<PriceCatalogRow | undefined> {
    return await this.loadPriceCatalog(scope, 'active')
  }

  /**
   * Write the price-catalog draft, keeping the generation unchanged (publish
   * bumps it).
   * @param scope - the tenant.
   * @param document - the authored catalog document.
   * @param generation - the generation carried through unchanged.
   * @param actor - the principal that filled the draft.
   */
  async savePriceCatalogDraft(
    scope: TenantScope,
    document: unknown,
    generation: number,
    actor: string,
  ): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(this.sql('price.saveCatalogDraft'), [
      orgId, generation, JSON.stringify(document), this.now(), actor,
    ])
  }

  /**
   * Publish the draft as the active generation, atomically. The draft survives
   * untouched — a refused publish never changes it. The draft's generation is
   * advanced to the new value so successive publishes are monotonic.
   * @param scope - the tenant.
   * @param actor - the principal publishing the catalog.
   * @param publishedAt - the publish instant (injected for deterministic tests).
   * @returns the active row, or `undefined` when nothing has been drafted.
   */
  async publishPriceCatalog(
    scope: TenantScope,
    actor: string,
    publishedAt: string = this.now(),
  ): Promise<PriceCatalogRow | undefined> {
    const orgId = this.requireOrg(scope)
    return await this.database.transaction(async () => {
      const draft = await this.get<PriceCatalogRow>(this.sql('price.loadCatalog'), [orgId, 'draft'])
      if (draft === undefined) return undefined
      const generation = Number(draft.generation) + 1
      await this.run(this.sql('price.saveCatalogActive'), [
        orgId, generation, draft.document, publishedAt, actor, publishedAt, actor,
      ])
      await this.run(this.sql('price.advanceCatalogDraftGeneration'), [generation, orgId])
      const active = await this.get<PriceCatalogRow>(this.sql('price.loadCatalog'), [orgId, 'active'])
      return active === undefined ? undefined : normalizePriceCatalogRow(active)
    })
  }

  /**
   * Read the organization's timezone for a period close.
   * @param scope - the tenant.
   * @returns the IANA zone, UTC when no budget config exists.
   */
  /**
   * Sum the shipped usage each budget limit would have seen.
   *
   * The window keys are the data plane's own (`windowStart` with the limit's
   * anchor and the organization's timezone), so a daily or 5-hour boundary is
   * the one that will refuse the next request — not a second definition.
   *
   * A tree-node limit is ancestor-cumulative: a row counts when its attribution
   * path lies at or below the node. The path is the row's own snapshot (D26),
   * so a later re-org does not move closed usage. A budget-tag limit counts the
   * rows that carried that tag at request time; a row carries 0-N tags (D88),
   * so it counts once under **every** tag and the tag entries are a dimension
   * view, not a partition — they must never be summed.
   *
   * This is a read-only admin roll-up over shipped rows, not the data plane's
   * admission path; it reads at most the widest window (32 days) and is not
   * consulted per request.
   * @param scope - the tenant.
   * @param at - the instant to evaluate (defaults to now).
   * @returns one entry per configured limit.
   */
  async budgetConsumption(scope: TenantScope, at: Date = new Date()): Promise<BudgetConsumptionEntry[]> {
    this.requireOrg(scope)
    const limits = await this.listBudgetLimits(scope)
    const timezone = await this.budgetTimezone(scope)
    const units = await this.listOrgUnits(scope)
    if (limits.length === 0 && units.length === 0) return []
    const paths = new Map(units.map(unit => [unit.id, unit.path]))
    const anchor = at.toISOString()
    // Unit totals are read-only roll-ups, not limits: daily and monthly are the
    // two windows the Overview names. A row is summed under the unit its key is
    // bound to and every ancestor node in that unit's subtree.
    const unitWindows: readonly BudgetWindowName[] = ['daily', 'monthly']
    // Only rows that could fall in a CURRENT window matter. Bounding the query
    // by the widest window (plus timezone slack) keeps a daily-only deployment
    // from scanning a month of shipped rows on every console read.
    const lowerBound = (window: BudgetWindowName, start: string): number => {
      const iso = window === 'daily' ? `${start}T00:00:00.000Z`
        : window === 'monthly' ? `${start}-01T00:00:00.000Z`
          : start.length === 16 ? `${start}:00.000Z` : start
      const parsed = Date.parse(iso)
      const slack = timezone === 'UTC' ? 0 : 14 * 3_600_000
      return Number.isNaN(parsed) ? 0 : parsed - slack
    }
    const candidates = [
      ...limits.map(limit => ({ window: limit.window, start: windowStart(limit.window, at, limit.anchorAt, timezone) })),
      ...unitWindows.map(window => ({ window, start: windowStart(window, at, anchor, timezone) })),
    ]
    const since = new Date(Math.min(...candidates.map(
      ({ window, start }) => lowerBound(window, start),
    ))).toISOString()
    const rows = await this.usageRecords(scope, since, at.toISOString())

    // Sum one (target, window) bucket. Intl formatting through windowStart is
    // cached per time bucket, not repeated for tens of thousands of rows.
    const sum = (
      targetKind: BudgetConsumptionEntry['targetKind'],
      targetId: string,
      window: BudgetWindowName,
      key: string,
      unitPath: string | undefined,
      excludePaths: readonly string[] = [],
    ): BudgetConsumptionEntry => {
      const bucketSize = window === '5hour' ? 13 : 10
      const keyByBucket = new Map<string, string>()
      let spentMicros = 0
      let requests = 0
      for (const row of rows) {
        const bucket = row.completedAt.slice(0, bucketSize)
        let rowKey = keyByBucket.get(bucket)
        if (rowKey === undefined) {
          rowKey = windowStart(window, new Date(row.completedAt), anchor, timezone)
          keyByBucket.set(bucket, rowKey)
        }
        if (rowKey !== key) continue
        if (unitPath !== undefined) {
          const rowPath = row.attribution?.path
          if (rowPath === undefined || (rowPath !== unitPath && !rowPath.startsWith(`${unitPath}/`))) continue
          // A deeper bound unit owns its own rows: counting them here as well
          // would make the org-unit roll-up non-additive.
          if (excludePaths.some(path => rowPath === path || rowPath.startsWith(`${path}/`))) continue
        } else if (targetKind === 'budget_tag') {
          // D88: a row is bounded by every tag it carried, so the view counts it
          // under each tag — a non-additive dimension, never a partition.
          if (!attributionBudgetTags(row.attribution).ids.includes(targetId)) continue
        } else if (targetKind === 'key') {
          if (row.attribution?.keyId !== targetId) continue
        } else if (targetKind === 'principal' && row.attribution?.principalId !== targetId) {
          continue
        }
        spentMicros += costOf(row).contract.micros
        requests++
      }
      return { targetKind, targetId, window, windowStart: key, spentMicros, requests }
    }

    const entries = limits.map(limit => sum(
      limit.targetKind, limit.targetId, limit.window,
      windowStart(limit.window, at, limit.anchorAt, timezone),
      limit.targetKind === 'unit' ? paths.get(limit.targetId) : undefined,
    ))

    // Emit one aggregate per unit a shipped row was actually attributed to, so
    // an ancestor and its descendants never appear twice in the same total.
    const bound = new Set<string>()
    for (const row of rows) {
      const id = row.attribution?.orgUnitId
      if (id !== undefined && paths.has(id)) {
        bound.add(id)
        continue
      }
      const path = row.attribution?.path
      if (path !== undefined) {
        const unit = units.find(candidate => candidate.path === path)
        if (unit !== undefined) bound.add(unit.id)
      }
    }
    for (const id of bound) {
      const unitPath = paths.get(id)
      if (unitPath === undefined) continue
      const deeper = [...bound]
        .map(other => paths.get(other))
        .filter((path): path is string => path !== undefined && path !== unitPath && path.startsWith(`${unitPath}/`))
      for (const window of unitWindows) {
        entries.push(sum('unit', id, window, windowStart(window, at, anchor, timezone), unitPath, deeper))
      }
    }
    return entries
  }

  async budgetTimezone(scope: TenantScope): Promise<string> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ timezone: string }>(
      this.sql('budget.budgetTimezone'),
      [orgId],
    )
    // Decision 3 (2026-11-14): an organization with no setting of its own
    // inherits the gateway fallback (itself defaulting to the host's zone), not
    // UTC. The same resolver feeds `budgetSnapshot`, so the window arithmetic a
    // data plane enforces and the month a close files agree by default.
    return resolveTimezone(row?.timezone, this.options.timezone)
  }

  /**
   * Persist a closed statement.
   *
   * A close is immutable, so a re-close is a **new** row; the id is returned
   * to the caller and the statement carries its own `closedAt`.
   * @param scope - the tenant.
   * @param statement - the statement.
   * @returns the stored id.
   */
  async saveChargebackStatement(
    scope: TenantScope,
    statement: ChargebackStatement,
  ): Promise<{ readonly id: string }> {
    const orgId = this.requireOrg(scope)
    const id = this.id('cb')
    await this.run(
      this.sql('ledger.saveChargebackStatement'),
      [
        orgId,
        id,
        statement.period,
        statement.policy,
        statement.policyVersion,
        statement.closedAt,
        JSON.stringify(statement),
      ],
    )
    return { id }
  }

  /**
   * List a tenant's closed statements, newest first.
   * @param scope - the tenant.
   * @returns the metadata rows.
   */
  async listChargebackStatements(scope: TenantScope): Promise<Array<{
    readonly id: string
    readonly period: string
    readonly policy: string
    readonly policyVersion: string
    readonly closedAt: string
  }>> {
    const orgId = this.requireOrg(scope)
    return this.all(
      this.sql('ledger.listChargebackStatements'),
      [orgId],
    )
  }

  /**
   * Read one closed statement.
   * @param scope - the tenant.
   * @param id - the statement id.
   * @returns the statement, or `undefined`.
   */
  async getChargebackStatement(scope: TenantScope, id: string): Promise<ChargebackStatement | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ payload: string | ChargebackStatement }>(
      this.sql('ledger.getChargebackStatement'),
      [orgId, id],
    )
    if (row === undefined) return undefined
    return typeof row.payload === 'string' ? JSON.parse(row.payload) as ChargebackStatement : row.payload
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Virtual keys issued by the control plane (D40)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * List a tenant's key records.
   * @param scope - the tenant.
   * @returns the records, oldest first.
   */
  async listKeyRecords(scope: TenantScope): Promise<VirtualKeyRecord[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{ payload: string | VirtualKeyRecord }>(
      this.sql('identity.listKeyRecords'),
      [orgId],
    )
    return rows.map((row) => {
      const record = typeof row.payload === 'string' ? JSON.parse(row.payload) as VirtualKeyRecord : row.payload
      return migratedKeyRecord(record)
    })
  }

  /**
   * Read one key record.
   * @param scope - the tenant.
   * @param id - the key id.
   * @returns the record, or `undefined`.
   */
  async getKeyRecord(scope: TenantScope, id: string): Promise<VirtualKeyRecord | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ payload: string | VirtualKeyRecord }>(
      this.sql('identity.getKeyRecord'),
      [orgId, id],
    )
    if (row === undefined) return undefined
    const record = typeof row.payload === 'string' ? JSON.parse(row.payload) as VirtualKeyRecord : row.payload
    return migratedKeyRecord(record)
  }

  /**
   * Insert or replace one key record.
   *
   * The payload stays authoritative; the `key_entitlement` projection
   * is replaced with it in the **same transaction**, so a reader never sees a
   * key whose declared virtual models and whose queryable rows disagree. A
   * legacy record that carries only the singular `budgetTagId` contributes one
   * `budget_tag` row, and a legacy `groups[]` payload is stored as
   * `virtualModels[]` — never both.
   * @param scope - the tenant.
   * @param record - the record.
   */
  async saveKeyRecord(scope: TenantScope, record: VirtualKeyRecord): Promise<void> {
    const orgId = this.requireOrg(scope)
    if (record.orgId !== orgId) throw new Error('a key record must belong to the authenticated organization')
    const stored = migratedKeyRecord(record)
    const rows = this.entitlementRowsOf(stored)
    await this.database.transaction(async () => {
      await this.run(
        this.sql('identity.saveKeyRecord'),
        [orgId, stored.id, JSON.stringify(stored), stored.updatedAt],
      )
      await this.run(this.sql('identity.deleteKeyEntitlements'), [orgId, stored.id])
      const seen = new Set<string>()
      for (const row of rows) {
        const witness = `${row.kind}\u0000${row.value}`
        if (seen.has(witness)) continue
        seen.add(witness)
        await this.run(
          this.sql('identity.insertKeyEntitlement'),
          [orgId, stored.id, row.kind, row.value],
        )
      }
    })
  }

  /**
   * The entitlement rows a record projects.
   *
   * The lists are folded the same way the issuer folds them, so a legacy
   * upper-case record still answers "which keys reference `v_chat`". A
   * virtual-model ref is the only row that makes a key a **referencing key**
   * for a VM; a direct pair is a `model` row.
   * @param record - the record.
   * @returns the rows, one per kind/value pair.
   */
  private entitlementRowsOf(record: VirtualKeyRecord): Array<{
    readonly kind: KeyEntitlementKind
    readonly value: string
  }> {
    const rows: Array<{ kind: KeyEntitlementKind; value: string }> = []
    for (const value of normaliseEntitlementList(record.models)) rows.push({ kind: 'model', value })
    for (const value of normaliseEntitlementList(record.virtualModels ?? record.groups)) {
      rows.push({ kind: 'virtual_model', value })
    }
    for (const value of normaliseEntitlementList(record.operations)) rows.push({ kind: 'operation', value })
    for (const value of budgetTagList(record)) {
      const trimmed = value.trim()
      if (trimmed.length > 0) rows.push({ kind: 'budget_tag', value: trimmed })
    }
    return rows
  }

  /**
   * Read a key's four entitlement lists.
   *
   * The payload is the authority: a key written before the projection existed
   * still answers correctly, and a legacy `budgetTagId` reads as a one-element
   * `budgetTags` list. A legacy `groups[]` reads as `virtualModels[]`.
   * @param scope - the tenant.
   * @param keyId - the key id.
   * @returns the lists, or `undefined` when the key does not exist.
   */
  async entitlementsOf(scope: TenantScope, keyId: string): Promise<KeyEntitlements | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ payload: string | VirtualKeyRecord }>(
      this.sql('identity.getKeyRecord'),
      [orgId, keyId],
    )
    if (row === undefined) return undefined
    const parsed = typeof row.payload === 'string' ? JSON.parse(row.payload) as VirtualKeyRecord : row.payload
    const record = migratedKeyRecord(parsed)
    return {
      models: normaliseEntitlementList(record.models),
      virtualModels: normaliseEntitlementList(record.virtualModels),
      operations: normaliseEntitlementList(record.operations),
      budgetTags: budgetTagList(record),
    }
  }

  /**
   * The keys that reference one projected value.
   *
   * This is the reader behind the virtual-model and budget-tag delete guards
   * and the live-reference blast-radius count. The payload is
   * authoritative, but the projection is what makes the question one indexed
   * query instead of a scan of every key. A virtual-model reference is counted
   * only from `kind = 'virtual_model'`: a direct pair is a `model` row and is
   * not a VM reference.
   * @param scope - the tenant.
   * @param kind - the kind of reference (`virtual_model`, `budget_tag`, ...).
   * @param value - the referenced id.
   * @returns the key ids, in id order.
   */
  async keysReferencingValue(scope: TenantScope, kind: KeyEntitlementKind, value: string): Promise<string[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{ keyId: string }>(
      this.sql('identity.keysReferencingEntitlement'),
      [orgId, kind, value],
    )
    return rows.map(row => row.keyId)
  }

  /**
   * The distinct values one kind projects to.
   * @param scope - the tenant.
   * @param kind - the kind of reference.
   * @returns the values, in lexical order.
   */
  async entitlementValues(scope: TenantScope, kind: KeyEntitlementKind): Promise<string[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{ value: string }>(
      this.sql('identity.listEntitlementValues'),
      [orgId, kind],
    )
    return rows.map(row => row.value)
  }

  /**
   * Whether every named budget tag exists.
   *
   * The key's tags are validated at issue/update time: a tag that does not
   * exist would silently stop enforcing.
   * @param scope - the tenant.
   * @param ids - the tag ids to check.
   * @returns whether all of them exist.
   */
  async hasBudgetTags(scope: TenantScope, ids: readonly string[]): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    for (const id of ids) {
      const row = await this.get<{ id: string }>(
        this.sql('budget.assertBudgetTarget.2'),
        [orgId, id],
      )
      if (row === undefined) return false
    }
    return true
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Role mappings (D-role-mapping)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * List a tenant's role mappings.
   * @param scope - the tenant.
   * @returns the rows, ordered by external role then scope.
   */
  async listRoleMappings(scope: TenantScope): Promise<RoleMappingRecord[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      id: string
      orgId: string
      externalRole: string
      gatewayRole: string
      scope: string
    }>(
      this.sql('identity.listRoleMappings'),
      [orgId],
    )
    return rows
  }

  /**
   * Create a role mapping.
   *
   * The scope defaults to the organization and must parse; the gateway role
   * is validated by the caller against the compiled catalogue, because the
   * store does not carry policy. An external role that is already mapped to
   * the same gateway role over the same scope is a duplicate and refused.
   * @param scope - the tenant.
   * @param input - the mapping.
   * @returns the created row.
   */
  async createRoleMapping(scope: TenantScope, input: CreateRoleMappingInput): Promise<RoleMappingRecord> {
    const orgId = this.requireOrg(scope)
    const externalRole = input.externalRole.trim()
    const gatewayRole = input.gatewayRole.trim()
    if (externalRole.length === 0) throw new Error('a role mapping needs an external role')
    if (gatewayRole.length === 0) throw new Error('a role mapping needs a gateway role')
    const path = input.scope === undefined || input.scope.trim().length === 0
      ? scopePath({ orgId })
      : input.scope.trim()
    const parsed = parseScopePath(path)
    if (parsed === undefined) throw new Error('a role mapping needs a well-formed scope path')
    if (parsed.orgId !== orgId) throw new Error('a role mapping scope must belong to the authenticated organization')
    const existing = await this.get<{ id: string }>(
      this.sql('identity.createRoleMapping'),
      [orgId, externalRole, gatewayRole, path],
    )
    if (existing !== undefined) throw new Error('that role mapping already exists')
    const id = input.id ?? this.id('map')
    await this.run(
      this.sql('identity.createRoleMapping.2'),
      [orgId, id, externalRole, gatewayRole, path],
    )
    return { id, orgId, externalRole, gatewayRole, scope: path }
  }

  /**
   * Delete a role mapping.
   * @param scope - the tenant.
   * @param id - the row.
   * @returns whether a row was deleted.
   */
  async deleteRoleMapping(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    return await this.deleteWhere('role_mapping', orgId, id)
  }

  /**
   * The mappings as the policy compiler takes them.
   * @param scope - the tenant.
   * @returns the authoring shape.
   */
  async policyRoleMappings(scope: TenantScope): Promise<RoleMappingSpec[]> {
    return (await this.listRoleMappings(scope)).map(row => ({
      externalRole: row.externalRole,
      role: row.gatewayRole,
      scope: row.scope,
    }))
  }

  // ─────────────────────────────────────────────────────────────────────────
  // ABAC rules (D-abac-authoring)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * List a tenant's ABAC rules.
   * @param scope - the tenant.
   * @returns the rules, in id order.
   */
  async listAbacRules(scope: TenantScope): Promise<AbacRule[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{ payload: string | AbacRule }>(
      this.sql('identity.listAbacRules'),
      [orgId],
    )
    return rows.map(row => (typeof row.payload === 'string' ? JSON.parse(row.payload) as AbacRule : row.payload))
  }

  /**
   * Insert or replace one ABAC rule.
   *
   * The rule is stored verbatim; the compiler is the validator. Storing a
   * rejected rule would let it reach a bundle on a later recompile.
   * @param scope - the tenant.
   * @param rule - the rule.
   */
  async saveAbacRule(scope: TenantScope, rule: AbacRule): Promise<AbacRule> {
    const orgId = this.requireOrg(scope)
    if (typeof rule.id !== 'string' || rule.id.length === 0) throw new Error('an ABAC rule needs an id')
    if (rule.effect !== 'permit' && rule.effect !== 'forbid') throw new Error('an ABAC rule needs a permit or forbid effect')
    if (rule.when === undefined || typeof rule.when !== 'object') throw new Error('an ABAC rule needs a condition object')
    await this.run(
      this.sql('identity.saveAbacRule'),
      [orgId, rule.id, JSON.stringify(rule)],
    )
    return rule
  }

  /**
   * Delete an ABAC rule.
   * @param scope - the tenant.
   * @param id - the rule.
   * @returns whether a rule was deleted.
   */
  async deleteAbacRule(scope: TenantScope, id: string): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    return await this.deleteWhere('abac_rule', orgId, id)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Request-path telemetry hours
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Upsert the finished hour rows the data plane retired, then prune to the
   * configured hour retention.
   *
   * The primary key is `(org_id, hour_start, phase)`, so a row posted twice —
   * a retry after an outage, or two data-plane instances sharing a control
   * plane — replaces the earlier tally rather than doubling it. Upsert and
   * prune share a transaction, so a partially written hour is never visible.
   * @param scope - the tenant.
   * @param rows - hours grouped by phase.
   * @returns how many phase rows were written.
   */
  async saveTelemetryHours(scope: TenantScope, rows: readonly TelemetryHourRow[]): Promise<{ accepted: number }> {
    const orgId = this.requireOrg(scope)
    const retention = this.options.telemetryHourBuckets ?? 168
    const cutoff = new Date(Date.parse(this.now()) - retention * 60 * 60 * 1000).toISOString()
    return await this.database.transaction(async () => {
      let accepted = 0
      for (const row of rows) {
        for (const [phase, counts] of Object.entries(row.phases)) {
          await this.run(this.sql('ledger.upsertTelemetryHour'), [
            orgId, row.hourStart, phase, counts.entered, counts.refused, counts.faults,
          ])
          accepted += 1
        }
        const kpis = row.kpis
        if (kpis !== undefined) {
          const cache = kpis.cache
          const compression = kpis.compression
          await this.run(this.sql('ledger.upsertTelemetryHourKpis'), [
            orgId, row.hourStart,
            cache?.hits ?? null, cache?.misses ?? null,
            cache?.l1Hits ?? null, cache?.l1Misses ?? null,
            compression?.requests ?? null, compression?.applied ?? null,
            compression?.skipped ?? null, compression?.degraded ?? null,
            compression?.tokensBefore ?? null, compression?.tokensAfter ?? null,
          ])
        }
      }
      await this.run(this.sql('ledger.pruneTelemetryHours'), [orgId, cutoff])
      await this.run(this.sql('ledger.pruneTelemetryHourKpis'), [orgId, cutoff])
      return { accepted }
    })
  }

  /**
   * Load persisted hour rows for the 1d/1w telemetry windows.
   * @param scope - the tenant.
   * @param since - inclusive ISO lower bound on the hour start; all rows when absent.
   * @returns one row per hour, its phases grouped, oldest first.
   */
  async loadTelemetryHours(scope: TenantScope, since?: string): Promise<TelemetryHourRow[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      readonly hourStart: string
      readonly phase: string
      readonly entered: number
      readonly refused: number
      readonly faults: number
    }>(this.sql('ledger.loadTelemetryHours'), [orgId, since ?? ''])
    const byHour = new Map<string, Record<string, TelemetryPhaseCounts>>()
    for (const row of rows) {
      const phases = byHour.get(row.hourStart) ?? {}
      phases[row.phase] = {
        entered: Number(row.entered),
        refused: Number(row.refused),
        faults: Number(row.faults),
      }
      byHour.set(row.hourStart, phases)
    }
    const kpiRows = await this.all<{
      readonly hourStart: string
      readonly cacheHits: number | null
      readonly cacheMisses: number | null
      readonly cacheL1Hits: number | null
      readonly cacheL1Misses: number | null
      readonly compressionRequests: number | null
      readonly compressionApplied: number | null
      readonly compressionSkipped: number | null
      readonly compressionDegraded: number | null
      readonly compressionTokensBefore: number | null
      readonly compressionTokensAfter: number | null
    }>(this.sql('ledger.loadTelemetryHourKpis'), [orgId, since ?? ''])
    const kpisByHour = new Map<string, TelemetryHourRow['kpis']>()
    for (const row of kpiRows) {
      const hasCache = row.cacheHits !== null || row.cacheMisses !== null
        || row.cacheL1Hits !== null || row.cacheL1Misses !== null
      const hasCompression = row.compressionRequests !== null || row.compressionApplied !== null
        || row.compressionSkipped !== null || row.compressionDegraded !== null
        || row.compressionTokensBefore !== null || row.compressionTokensAfter !== null
      if (!hasCache && !hasCompression) continue
      kpisByHour.set(row.hourStart, {
        ...(hasCache ? {
          cache: {
            hits: row.cacheHits ?? 0, misses: row.cacheMisses ?? 0,
            l1Hits: row.cacheL1Hits ?? 0, l1Misses: row.cacheL1Misses ?? 0,
          },
        } : {}),
        ...(hasCompression ? {
          compression: {
            requests: row.compressionRequests ?? 0, applied: row.compressionApplied ?? 0,
            skipped: row.compressionSkipped ?? 0, degraded: row.compressionDegraded ?? 0,
            tokensBefore: row.compressionTokensBefore ?? 0, tokensAfter: row.compressionTokensAfter ?? 0,
          },
        } : {}),
      })
    }
    return [...byHour].map(([hourStart, phases]) => {
      const kpis = kpisByHour.get(hourStart)
      return { hourStart, phases, ...(kpis === undefined ? {} : { kpis }) }
    })
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GatewayConfigBundle versions
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Append a bundle version. The version counter is durable and never rewinds:
   * a rollback writes a new version with `derivedFrom` set.
   * @param scope - the tenant.
   * @param input - the version's fields.
   * @returns the stored row, with its assigned version.
   */
  async createBundleVersion<TDocument = unknown>(
    scope: TenantScope,
    input: BundleVersionInput<TDocument>,
  ): Promise<StoredBundleVersion<TDocument>> {
    const orgId = this.requireOrg(scope)
    return await this.database.transaction(async () => {
      const version = input.version ?? Number((await this.get<{ readonly version: number | string }>(
        this.sql('bundle.nextVersion'),
        [orgId],
      ))?.version ?? 1)
      // Refuse BEFORE writing: a validated draft outside the window is an
      // approval the operator must resolve, never a row we silently delete.
      await this.assertBundleRetention(orgId, version)
      await this.run(this.sql('bundle.insertVersion'), [
        orgId,
        version,
        input.formatVersion,
        input.generation,
        JSON.stringify(input.document),
        JSON.stringify(input.sectionDigests),
        input.state ?? 'draft',
        input.derivedFrom ?? null,
        input.authoredBy ?? null,
        input.confirmedBy ?? null,
        input.reason ?? null,
        input.validation === undefined ? null : JSON.stringify(input.validation),
        JSON.stringify(input.artifactDependencies),
        input.signature,
        input.kid,
        this.now(),
        null,
      ])
      // Pruning is deliberately NOT done here: drafting a version is not a
      // publish. It runs after activation and in the maintenance tick, so an
      // old active version still has its rollback predecessor available.
      const row = await this.get<BundleVersionRow>(this.sql('bundle.getVersion'), [orgId, version])
      if (row === undefined) throw new Error('the bundle version just written could not be read back')
      return mapBundleVersion<TDocument>(row)
    })
  }

  /**
   * Versions that must survive the cap, plus the first validated version that
   * would fall outside it. The active version and its immediate predecessor are
   * always retained; the predecessor matters when the active version is older
   * than the window (a long-lived pin).
   * @param orgId - the tenant.
   * @param candidate - a version about to be written, if any.
   */
  private async bundleRetentionPlan(
    orgId: string,
    candidate?: number,
  ): Promise<{ readonly keep: Set<number>; readonly conflict?: number }> {
    const rows = await this.all<{ readonly version: number | string; readonly state: string }>(
      this.sql('bundle.listVersionStates'), [orgId],
    )
    const versions = rows.map(row => Number(row.version))
    if (candidate !== undefined && !versions.includes(candidate)) versions.push(candidate)
    versions.sort((a, b) => b - a)
    const keep = new Set(versions.slice(0, this.keepVersions))
    const activeRow = await this.get<{ readonly version: number | string }>(this.sql('bundle.getActive'), [orgId])
    const active = Number(activeRow?.version ?? NO_ACTIVE_BUNDLE_VERSION)
    if (active > 0 && !keep.has(active)) {
      keep.add(active)
      const predecessor = rows
        .map(row => Number(row.version))
        .filter(version => version < active)
        .sort((a, b) => b - a)[0]
      if (predecessor !== undefined) keep.add(predecessor)
    }
    const conflict = rows.find(row => row.state === 'validated' && !keep.has(Number(row.version)))
    return {
      keep,
      ...(conflict === undefined ? {} : { conflict: Number(conflict.version) }),
    }
  }

  /** Raise {@link BundleRetentionConflictError} when a publish is unsafe. */
  private async assertBundleRetention(orgId: string, candidate?: number): Promise<void> {
    const { conflict } = await this.bundleRetentionPlan(orgId, candidate)
    if (conflict !== undefined) throw new BundleRetentionConflictError(conflict, this.keepVersions)
  }

  /**
   * Pre-flight the retention window for a bundle publish. The API calls this
   * before any other write so a conflict refuses the whole publication, not
   * just the version row. The candidate is the next version.
   * @param scope - the tenant.
   */
  async assertBundlePublishRetention(scope: TenantScope): Promise<void> {
    const orgId = this.requireOrg(scope)
    const candidate = Number((await this.get<{ readonly version: number | string }>(
      this.sql('bundle.nextVersion'), [orgId],
    ))?.version ?? 1)
    await this.assertBundleRetention(orgId, candidate)
  }

  /**
   * Delete prunable rows outside the retained set. Approvals go in the same
   * transaction as their version. With `force`, validated rows outside the
   * window are discarded too — an explicit operator override of the guard that
   * normally protects approved work. The active version and its predecessor are
   * always in `keep`, so neither can be removed here.
   * @param orgId - the tenant.
   * @param force - discard validated rows outside the window as well.
   * @returns the versions that were removed.
   */
  private async pruneBundleVersionsFor(orgId: string, force = false): Promise<readonly number[]> {
    const { keep } = await this.bundleRetentionPlan(orgId)
    const rows = await this.all<{ readonly version: number | string; readonly state: string }>(
      this.sql('bundle.listVersionStates'), [orgId],
    )
    const removed: number[] = []
    for (const row of rows) {
      const version = Number(row.version)
      if (keep.has(version)) continue
      const prunable = row.state === 'draft' || row.state === 'superseded'
        || (force && row.state === 'validated')
      if (!prunable) continue
      await this.run(this.sql('bundle.deleteVersionApprovals'), [orgId, version])
      await this.run(this.sql('bundle.deleteVersion'), [orgId, version])
      removed.push(version)
    }
    return removed
  }

  /**
   * The retention window the console's Rollback menu reports (`last N
   * versions`). Control-plane only; never sent to data planes.
   */
  bundleKeepVersions(): number {
    return this.keepVersions
  }

  /**
   * Control-plane maintenance hook: apply the retention cap outside a publish.
   * Never called on a request path. Approvals disappear with their version; the
   * immutable `admin_audit` rows remain. With `force`, validated versions
   * outside the window are discarded too so a publish can proceed, and the
   * removal is attributed to `actor` in `admin_audit` — approved work is only
   * ever deleted by an explicit, named operator action.
   * @param scope - the tenant.
   * @param options.force - discard validated versions outside the window.
   * @param options.actor - the operator named in the audit entry.
   * @returns how many versions were removed.
   */
  async pruneBundleVersions(
    scope: TenantScope,
    options: { readonly force?: boolean; readonly actor?: string } = {},
  ): Promise<number> {
    const orgId = this.requireOrg(scope)
    return await this.database.transaction(async () => {
      const removed = await this.pruneBundleVersionsFor(orgId, options.force === true)
      if (removed.length > 0) {
        const sorted = [...removed].sort((a, b) => a - b)
        await this.run(
          this.sql('bundle.appendPruneAudit'),
          [
            orgId,
            `bundle-prune-${globalThis.crypto.randomUUID()}`,
            options.actor ?? 'cli',
            'config.bundle-prune',
            `bundle@${sorted.join(',')}`,
            scopePath({ orgId }),
            'allow',
            this.now(),
            JSON.stringify({
              deleted: removed.length,
              versions: sorted,
              force: options.force === true,
              keepVersions: this.keepVersions,
            }),
          ],
        )
      }
      return removed.length
    })
  }

  /**
   * Read one bundle version.
   * @param scope - the tenant.
   * @param version - the version number.
   * @returns the stored row, or `undefined`.
   */
  async getBundleVersion<TDocument = unknown>(
    scope: TenantScope,
    version: number,
  ): Promise<StoredBundleVersion<TDocument> | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<BundleVersionRow>(this.sql('bundle.getVersion'), [orgId, version])
    return row === undefined ? undefined : mapBundleVersion<TDocument>(row)
  }

  /**
   * List a tenant's bundle versions, newest first.
   * @param scope - the tenant.
   * @returns every version, including never-activated drafts.
   */
  async listBundleVersions<TDocument = unknown>(
    scope: TenantScope,
  ): Promise<StoredBundleVersion<TDocument>[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<BundleVersionRow>(this.sql('bundle.listVersions'), [orgId])
    return rows.map(row => mapBundleVersion<TDocument>(row))
  }

  /**
   * Store the shared validator's report. Only a passing report moves the
   * version from `draft` to `validated` — a failed report is kept as evidence
   * but the version stays a draft, so activation can refuse it as not validated.
   * @param scope - the tenant.
   * @param version - the version number.
   * @param report - the diagnostics; stored verbatim as JSON.
   */
  async setBundleValidation(scope: TenantScope, version: number, report: unknown): Promise<void> {
    const orgId = this.requireOrg(scope)
    await this.run(this.sql('bundle.setValidation'), [JSON.stringify(report), orgId, version])
    if (typeof report === 'object' && report !== null && (report as { readonly ok?: unknown }).ok === true) {
      await this.run(this.sql('bundle.setState'), ['validated', orgId, version])
    }
  }

  /**
   * Record one approval. Callers enforce "the author may not approve their own
   * version" in `approvals: two` mode; the PK enforces one approval per principal.
   * @param scope - the tenant.
   * @param version - the version number.
   * @param input - the approver and reason.
   */
  async addBundleApproval(scope: TenantScope, version: number, input: BundleApprovalInput): Promise<void> {
    const orgId = this.requireOrg(scope)
    if (typeof input.principalId !== 'string' || input.principalId.length === 0) {
      throw new Error('a bundle approval needs a principal')
    }
    if (typeof input.role !== 'string' || input.role.length === 0) {
      throw new Error('a bundle approval needs a role')
    }
    await this.run(this.sql('bundle.addApproval'), [
      orgId, version, input.principalId, input.role,
      input.reason ?? null, input.at ?? this.now(),
    ])
  }

  /**
   * List a version's approvals in chronological order.
   * @param scope - the tenant.
   * @param version - the version number.
   * @returns the approvals.
   */
  async listBundleApprovals(scope: TenantScope, version: number): Promise<BundleApproval[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      readonly orgId: string
      readonly version: number | string
      readonly principalId: string
      readonly role: string
      readonly reason: string | null
      readonly at: string
    }>(this.sql('bundle.listApprovals'), [orgId, version])
    return rows.map(row => {
      const reason = bundleOptionalString(row.reason)
      return {
        orgId: String(row.orgId),
        version: Number(row.version),
        principalId: String(row.principalId),
        role: String(row.role),
        ...(reason === undefined ? {} : { reason }),
        at: String(row.at),
      }
    })
  }

  /**
   * The currently active version, or {@link NO_ACTIVE_BUNDLE_VERSION} before
   * the first activation. Use this value as `expectedActive` in a CAS.
   * @param scope - the tenant.
   * @returns the active version number.
   */
  async activeBundleVersion(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ readonly version: number | string }>(this.sql('bundle.getActive'), [orgId])
    return row === undefined ? NO_ACTIVE_BUNDLE_VERSION : Number(row.version)
  }

  /**
   * The next append-only version number. Compilation needs the number before a
   * version row exists, so callers use this to stamp the signed envelope.
   */
  async nextBundleVersion(scope: TenantScope): Promise<number> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{ readonly version: number | string }>(this.sql('bundle.nextVersion'), [orgId])
    return Number(row?.version ?? 1)
  }

  /**
   * Compare-and-set the active pointer, flip the version's state and supersede
   * the previous active version — all in **one transaction**. A CAS miss
   * returns `false` and leaves every version row untouched (the active pointer
   * is merely initialized to the "nothing active" token when it is missing).
   *
   * The caller appends the `config.activate` admin-audit row **after** this
   * promise resolves: the audit must describe a committed activation, never a
   * transaction that may still roll back.
   * @param scope - the tenant.
   * @param version - the version to activate.
   * @param expectedActive - the CAS token from {@link activeBundleVersion}.
   * @param at - the activation instant, ISO-8601 (injected for deterministic tests).
   * @returns whether the CAS succeeded.
   */
  async activateBundle(
    scope: TenantScope,
    version: number,
    expectedActive: number,
    at: string,
  ): Promise<boolean> {
    const orgId = this.requireOrg(scope)
    return await this.database.transaction(async () => {
      await this.run(this.sql('bundle.ensureActive'), [orgId, at])
      const changed = await this.run(this.sql('bundle.activateCas'), [version, at, orgId, expectedActive])
      if (changed === 0) return false
      await this.run(this.sql('bundle.markActive'), [at, orgId, version])
      await this.run(this.sql('bundle.supersedeOthers'), [orgId, version])
      // Retention follows every activation, in the same transaction as the
      // state flips. Never run on the data-plane request path.
      await this.pruneBundleVersionsFor(orgId)
      return true
    })
  }

  /**
   * Record a data plane's ACK, upserting on `(org, instance)`.
   * @param scope - the tenant.
   * @param input - the instance's report.
   */
  async recordBundleInstance(scope: TenantScope, input: BundleInstanceInput): Promise<void> {
    const orgId = this.requireOrg(scope)
    if (typeof input.instanceId !== 'string' || input.instanceId.length === 0) {
      throw new Error('a bundle instance needs an id')
    }
    const pending = JSON.stringify(input.pendingSections)
    const reportedAt = input.reportedAt ?? this.now()
    await this.run(this.sql('bundle.upsertInstance'), [
      orgId,
      input.instanceId,
      input.appliedVersion ?? null,
      pending,
      input.lastError ?? null,
      input.restartedAt ?? null,
      reportedAt,
    ])
  }

  /**
   * List the tenant's instance reports, one row per data plane.
   * @param scope - the tenant.
   * @returns the fleet table.
   */
  async listBundleInstances(scope: TenantScope): Promise<BundleInstanceRow[]> {
    const orgId = this.requireOrg(scope)
    const rows = await this.all<{
      readonly orgId: string
      readonly instanceId: string
      readonly appliedVersion: number | string | null
      readonly pendingSections: string | string[]
      readonly lastError: string | null
      readonly restartedAt: string | null
      readonly reportedAt: string
    }>(this.sql('bundle.listInstances'), [orgId])
    return rows.map(row => {
      const appliedVersion = bundleOptionalNumber(row.appliedVersion)
      const lastError = bundleOptionalString(row.lastError)
      const restartedAt = bundleOptionalString(row.restartedAt)
      return {
        orgId: String(row.orgId),
        instanceId: String(row.instanceId),
        ...(appliedVersion === undefined ? {} : { appliedVersion }),
        pendingSections: bundleJson<string[]>(row.pendingSections, []),
        ...(lastError === undefined ? {} : { lastError }),
        ...(restartedAt === undefined ? {} : { restartedAt }),
        reportedAt: String(row.reportedAt),
      }
    })
  }

  /**
   * Stamp the confirmation on a version. Kept separate from validation so the
   * two approval modes can confirm after the shared validator has run.
   * @param scope - the tenant.
   * @param version - the version number.
   * @param confirmedBy - the confirming principal.
   */
  async setBundleConfirmation(scope: TenantScope, version: number, confirmedBy: string): Promise<void> {
    const orgId = this.requireOrg(scope)
    if (typeof confirmedBy !== 'string' || confirmedBy.length === 0) {
      throw new Error('a bundle confirmation needs a principal')
    }
    await this.run(this.sql('bundle.setConfirmed'), [confirmedBy, orgId, version])
  }

  /**
   * Read the tenant's strict-version mode override.
   * @param scope - the tenant.
   * @returns the override, or `undefined` when the bootstrap/env default applies.
   */
  async bundlePublishMode(scope: TenantScope): Promise<BundlePublishModeRow | undefined> {
    const orgId = this.requireOrg(scope)
    const row = await this.get<{
      readonly strict: number | string
      readonly updatedAt: string
      readonly updatedBy: string
    }>(this.sql('bundle.getPublishMode'), [orgId])
    if (row === undefined) return undefined
    return {
      strict: Number(row.strict) === 1,
      updatedAt: String(row.updatedAt),
      updatedBy: String(row.updatedBy),
    }
  }

  /**
   * Persist the console's strict-version mode override.
   * @param scope - the tenant.
   * @param strict - the requested mode.
   * @param actor - the principal that made the change.
   * @param at - the change instant, ISO-8601 (injected for deterministic tests).
   * @returns the stored row.
   */
  async setBundlePublishMode(
    scope: TenantScope,
    strict: boolean,
    actor: string,
    at = this.now(),
  ): Promise<BundlePublishModeRow> {
    const orgId = this.requireOrg(scope)
    if (typeof actor !== 'string' || actor.length === 0) throw new Error('a mode change needs a principal')
    await this.run(this.sql('bundle.setPublishMode'), [orgId, strict ? 1 : 0, at, actor])
    return { strict, updatedAt: at, updatedBy: actor }
  }
}
