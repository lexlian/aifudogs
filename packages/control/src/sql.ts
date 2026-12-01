// SPDX-License-Identifier: Apache-2.0
/**
 * The SQL seam (decision D5).
 *
 * The control plane's store is SQL from day one. SQLite is the OSS tier's
 * backend; Postgres is the hosted tier's. The seam is drawn at the
 * **dialect**, not at the driver, so the store's queries are written once
 * and both backends run them:
 *
 * | | SQLite | Postgres |
 * |---|---|---|
 * | placeholders | `?` | `$1`, `$2` |
 * | text | `TEXT` | `TEXT` |
 * | integer | `INTEGER` | `BIGINT` |
 * | json | `TEXT` | `JSONB` |
 * | timestamps | `TEXT` (ISO 8601) | `TIMESTAMPTZ` |
 *
 * The Postgres driver is **injected**, not imported: `pg` is not in the
 * production closure yet, and a deployment that needs it supplies a driver
 * that satisfies {@link PostgresDriver}. The store never learns which
 * backend it is talking to.
 */

import { DatabaseSync } from 'node:sqlite'

/** The SQL dialects the control plane speaks. */
export type SqlDialectName = 'sqlite' | 'postgres'

/** One dialect's differences. */
export interface SqlDialect {
  /** The dialect's name. */
  readonly name: SqlDialectName
  /** The placeholder for the nth parameter. */
  placeholder(index: number): string
  /** The column types the schema uses. */
  readonly types: {
    readonly text: string
    readonly integer: string
    readonly json: string
    readonly timestamp: string
  }
  /** Whether the dialect supports `RETURNING`. */
  readonly supportsReturning: boolean
}

/** The SQLite dialect. */
export const SQLITE_DIALECT: SqlDialect = {
  name: 'sqlite',
  placeholder: () => '?',
  types: {
    text: 'TEXT',
    integer: 'INTEGER',
    json: 'TEXT',
    timestamp: 'TEXT',
  },
  supportsReturning: false,
}

/** The Postgres dialect. */
export const POSTGRES_DIALECT: SqlDialect = {
  name: 'postgres',
  placeholder: (index: number) => `$${index + 1}`,
  types: {
    text: 'TEXT',
    integer: 'BIGINT',
    json: 'JSONB',
    timestamp: 'TIMESTAMPTZ',
  },
  supportsReturning: true,
}

/**
 * The database contract the store is written against.
 *
 * The methods are asynchronous so a network-backed driver fits the same
 * interface as the embedded one; the SQLite implementation resolves
 * immediately.
 */
export interface SqlDatabase {
  /** The dialect the database speaks. */
  readonly dialect: SqlDialect
  /** Run a statement with no result. */
  exec(sql: string): Promise<void>
  /** Run a statement, returning the rows it produced. */
  all<T>(sql: string, params?: readonly unknown[]): Promise<T[]>
  /** Run a statement, returning the first row it produced. */
  get<T>(sql: string, params?: readonly unknown[]): Promise<T | undefined>
  /** Run a statement and return the number of rows it changed. */
  run(sql: string, params?: readonly unknown[]): Promise<number>
  /** Run a function inside a transaction. */
  transaction<T>(fn: () => Promise<T>): Promise<T>
  /** Release the database's resources. */
  close(): Promise<void>
}

/** The SQLite database (`node:sqlite`). */
export class SqliteDatabase implements SqlDatabase {
  /** The dialect the database speaks. */
  readonly dialect = SQLITE_DIALECT
  private readonly database: DatabaseSync

  constructor(path = ':memory:') {
    this.database = new DatabaseSync(path)
    this.database.exec('PRAGMA foreign_keys = ON')
    // A long admin read (e.g. the consumption roll-up over the usage ledger)
    // must not block an unrelated write such as a session touch. WAL lets the
    // two proceed together; the timeout covers the checkpoint/DDL paths that
    // still need an exclusive lock.
    this.database.exec('PRAGMA journal_mode = WAL')
    this.database.exec('PRAGMA busy_timeout = 5000')
  }

  async exec(sql: string): Promise<void> {
    this.database.exec(sql)
  }

  async all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.database.prepare(sql).all(...(params as never[])) as T[]
  }

  async get<T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    return this.database.prepare(sql).get(...(params as never[])) as T | undefined
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<number> {
    const result = this.database.prepare(sql).run(...(params as never[]))
    return Number(result.changes)
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.database.exec('BEGIN')
    try {
      const result = await fn()
      this.database.exec('COMMIT')
      return result
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  async close(): Promise<void> {
    this.database.close()
  }
}

/**
 * The driver a Postgres database needs.
 *
 * The shape is the one `pg` exposes, reduced to what the control plane
 * uses, so the `pg` package itself is not a dependency of this workspace.
 */
export interface PostgresDriver {
  /** Run a query and return its rows. */
  query<T>(sql: string, params: readonly unknown[]): Promise<T[]>
  /** Run a statement with no result. */
  exec(sql: string): Promise<void>
  /** Release the driver's resources. */
  close(): Promise<void>
}

/** The Postgres database, over an injected driver. */
export class PostgresDatabase implements SqlDatabase {
  /** The dialect the database speaks. */
  readonly dialect = POSTGRES_DIALECT
  private readonly driver: PostgresDriver

  constructor(driver: PostgresDriver) {
    this.driver = driver
  }

  async exec(sql: string): Promise<void> {
    await this.driver.exec(sql)
  }

  async all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return await this.driver.query<T>(sql, params)
  }

  async get<T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    const rows = await this.driver.query<T>(sql, params)
    return rows[0]
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<number> {
    const rows = await this.driver.query<{ count?: string | number }>(
      `WITH changed AS (${sql}) SELECT COUNT(*) AS count FROM changed`,
      params,
    )
    const count = rows[0]?.count ?? 0
    return typeof count === 'number' ? count : Number(count)
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.driver.exec('BEGIN')
    try {
      const result = await fn()
      await this.driver.exec('COMMIT')
      return result
    } catch (error) {
      await this.driver.exec('ROLLBACK')
      throw error
    }
  }

  async close(): Promise<void> {
    await this.driver.close()
  }
}

/**
 * Rewrite a query's `?` placeholders into the dialect's form.
 *
 * The store writes its queries with `?` — the SQLite form — and the seam
 * rewrites them for Postgres. A `?` inside a string literal is left alone,
 * so a literal `?` in a query does not corrupt the rewrite.
 * @param sql - the query.
 * @param dialect - the dialect.
 * @returns the rewritten query.
 */
export function rewritePlaceholders(sql: string, dialect: SqlDialect): string {
  if (dialect.name === 'sqlite') return sql
  let index = 0
  let result = ''
  let inString = false
  for (const character of sql) {
    if (character === "'") {
      inString = !inString
      result += character
      continue
    }
    if (character === '?' && !inString) {
      result += dialect.placeholder(index++)
      continue
    }
    result += character
  }
  return result
}
