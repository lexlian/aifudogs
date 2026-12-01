// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs budgets` — declarative seeding and snapshot inspection.
 *
 * The control plane is the only writer of budget rows. The trust root is the
 * `budget` section of the signed `GatewayConfigBundle`; the snapshot itself is
 * an unsigned document plus a content digest, so this command applies rows over
 * the existing admin API and validates the snapshot with the exact check the
 * data plane runs at load time. It never touches `control.sqlite` directly,
 * never signs, and never writes a snapshot cache.
 *
 * See the `budget` section of `docs/architecture.md` §6 for the six-key
 * document and the snapshot's digest rule.
 */

import { readFile } from 'node:fs/promises'
import {
  BUDGET_TARGET_KINDS,
  BUDGET_WINDOWS,
  validateSnapshot,
} from '@aifudogs/gateway-budget'
import type { BudgetSnapshot, BudgetTargetKind, BudgetWindow } from '@aifudogs/gateway-budget'
import { CORE_SCHEMA, load } from 'js-yaml'
import { AdminApiError, createAdminClient } from './admin-client.ts'
import { printJson } from './output.ts'

/** The parsed `budgets` command shape. */
export interface BudgetsCommandShape {
  readonly sub: 'sync' | 'show' | 'verify'
  readonly json: boolean
  readonly file?: string
  readonly dryRun: boolean
}

/** Everything the command needs, resolved by the composition root. */
export interface RunBudgetsOptions {
  /** The control-plane base URL, e.g. `http://127.0.0.1:9080`. */
  readonly url: string
  /** The admin bearer token. */
  readonly token?: string
  /** The organization the control plane administers. */
  readonly org: string
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch
  readonly write?: (line: string) => void
  readonly writeJson?: (value: unknown) => void
}

/** One declared budget tag. */
interface TagDecl {
  readonly id?: string
  readonly name: string
}

/** One declared spend limit. */
interface LimitDecl {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly warnMicros?: number
  readonly hardMicros?: number
}

/** One declared minute-rate limit. */
interface RateDecl {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly rpm?: number
  readonly tpm?: number
}

/** One declared temporary exception. */
interface ExceptionDecl {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly extraMicros: number
  readonly expiresAt: string
}

/** The declarative document. */
interface BudgetFile {
  readonly version: number
  readonly org?: string
  readonly tags: readonly TagDecl[]
  readonly limits: readonly LimitDecl[]
  readonly rateLimits: readonly RateDecl[]
  readonly exceptions: readonly ExceptionDecl[]
}

/** Existing rows, as the control plane returns them. */
interface Existing {
  readonly tags: readonly { id: string; name: string }[]
  readonly limits: readonly (Row & { window: string; warnMicros?: number; hardMicros?: number })[]
  readonly rateLimits: readonly (Row & { rpm?: number; tpm?: number })[]
  readonly exceptions: readonly (Row & { window: string; expiresAt: string })[]
}

/** The fields shared by every stored row. */
interface Row {
  readonly id: string
  readonly targetKind: string
  readonly targetId: string
}

/** What one `sync` did. */
interface Applied {
  tags: number
  limits: number
  rateLimits: number
  exceptions: number
}

/** A printable change. */
interface Change {
  readonly action: 'create' | 'update' | 'unchanged'
  readonly kind: string
  readonly target: string
}

/** Row counts as both the snapshot and the CLI report them. */
interface Counts {
  readonly tags: number
  readonly limits: number
  readonly rateLimits: number
  readonly exceptions: number
}

/** The JSON result of `sync`. */
interface SyncResult {
  readonly org: string
  readonly generation: number
  readonly applied: Applied
  readonly counts: Counts
  readonly changes: readonly Change[]
}

/** The JSON result of `show`/`verify`. */
interface SnapshotResult {
  readonly ok: boolean
  readonly generation?: number
  readonly compiledAt?: string
  readonly contentDigest?: string
  readonly counts?: Counts
  readonly reason?: string
  readonly path?: string
}

