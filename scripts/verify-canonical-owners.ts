// SPDX-License-Identifier: Apache-2.0
/**
 * The canonical-owner gate.
 *
 * The refactor programme closed ~97 findings that were the same shape: one
 * fact acquired three homes and the homes drifted. The fix was always one
 * owner in the lowest lawful package plus *deliberate* thin adapters (for
 * example the `virtualModelPairs` mirrors pinned by a conformance spec).
 *
 * This gate makes that convention mechanical. A hand-maintained manifest in
 * `config/gates/canonical-owners.json` names the owner of each canonical
 * symbol and every sanctioned adapter with a reason. It fails on a second
 * declaration, a declaration in the wrong file, an importer that is not an
 * allowlisted adapter, or a stale manifest path. The manifest is deliberately
 * data, not derived from Codegraph: the gate must be deterministic in a fresh
 * CI checkout, and "is this adapter legitimate" is a design decision.
 *
 * Kept dependency-free and pure so the gate self-test can feed drifted
 * sources through it. Codegraph is a bootstrap/audit aid, not a runtime input.
 *
 * Usage:
 *   node scripts/verify-canonical-owners.ts
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from './console-source-scan.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const manifestPath = 'config/gates/canonical-owners.json'

/** A source file as a repo-relative path plus its text. */
export interface SourceFile {
  readonly path: string
  readonly content: string
}

export type DeclarationKind = 'function' | 'const' | 'class' | 'type' | 'interface' | 'enum'

/** A sanctioned consumer, with the reason it is allowed to exist. */
export interface Adapter {
  readonly path: string
  readonly reason: string
}

/** One canonical symbol's ownership decision. */
export interface OwnerEntry {
  readonly symbol: string
  readonly owner: string
  readonly declarationKind: DeclarationKind
  readonly adapters: readonly Adapter[]
}

export interface OwnerManifest {
  readonly entries: readonly OwnerEntry[]
}

const KINDS: readonly DeclarationKind[] = ['function', 'const', 'class', 'type', 'interface', 'enum']

function escapeIdentifier(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A declaration statement of the named symbol, never a call or an import. */
export function declarationPattern(kind: DeclarationKind, symbol: string): RegExp {
  const name = escapeIdentifier(symbol)
  const patterns: Record<DeclarationKind, string> = {
    function: `(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*${name}\\b`,
    const: `(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+${name}\\b`,
    class: `(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+${name}\\b`,
    type: `(?:export\\s+)?type\\s+${name}\\b`,
    interface: `(?:export\\s+)?interface\\s+${name}\\b`,
    enum: `(?:export\\s+)?(?:const\\s+)?enum\\s+${name}\\b`,
  }
  return new RegExp(`\\b${patterns[kind]}`)
}

/** Does this file import or re-export the named symbol? */
export function importsSymbol(symbol: string, content: string): boolean {
  const name = new RegExp(`\\b${escapeIdentifier(symbol)}\\b`)
  const statement = /\b(?:import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"][^'"]+['"]/g
  for (const match of stripComments(content).matchAll(statement)) {
    if (match[1] !== undefined && name.test(match[1])) return true
  }
  return false
}

/**
 * Validate the manifest and check ownership over the supplied sources.
 * Every problem names the symbol and the file, so one run reports all drift.
 */
export function checkOwners(manifest: OwnerManifest, files: readonly SourceFile[]): string[] {
  const problems: string[] = []
  const byPath = new Map(files.map(file => [file.path, file]))
  const seen = new Set<string>()

  for (const entry of manifest.entries) {
    const label = entry.symbol === '' ? '(unnamed symbol)' : entry.symbol
    if (entry.symbol === '') problems.push(`${label}: no symbol`)
    if (seen.has(entry.symbol)) problems.push(`${label}: declared more than once`)
    seen.add(entry.symbol)
    if (!KINDS.includes(entry.declarationKind)) {
      problems.push(`${label}: unknown declarationKind ${String(entry.declarationKind)}`)
      continue
    }
    if (!byPath.has(entry.owner)) problems.push(`${label}: owner file does not exist: ${entry.owner}`)

    const adapterPaths = new Set<string>([entry.owner])
    const adapterSeen = new Set<string>()
    for (const adapter of entry.adapters) {
      if (adapterPaths.has(adapter.path)) {
        problems.push(`${label}: duplicate adapter ${adapter.path}`)
        continue
      }
      adapterPaths.add(adapter.path)
      if (adapterSeen.has(adapter.path)) problems.push(`${label}: duplicate adapter ${adapter.path}`)
      adapterSeen.add(adapter.path)
      if (adapter.reason === '') problems.push(`${label}: ${adapter.path} has no reason`)
      if (!byPath.has(adapter.path)) problems.push(`${label}: adapter file does not exist: ${adapter.path}`)
    }

    const declared: string[] = []
    const pattern = declarationPattern(entry.declarationKind, entry.symbol)
    for (const file of files) {
      if (stripComments(file.content).match(pattern) !== null) declared.push(file.path)
    }
    if (declared.length !== 1) {
      problems.push(`${label}: expected exactly one declaration, found ${String(declared.length)} (${declared.join(', ') || 'none'})`)
    } else if (declared[0] !== entry.owner) {
      problems.push(`${label}: declared in ${declared[0]}, owner is ${entry.owner}`)
    }

    for (const file of files) {
      if (!importsSymbol(entry.symbol, file.content)) continue
      if (adapterPaths.has(file.path)) continue
      problems.push(`${label}: ${file.path} imports it but is not the owner or a listed adapter`)
    }
  }

  return problems
}

/** Repo-relative gateway source files, excluding build output and tests. */
export function sourceFiles(): SourceFile[] {
  const skip = new Set(['node_modules', 'lib', 'vendor', '.git', 'dist', 'coverage', 'data', 'tests'])
  const self = new Set(['scripts/verify-canonical-owners.ts', 'scripts/verify-canonical-owners.spec.ts'])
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
      } else if ((entry.endsWith('.ts') || entry.endsWith('.tsx')) && !path.includes('/tests/')) {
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
  const manifest = JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8')) as OwnerManifest
  const problems = checkOwners(manifest, sourceFiles())
  if (problems.length > 0) {
    console.error(`✗ a canonical fact lost its single owner (${String(problems.length)} problems):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`✓ ${String(manifest.entries.length)} canonical symbols have one owner and only listed adapters`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
