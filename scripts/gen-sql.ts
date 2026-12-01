// SPDX-License-Identifier: Apache-2.0
/**
 * Generate the control-plane SQL module from the `.sql` files.
 *
 * The `.sql` files are the authoring source; this script parses their
 * `-- name: <domain>.<statement>` markers and emits a checked TypeScript
 * module. `tsc` and the single-file esbuild bundle therefore need no asset
 * handling, and a drifted generated module fails the build instead of the
 * runtime.
 *
 * Token vocabulary (deliberately tiny): `{{text}}`, `{{json}}`,
 * `{{autoincrement}}`. Everything else is plain SQL with `?` placeholders,
 * rewritten for Postgres by the dialect seam.
 *
 * Usage: `node scripts/gen-sql.ts` writes `src/sql/generated.ts`;
 * `node scripts/gen-sql.ts --check` fails on drift.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const sqlDirectory = join(root, 'packages/control/src/sql')
const outputPath = join(sqlDirectory, 'generated.ts')

/** The tokens the renderer understands. */
const TOKENS = new Set(['text', 'json', 'autoincrement'])

/** A statement marker, e.g. `-- name: org.listDepartments`. */
const NAME = /^-- name: ([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)$/

/** One parsed statement. */
interface Statement {
  readonly name: string
  readonly sql: string
}

/** Parse one `.sql` file. */
function parse(file: string): Statement[] {
  const text = readFileSync(join(sqlDirectory, file), 'utf8')
  const statements: Statement[] = []
  let name: string | undefined
  let body: string[] = []
  const flush = (): void => {
    if (name === undefined) return
    const sql = body.join('\n').trim()
    if (sql.length === 0) throw new Error(`${file}: ${name} has no SQL`)
    statements.push({ name, sql })
  }
  for (const line of text.split('\n')) {
    const match = NAME.exec(line)
    if (match?.[1] !== undefined) {
      flush()
      name = match[1]
      body = []
      continue
    }
    if (line.trimStart().startsWith('-- name:')) {
      throw new Error(`${file}: malformed statement marker: ${line}`)
    }
    body.push(line)
  }
  flush()
  return statements
}

const statements = readdirSync(sqlDirectory)
  .filter(entry => entry.endsWith('.sql'))
  .sort()
  .flatMap(parse)

const byName = new Map<string, string>()
for (const statement of statements) {
  if (byName.has(statement.name)) throw new Error(`duplicate statement name: ${statement.name}`)
  byName.set(statement.name, statement.sql)
  for (const match of statement.sql.matchAll(/\{\{([^}]+)\}\}/g)) {
    const token = match[1] ?? ''
    if (!TOKENS.has(token)) {
      throw new Error(`${statement.name}: unknown token {{${token}}}`)
    }
  }
  if (statement.sql.includes('${')) {
    throw new Error(`${statement.name}: a .sql file must not contain JavaScript interpolation`)
  }
}

/** A single-quoted TypeScript string, matching the workspace style. */
function quote(value: string): string {
  return `'${value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')}'`
}

const names = [...byName.keys()].sort()
const body = names.map(name => `  ${quote(name)}: ${quote(byName.get(name) ?? '')},`).join('\n')
const generated = `// SPDX-License-Identifier: Apache-2.0
/**
 * Generated from the .sql files in this directory — do not edit.
 * Regenerate with \`pnpm run gen:sql\`; \`pnpm run verify:sql\` checks it.
 */
export const SQL_STATEMENTS = {
${body}
} as const

export type SqlStatementName = keyof typeof SQL_STATEMENTS
`

if (process.argv.includes('--check')) {
  const current = readFileSync(outputPath, 'utf8')
  if (current !== generated) {
    console.error('✗ src/sql/generated.ts is out of date: run `pnpm run gen:sql`')
    process.exit(1)
  }
  console.log(`✓ the SQL module matches the .sql files (${names.length} statements)`)
} else {
  writeFileSync(outputPath, generated)
  console.log(`✓ wrote ${names.length} statements to src/sql/generated.ts`)
}