/** Read a file and parse it as a budgets.yaml document. */
export function parseBudgetFile(text: string): BudgetFile {
  const raw = load(text, { schema: CORE_SCHEMA })
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('budgets.yaml: expected a mapping')
  }
  const doc = raw as Record<string, unknown>
  if (doc.version !== undefined && doc.version !== 1) {
    throw new Error(`budgets.yaml: unsupported version ${String(doc.version)}`)
  }
  const org = optionalString(doc, 'org')
  const tags = arrayOf(doc, 'tags').map((value) => {
    const row = asObject(value, 'tags')
    return {
      ...(optionalString(row, 'id') !== undefined ? { id: optionalString(row, 'id')! } : {}),
      name: requiredString(row, 'name', 'tags'),
    }
  })
  const limits = arrayOf(doc, 'limits').map((value) => {
    const row = asObject(value, 'limits')
    return {
      targetKind: targetKindOf(row),
      targetId: requiredString(row, 'targetId', 'limits'),
      window: windowOf(row),
      ...(optionalMicros(row, 'warnMicros') !== undefined ? { warnMicros: optionalMicros(row, 'warnMicros')! } : {}),
      ...(optionalMicros(row, 'hardMicros') !== undefined ? { hardMicros: optionalMicros(row, 'hardMicros')! } : {}),
    }
  })
  const rateLimits = arrayOf(doc, 'rateLimits').map((value) => {
    const row = asObject(value, 'rateLimits')
    const rpm = optionalPositive(row, 'rpm')
    const tpm = optionalPositive(row, 'tpm')
    if (rpm === undefined && tpm === undefined) {
      throw new Error('rateLimits: an entry needs rpm, tpm, or both')
    }
    return {
      targetKind: targetKindOf(row),
      targetId: requiredString(row, 'targetId', 'rateLimits'),
      ...(rpm !== undefined ? { rpm } : {}),
      ...(tpm !== undefined ? { tpm } : {}),
    }
  })
  const exceptions = arrayOf(doc, 'exceptions').map((value) => {
    const row = asObject(value, 'exceptions')
    const expiresAt = requiredString(row, 'expiresAt', 'exceptions')
    if (Number.isNaN(Date.parse(expiresAt))) {
      throw new Error('exceptions: expiresAt is not an ISO 8601 instant')
    }
    return {
      targetKind: targetKindOf(row),
      targetId: requiredString(row, 'targetId', 'exceptions'),
      window: windowOf(row),
      extraMicros: requiredMicros(row, 'extraMicros', 'exceptions'),
      expiresAt,
    }
  })
  return { version: 1, ...(org !== undefined ? { org } : {}), tags, limits, rateLimits, exceptions }
}

/** An admin-API client bound to one control plane. */
class AdminClient {
  private readonly client: ReturnType<typeof createAdminClient>

  constructor(options: RunBudgetsOptions) {
    this.client = createAdminClient({
      baseUrl: `${options.url.replace(/\/$/, '')}/admin/api/admin`,
      token: options.token,
      timeoutMs: 10_000,
      fetch: options.fetch,
    })
  }

  async call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    try {
      return await this.client.call(method, path, body)
    } catch (error) {
      // The budgets surface has always named the method and path; a caller that
      // switches on the refusal code uses `config` (bundle) instead.
      if (error instanceof AdminApiError) {
        throw new Error(`${method} ${path}: ${error.message}`)
      }
      throw error
    }
  }

  /**
   * The control plane's unsigned snapshot projection.
   *
   * The route answers `{snapshot, signature, contentDigest}` for older readers;
   * `signature` is always empty now, so this command reads only the document and
   * its content id.
   */
  async snapshot(): Promise<{ snapshot: BudgetSnapshot; contentDigest?: string }> {
    const body = await this.call('GET', '/budgets/snapshot') as {
      snapshot?: unknown
      contentDigest?: unknown
    } | undefined
    if (body?.snapshot === undefined || body.snapshot === null || typeof body.snapshot !== 'object') {
      throw new Error('the control plane did not return a budget snapshot')
    }
    return {
      snapshot: body.snapshot as BudgetSnapshot,
      ...(typeof body.contentDigest === 'string' && body.contentDigest.length > 0
        ? { contentDigest: body.contentDigest }
        : {}),
    }
  }
}

/** Count the rows in a validated snapshot. */
function countsOf(snapshot: BudgetSnapshot): Counts {
  return {
    tags: snapshot.tags?.length ?? 0,
    limits: snapshot.limits.length,
    rateLimits: snapshot.rateLimits?.length ?? 0,
    exceptions: snapshot.exceptions.length,
  }
}

/** Validate an unsigned document with the data-plane check. */
function inspect(snapshot: BudgetSnapshot): SnapshotResult {
  const result = validateSnapshot(snapshot)
  if (!result.ok) return { ok: false, reason: result.reason }
  return {
    ok: true,
    generation: result.snapshot.generation,
    compiledAt: result.snapshot.compiledAt,
    counts: countsOf(result.snapshot),
  }
}

/** The natural key that makes a declared row idempotent. */
function keyOf(row: { readonly targetKind: string; readonly targetId: string }, window?: string): string {
  return `${row.targetKind}|${row.targetId}${window === undefined ? '' : `|${window}`}`
}

