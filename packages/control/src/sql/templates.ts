// SPDX-License-Identifier: Apache-2.0
/**
 * The few statements that cannot live in a `.sql` file because their table
 * name is data, not syntax.
 *
 * An interpolated identifier is never a parameter, so the name is validated
 * against the SQL identifier shape before it reaches the statement. Callers
 * pass literals from the store; the check is the guard that keeps a future
 * caller from handing a request value to it.
 */

/** The shape of a table or column name the gateway owns. */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/

/** Refuse an identifier that is not a plain lower-case SQL name. */
function identifier(value: string): string {
  if (!IDENTIFIER.test(value)) throw new Error(`"${value}" is not a SQL identifier`)
  return value
}

/**
 * Delete one tenant-scoped row by id.
 * @param table - the table name.
 * @returns the statement.
 */
export function deleteTenantRow(table: string): string {
  return `DELETE FROM ${identifier(table)} WHERE org_id = ? AND id = ?`
}

/**
 * Read one tenant-scoped row's id.
 * @param table - the table name.
 * @returns the statement.
 */
export function tenantRowExists(table: string): string {
  return `SELECT id FROM ${identifier(table)} WHERE org_id = ? AND id = ?`
}

/**
 * The SQLite column list of a table.
 * @param table - the table name.
 * @returns the statement.
 */
export function tableInfo(table: string): string {
  return `PRAGMA table_info(${identifier(table)})`
}

/**
 * The Postgres column list of a table.
 * @returns the statement, with a `?` parameter for the table name.
 */
export function informationSchemaColumns(): string {
  return 'SELECT column_name FROM information_schema.columns WHERE table_name = ?'
}

/**
 * Add a column a table predates.
 * @param table - the table name.
 * @param column - the column name.
 * @param definition - the type and constraints, from the dialect.
 * @returns the statement.
 */
export function addColumn(table: string, column: string, definition: string): string {
  return `ALTER TABLE ${identifier(table)} ADD COLUMN ${identifier(column)} ${definition}`
}
