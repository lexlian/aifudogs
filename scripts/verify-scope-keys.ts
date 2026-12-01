// SPDX-License-Identifier: Apache-2.0
/**
 * Scope-key source-scan gate.
 *
 * A scope key is a fact with one home: the canonical declaration and its typed
 * accessors live in `plugin/src/facts.ts` (or `plugin/src/scope.ts`). When a
 * producer spells the key as a string literal, a rename in one place silently
 * drops the fact from every consumer that reads the old key — the audit record,
 * the span and the control verdict degrade without a marker (AP8).
 *
 * This gate scans every `packages/**\/*.ts` file (source and tests) for
 * string literals used as the first argument of `setData` / `getData`, and fails
 * when one appears outside an owning module. The owning modules are where the
 * canonical declaration lines live; they are exempt by path. A small, explicit
 * allowlist below names the pre-existing ad-hoc scratch keys that are outside
 * this wave's ownership and have no canonical home yet.
 *
 * Kept dependency-free (Node built-ins only) so it runs with plain
 * `node scripts/verify-scope-keys.ts`.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const gatewayRoot = resolve(root, 'packages')

/** Modules that own canonical scope keys — the declaration lines live here. */
export const OWNING_MODULES: readonly string[] = [
  'packages/plugin/src/facts.ts',
  'packages/plugin/src/scope.ts',
]

/**
 * Explicit, reviewed exceptions, as `${path}\0${key}`.
 *
 * These are ad-hoc scratch keys that predate canonical ownership and live in
 * files this wave does not own. They are not facts any producer/consumer seam
 * depends on; each entry is a debt to give the key a home, not a precedent for
 * new literals.
 */
export const ALLOWLIST: readonly string[] = [
  // Admission's transport scratch data (write-only; no canonical fact).
  'packages/http/src/admission.ts\0clientAddress',
  'packages/http/src/admission.ts\0clientTrusted',
  // A deliberately arbitrary absent key in the scope isolation test.
  'packages/plugin/tests/scope.spec.ts\0secret',
  'packages/plugin/tests/boundary-edges.spec.ts\0absent',
]

/** A scanned file as a repo-relative path plus its text. */
export interface SourceFile {
  readonly path: string
  readonly content: string
}

/** One literal-key `setData` / `getData` call. */
export interface ScopeKeyHit {
  readonly path: string
  readonly line: number
  readonly key: string
}

/** Blank comments without changing any character offset or line ending. */
export function blankComments(source: string): string {
  let out = ''
  let i = 0
  let state: 'code' | 'line' | 'block' | 'string' | 'template' = 'code'
  let quote = ''
  while (i < source.length) {
    const c = source[i]!
    const n = source[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; out += '  '; i += 2; continue }
      if (c === '/' && n === '*') { state = 'block'; out += '  '; i += 2; continue }
      if (c === "'" || c === '"') { state = 'string'; quote = c; out += c; i++; continue }
      if (c === '`') { state = 'template'; out += c; i++; continue }
      out += c; i++; continue
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += '\n' } else out += ' '
      i++; continue
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; out += '  '; i += 2; continue }
      out += c === '\n' ? '\n' : ' '
      i++; continue
    }
    if (state === 'string' || state === 'template') {
      out += c
      if (c === '\\') { out += n ?? ''; i += 2; continue }
      if (c === quote) state = 'code'
      i++; continue
    }
  }
  return out
}

/** Every `setData`/`getData` call whose first argument is a string literal. */
const CALL = /\b(?:setData|getData)\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g

/** Scan one file, preserving source line numbers. */
export function hitsOf(file: SourceFile): ScopeKeyHit[] {
  const source = blankComments(file.content)
  const hits: ScopeKeyHit[] = []
  for (const match of source.matchAll(CALL)) {
    const index = match.index ?? 0
    let line = 1
    for (let i = 0; i < index; i++) if (source[i] === '\n') line++
    hits.push({ path: file.path, line, key: match[2] ?? '' })
  }
  return hits
}

/** Repo-relative `.ts` paths under `packages`, excluding build output. */
export function sourceFiles(): SourceFile[] {
  const skip = new Set(['node_modules', 'lib', 'dist', 'coverage', 'data', '.git'])
  const found: SourceFile[] = []
  function* walk(directory: string): Generator<string> {
    let entries: string[]
    try {
      entries = readdirSync(resolve(gatewayRoot, directory))
    } catch {
      return
    }
    for (const entry of entries) {
      if (skip.has(entry)) continue
      const path = directory === '' ? entry : `${directory}/${entry}`
      if (statSync(resolve(gatewayRoot, path)).isDirectory()) {
        yield* walk(path)
      } else if (entry.endsWith('.ts')) {
        found.push(path)
      }
    }
  }
  void [...walk('')] // drain the generator: files are collected into `found`
  return found.sort().map(path => ({
    path: `packages/${path}`,
    content: readFileSync(resolve(gatewayRoot, path), 'utf8'),
  }))
}

/** Literal-key calls that are neither in an owning module nor allowlisted. */
export function violations(hits: readonly ScopeKeyHit[]): ScopeKeyHit[] {
  const owners = new Set(OWNING_MODULES)
  const allowed = new Set(ALLOWLIST)
  return hits.filter(hit => !owners.has(hit.path) && !allowed.has(`${hit.path}\0${hit.key}`))
}

function main(): void {
  const files = sourceFiles()
  const hits = files.flatMap(hitsOf)
  const bad = violations(hits)
  if (bad.length > 0) {
    console.error(`✗ scope keys escaped their one home (${String(bad.length)}):`)
    for (const hit of bad) console.error(`  ${hit.path}:${String(hit.line)}  setData/getData('${hit.key}', …)`)
    process.exitCode = 1
    return
  }
  console.log(`✓ scope keys: ${String(files.length)} files scanned, ${String(hits.length)} literal-key calls, all in owning modules or allowlist`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