/** Converge the declared rows onto the control plane. */
async function seed(client: AdminClient, file: BudgetFile, dryRun: boolean): Promise<{ applied: Applied; changes: Change[] }> {
  const current = await client.call('GET', '/budgets') as Existing
  const applied: Applied = { tags: 0, limits: 0, rateLimits: 0, exceptions: 0 }
  const changes: Change[] = []
  // One gate for every mutation: a dry run computes the same plan but writes
  // nothing, including to the control plane's rows.
  const put = async (method: 'POST' | 'PATCH', path: string, body?: unknown): Promise<void> => {
    if (!dryRun) await client.call(method, path, body)
  }

  const tagIds = new Set(current.tags.map(tag => tag.id))
  for (const tag of file.tags) {
    const id = tag.id ?? tag.name
    if (tagIds.has(id)) {
      changes.push({ action: 'unchanged', kind: 'tag', target: id })
      continue
    }
    await put('POST', '/budgets/tags', { ...(tag.id !== undefined ? { id: tag.id } : {}), name: tag.name })
    tagIds.add(id)
    applied.tags++
    changes.push({ action: 'create', kind: 'tag', target: id })
  }

  const limits = new Map(current.limits.map(row => [keyOf(row, row.window), row]))
  for (const limit of file.limits) {
    const key = keyOf(limit, limit.window)
    const existing = limits.get(key)
    if (existing === undefined) {
      await put('POST', '/budgets/limits', limit)
      applied.limits++
      changes.push({ action: 'create', kind: 'limit', target: key })
    } else if (existing.warnMicros !== limit.warnMicros || existing.hardMicros !== limit.hardMicros) {
      await put('PATCH', `/budgets/limits/${encodeURIComponent(existing.id)}`, {
        warnMicros: limit.warnMicros ?? null,
        hardMicros: limit.hardMicros ?? null,
      })
      applied.limits++
      changes.push({ action: 'update', kind: 'limit', target: key })
    } else {
      changes.push({ action: 'unchanged', kind: 'limit', target: key })
    }
  }

  const rates = new Map(current.rateLimits.map(row => [keyOf(row), row]))
  for (const rate of file.rateLimits) {
    const key = keyOf(rate)
    const existing = rates.get(key)
    if (existing === undefined) {
      await put('POST', '/budgets/rate-limits', rate)
      applied.rateLimits++
      changes.push({ action: 'create', kind: 'rateLimit', target: key })
    } else if (existing.rpm !== rate.rpm || existing.tpm !== rate.tpm) {
      await put('PATCH', `/budgets/rate-limits/${encodeURIComponent(existing.id)}`, {
        rpm: rate.rpm ?? null,
        tpm: rate.tpm ?? null,
      })
      applied.rateLimits++
      changes.push({ action: 'update', kind: 'rateLimit', target: key })
    } else {
      changes.push({ action: 'unchanged', kind: 'rateLimit', target: key })
    }
  }

  const exceptions = new Set(current.exceptions.map(row => keyOf(row, `${row.window}|${row.expiresAt}`)))
  for (const exception of file.exceptions) {
    const key = keyOf(exception, `${exception.window}|${exception.expiresAt}`)
    if (exceptions.has(key)) {
      changes.push({ action: 'unchanged', kind: 'exception', target: key })
      continue
    }
    await put('POST', '/budgets/exceptions', exception)
    exceptions.add(key)
    applied.exceptions++
    changes.push({ action: 'create', kind: 'exception', target: key })
  }
  return { applied, changes }
}

