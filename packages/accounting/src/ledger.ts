// SPDX-License-Identifier: Apache-2.0
/**
 * The append-only usage ledger.
 *
 * Two backends share one contract:
 *
 * - **JSONL** — the OSS single-file default, one immutable line per record.
 * - **SQLite** — the same shape through `node:sqlite`, with database triggers
 *   that reject `UPDATE` and `DELETE` at the storage layer, so append-only is
 *   a property of the schema rather than a convention in the writer.
 *
 * The interface exposes no update and no delete. Re-sending a request id
 * appends a second row; it never rewrites the first.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RequestUsage, TokenUsage, UsagePrice } from '@aifudogs/gateway-core'

/** The billing and attribution fields a ledger row adds to the usage record. */
export interface LedgerBilling extends UsagePrice {
  /** The organization. */
  readonly orgId?: string
  /**
   * The node the row is attributed to (D81).
   *
   * One node per row. The path in the usage record's attribution carries the
   * lineage; this carries the node itself.
   */
  readonly orgUnitId?: string
  /**
   * The department.
   *
   * @deprecated Legacy attribution (D81). Rows written before the open tree
   * carry these four ids; they are **read**, never rewritten — the ledger is
   * append-only and a closed period must not move.
   */
  readonly departmentId?: string
  /**
   * The team.
   *
   * @deprecated Legacy attribution (D81); see {@link LedgerBilling.departmentId}.
   */
  readonly teamId?: string
  /**
   * The project.
   *
   * @deprecated Legacy attribution (D81); see {@link LedgerBilling.departmentId}.
   */
  readonly projectId?: string
  /**
   * The application.
   *
   * @deprecated Legacy attribution (D81); see {@link LedgerBilling.departmentId}.
   */
  readonly applicationId?: string
  /** The key. */
  readonly keyId?: string
  /** The principal. */
  readonly principalId?: string
}

/** One immutable ledger row. */
export type LedgerRecord = RequestUsage & LedgerBilling

/** The append-only ledger contract. */
export interface UsageLedger {
  /**
   * Append one record.
   * @param record - the record.
   */
  append(record: LedgerRecord): Promise<void>
  /**
   * Append a batch.
   * @param records - the records.
   */
  appendMany(records: readonly LedgerRecord[]): Promise<void>
  /**
   * Count the rows.
   * @returns the row count.
   */
  count(): Promise<number>
  /**
   * Read every row, oldest first.
   * @returns the rows.
   */
  readAll(): AsyncIterable<LedgerRecord>
  /** Release any resources. */
  close(): Promise<void>
}

/** Iterate a JSONL document's lines. */
async function* lines(path: string): AsyncGenerator<LedgerRecord> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const parts = text.split('\n')
  const last = parts.length - 1
  for (let index = 0; index < parts.length; index++) {
    const line = parts[index]!
    if (line.length === 0) continue
    try {
      yield JSON.parse(line) as LedgerRecord
    } catch (error) {
      // A crash can leave one torn final line. The complete rows before it are
      // still the billing record; only a malformed line *before* the tail is
      // corruption and must fail loudly.
      if (index === last && !text.endsWith('\n')) continue
      throw error
    }
  }
}

/**
 * The JSONL ledger: one append, one line, never rewritten.
 */
export class JsonlLedger implements UsageLedger {
  private readonly path: string

  constructor(path: string) {
    this.path = path
  }

  async append(record: LedgerRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    await appendFile(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  }

  async appendMany(records: readonly LedgerRecord[]): Promise<void> {
    if (records.length === 0) return
    await mkdir(dirname(this.path), { recursive: true })
    await appendFile(this.path, records.map(record => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600 })
  }

  async count(): Promise<number> {
    let count = 0
    for await (const _record of this.readAll()) count++
    return count
  }

  async *readAll(): AsyncGenerator<LedgerRecord> {
    yield* lines(this.path)
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}

/** The SQLite schema; the triggers make append-only structural. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS usage (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS usage_no_update
    BEFORE UPDATE ON usage BEGIN SELECT RAISE(ABORT, 'the usage ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS usage_no_delete
    BEFORE DELETE ON usage BEGIN SELECT RAISE(ABORT, 'the usage ledger is append-only'); END;
`

/**
 * The SQLite ledger (`node:sqlite`), one row per record.
 */
export class SqliteLedger implements UsageLedger {
  private readonly database: DatabaseSync

  constructor(path = ':memory:') {
    this.database = new DatabaseSync(path)
    this.database.exec(SCHEMA)
  }

  async append(record: LedgerRecord): Promise<void> {
    this.database
      .prepare('INSERT INTO usage (request_id, recorded_at, payload) VALUES (?, ?, ?)')
      .run(record.requestId, record.completedAt, JSON.stringify(record))
  }

  async appendMany(records: readonly LedgerRecord[]): Promise<void> {
    const statement = this.database.prepare(
      'INSERT INTO usage (request_id, recorded_at, payload) VALUES (?, ?, ?)',
    )
    this.database.exec('BEGIN')
    try {
      for (const record of records) {
        statement.run(record.requestId, record.completedAt, JSON.stringify(record))
      }
      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  async count(): Promise<number> {
    const row = this.database.prepare('SELECT COUNT(*) AS count FROM usage').get() as { count: number }
    return row.count
  }

  async *readAll(): AsyncGenerator<LedgerRecord> {
    const rows = this.database.prepare('SELECT payload FROM usage ORDER BY seq').all() as Array<{ payload: string }>
    for (const row of rows) yield JSON.parse(row.payload) as LedgerRecord
  }

  async close(): Promise<void> {
    this.database.close()
  }
}

/** The fields every ledger row must carry. */
export function assertLedgerRecord(value: unknown): asserts value is LedgerRecord {
  if (typeof value !== 'object' || value === null) throw new Error('a ledger record must be an object')
  const record = value as Partial<LedgerRecord>
  if (typeof record.requestId !== 'string' || record.requestId.length === 0) {
    throw new Error('a ledger record needs a request id')
  }
  if (typeof record.usage !== 'object' || record.usage === null) {
    throw new Error(`the ledger record "${record.requestId}" has no usage`)
  }
  const usage = record.usage as Partial<TokenUsage>
  if (typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') {
    throw new Error(`the ledger record "${record.requestId}" has malformed usage`)
  }
}
