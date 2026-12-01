// SPDX-License-Identifier: Apache-2.0
/**
 * The source-literal allowlist gate.
 *
 * Some literals are a fact with one home: the control port, its SQLite file,
 * the scope-root path segment, a hot-path `console.log`. Each has caused a
 * shipped bug when a second home appeared (AGENTS.md R11). This gate keeps the policy in a data file —
 * `config/gates/source-literals.json` — so a false positive is a one-line
 * edit, not a code change, and turning an entry off is `enabled: false`.
 *
 * Kept dependency-free and with exported pure helpers so the gate self-test
 * can feed drifted sources through it and prove it fails (a gate nobody has seen fail may be a no-op).
 *
 * Usage:
 *   node scripts/verify-source-literals.ts
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from './console-source-scan.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const manifestPath = 'config/gates/source-literals.json'

/** A source file as a repo-relative path plus its text. */
export interface SourceFile {
  readonly path: string
  readonly content: string
}

/** One fingerprint's policy. */
export interface LiteralEntry {
  readonly id: string
  /** Exact text (`literal`, the default) or a regex source (`regex`). */
  readonly pattern: string
  readonly mode?: 'literal' | 'regex'
  /** Repo-relative globs scanned for this fingerprint. */
  readonly scope: readonly string[]
  /** Repo-relative files where the fingerprint is legitimate. */
  readonly allow: readonly string[]
  /** The canonical home; must appear in `allow`. `null` for a pure ban. */
  readonly owner: string | null
  /** Why this fingerprint is tracked, tying it to a principle or a past bug. */
  readonly reason: string
  /** Set false to park an entry without deleting it. */
  readonly enabled?: boolean
  /** When false, a hit is a warning rather than a failure. */
  readonly strict?: boolean
}

export interface LiteralManifest {
  readonly entries: readonly LiteralEntry[]
}

/**
 * Literal-absence checks folded in from the unit-test source scans.
 * A deleted helper and a stale doc claim are facts
 * with no home and no runtime surface, so they belong in this static gate,
 * not in a Vitest suite. The comment-count assertion was dropped outright:
 * a comment cannot regress behaviour.
 */
export const FOLDED_ENTRIES: readonly LiteralEntry[] = [
  {
    id: 'deleted-open-ai-body-text',
    pattern: 'openAiBodyText',
    mode: 'literal',
    scope: ['**/*.ts', '**/*.tsx'],
    allow: [],
    owner: null,
    reason: 'openAiBodyText was deleted; no source or test may reintroduce it.',
    strict: true,
  },
  {
    id: 'stale-cache-plan-on-scope-claim',
    pattern: 'plan lives on the scope',
    mode: 'literal',
    scope: ['**/*.ts', '**/*.tsx'],
    allow: [],
    owner: null,
    reason: 'the cache plan lives in the request scope, not on the Cordis scope.',
    strict: true,
  },
]

export interface LiteralResult {
  readonly problems: string[]
  readonly warnings: string[]
}

/** Glob → anchored regex. `**` spans directories, `*` does not. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const source = escaped
    .replace(/\*\*\//g, '@@GLOBSTAR@@')
    .replace(/\*\*/g, '.*')
    .replace(/\?/g, '[^/]')
    .replace(/\*/g, '[^/]*')
    .replace(/@@GLOBSTAR@@/g, '(?:.*/)?')
  return new RegExp(`^${source}$`)
}

/** Escape a literal so it can be used as a regex source. */
function escapeLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Compile an entry's pattern, or throw with a useful message. */
function patternOf(entry: LiteralEntry): RegExp {
  const source = entry.mode === 'regex' ? entry.pattern : escapeLiteral(entry.pattern)
  try {
    return new RegExp(source, 'g')
  } catch (error) {
    throw new Error(`${entry.id}: bad ${entry.mode ?? 'literal'} pattern: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Validate the manifest and scan the supplied sources. Everything is derived
 * from the arguments so a spec can prove each failure mode.
 */
export function checkLiterals(manifest: LiteralManifest, files: readonly SourceFile[]): LiteralResult {
  const problems: string[] = []
  const warnings: string[] = []
  const paths = new Set(files.map(file => file.path))
  const seen = new Set<string>()

  for (const entry of manifest.entries) {
    if (entry.id === '') problems.push('an entry has no id')
    if (seen.has(entry.id)) problems.push(`${entry.id}: the id is declared more than once`)
    seen.add(entry.id)
    if (entry.pattern === '') problems.push(`${entry.id}: no pattern`)
    if (entry.scope.length === 0) problems.push(`${entry.id}: no scope`)
    if (entry.reason === '') problems.push(`${entry.id}: no reason`)
    if (entry.owner !== null && !entry.allow.includes(entry.owner)) {
      problems.push(`${entry.id}: the owner ${entry.owner} is not in allow`)
    }
    for (const path of entry.allow) {
      if (!paths.has(path)) problems.push(`${entry.id}: allow names a file that does not exist: ${path}`)
    }

    let matcher: RegExp
    try {
      matcher = patternOf(entry)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
      continue
    }

    if (entry.enabled === false) continue
    const scopes = entry.scope.map(globToRegExp)
    for (const file of files) {
      if (!scopes.some(scope => scope.test(file.path))) continue
      if (entry.allow.includes(file.path)) continue
      const hits = stripComments(file.content).match(matcher)
      if (hits === null) continue
      const message = `${file.path}: ${String(hits.length)} × "${entry.pattern}" (${entry.id})`
      if (entry.strict === false) warnings.push(message)
      else problems.push(message)
    }
  }

  return { problems, warnings }
}

/** Repo-relative source paths, excluding build output and vendored trees. */
export function sourceFiles(): SourceFile[] {
  const skip = new Set(['node_modules', 'lib', 'vendor', '.git', 'dist', 'coverage', 'data'])
  const self = new Set(['scripts/verify-source-literals.ts', 'scripts/verify-source-literals.spec.ts'])
  const found: SourceFile[] = []

  function* walk(directory: string): Generator<string> {
    let entries: string[]
    try {
      entries = readdirSync(resolve(root, directory))
    } catch {
      return
    }
    for (const entry of entries) {
      if (skip.has(entry)) continue
      const path = directory === '' ? entry : `${directory}/${entry}`
      if (statSync(resolve(root, path)).isDirectory()) {
        yield* walk(path)
      } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
        yield path
      }
    }
  }

  for (const path of walk('')) {
    if (self.has(path)) continue
    found.push({ path, content: readFileSync(resolve(root, path), 'utf8') })
  }
  return found
}

function main(): void {
  const onDisk = JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8')) as LiteralManifest
  const manifest: LiteralManifest = { entries: [...onDisk.entries, ...FOLDED_ENTRIES] }
  const { problems, warnings } = checkLiterals(manifest, sourceFiles())
  for (const warning of warnings) console.warn(`⚠ ${warning}`)
  if (problems.length > 0) {
    console.error(`✗ a source literal escaped its one home (${String(problems.length)} problems):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
    return
  }
  const active = manifest.entries.filter(entry => entry.enabled !== false).length
  console.log(`✓ ${String(active)} source-literal fingerprints stay inside their allowlists`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