/** Run `aifudogs budgets ...`. */
export async function runBudgets(command: BudgetsCommandShape, options: RunBudgetsOptions): Promise<number> {
  const write = options.write ?? ((line: string) => console.log(line))
  const writeJson = options.writeJson ?? printJson
  const client = new AdminClient(options)

  if (command.sub === 'verify') {
    if (command.file === undefined) throw new Error('budgets verify needs --file <snapshot.json>')
    let snapshot: unknown
    try {
      snapshot = JSON.parse(await readFile(command.file, 'utf8'))
    } catch {
      // A missing or non-JSON file is an operator error, not a refusal.
      throw new Error(`could not read a budget snapshot from ${command.file}`)
    }
    const result: SnapshotResult = { ...inspect(snapshot as BudgetSnapshot), path: command.file }
    if (command.json) writeJson(result)
    else write(result.ok
      ? `verified ${command.file}: generation ${String(result.generation)}, compiled ${result.compiledAt ?? 'unknown'}, ${countText(result.counts)}`
      : `REFUSED ${command.file}: ${result.reason ?? 'invalid snapshot'}`)
    return result.ok ? 0 : 1
  }

  // `show` and `sync` both reach the control plane. Probe first so a dead plane
  // reads as an operator error, not a fetch stack.
  await client.call('GET', '/budgets')
  if (command.sub === 'show') {
    const projected = await client.snapshot()
    const inspected = inspect(projected.snapshot)
    const result: SnapshotResult = projected.contentDigest === undefined
      ? inspected
      : { ...inspected, contentDigest: projected.contentDigest }
    if (command.json) writeJson(result)
    else write(result.ok
      ? `generation ${String(result.generation)}, ${countText(result.counts)}${digestText(result.contentDigest)}`
      : `REFUSED: ${result.reason ?? 'invalid snapshot'}`)
    return result.ok ? 0 : 1
  }

  if (command.file === undefined) throw new Error('budgets sync needs --file <budgets.yaml>')
  const file = parseBudgetFile(await readFile(command.file, 'utf8'))
  const org = file.org ?? options.org
  if (file.org !== undefined && file.org !== options.org) {
    throw new Error(`budgets.yaml names org "${file.org}" but the control plane owns "${options.org}"`)
  }
  const { applied, changes } = await seed(client, file, command.dryRun)
  if (command.dryRun) {
    if (command.json) writeJson({ org, dryRun: true, changes })
    else for (const change of changes) write(`${change.action} ${change.kind} ${change.target}`)
    return 0
  }

  // No cache is written: an unsigned document is not a verification result.
  // Read the control plane's compiled snapshot back and report what it holds.
  const projected = await client.snapshot()
  const inspected = inspect(projected.snapshot)
  if (!inspected.ok) throw new Error(`the control plane refused the budget snapshot: ${inspected.reason ?? 'invalid'}`)
  if (inspected.generation === 0 || (inspected.counts?.limits === 0 && inspected.counts?.rateLimits === 0)) {
    throw new Error('the snapshot has no budget rows; enforcement would be a no-op. Add at least one limit.')
  }
  const outcome: SyncResult = {
    org,
    generation: inspected.generation ?? projected.snapshot.generation,
    applied,
    counts: inspected.counts ?? countsOf(projected.snapshot),
    changes,
  }
  if (command.json) writeJson(outcome)
  else {
    write(`generation ${String(outcome.generation)}: ${countText(outcome.counts)}`)
    write(`applied: ${String(applied.tags)} tags, ${String(applied.limits)} limits, ${String(applied.rateLimits)} rate limits, ${String(applied.exceptions)} exceptions`)
  }
  return 0
}

/** Render the row counts for a text line. */
function countText(counts: Counts | undefined): string {
  if (counts === undefined) return 'no counts'
  return `${String(counts.tags)} tags, ${String(counts.limits)} limits, ${String(counts.rateLimits)} rate limits, ${String(counts.exceptions)} exceptions`
}

/** Render a short content id, or nothing when the plane did not send one. */
function digestText(digest: string | undefined): string {
  return digest === undefined ? '' : `, digest ${digest.slice(0, 12)}`
}

// Helpers keep the YAML grammar strict: a typo is an error, never a dropped row.
function asObject(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where}: expected a mapping`)
  }
  return value as Record<string, unknown>
}

function arrayOf(doc: Record<string, unknown>, field: string): readonly unknown[] {
  const value = doc[field]
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${field}: expected a sequence`)
  return value
}

function optionalString(row: Record<string, unknown>, field: string): string | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field}: expected a non-empty string`)
  return value
}

function requiredString(row: Record<string, unknown>, field: string, where: string): string {
  const value = optionalString(row, field)
  if (value === undefined) throw new Error(`${where}: ${field} is required`)
  return value
}

function targetKindOf(row: Record<string, unknown>): BudgetTargetKind {
  const value = requiredString(row, 'targetKind', 'budget row')
  if (!(BUDGET_TARGET_KINDS as readonly string[]).includes(value)) {
    throw new Error(`targetKind "${value}" is not one of ${BUDGET_TARGET_KINDS.join(', ')}`)
  }
  return value as BudgetTargetKind
}

function windowOf(row: Record<string, unknown>): BudgetWindow {
  const value = requiredString(row, 'window', 'budget row')
  if (!(BUDGET_WINDOWS as readonly string[]).includes(value)) {
    throw new Error(`window "${value}" is not one of ${BUDGET_WINDOWS.join(', ')}`)
  }
  return value as BudgetWindow
}

function optionalMicros(row: Record<string, unknown>, field: string): number | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field}: expected non-negative integer micros`)
  return value as number
}

function requiredMicros(row: Record<string, unknown>, field: string, where: string): number {
  const value = optionalMicros(row, field)
  if (value === undefined) throw new Error(`${where}: ${field} is required`)
  return value
}

function optionalPositive(row: Record<string, unknown>, field: string): number | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field}: expected a positive integer`)
  return value as number
}
