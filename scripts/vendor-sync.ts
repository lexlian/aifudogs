// SPDX-License-Identifier: Apache-2.0
/**
 * The guided vendored-tree sync.
 *
 * `vendor/` is a copy, not a fork to edit casually. This command compares a
 * vendored package with an upstream source directory, lists every changed
 * file, and separates the files the patch log claims from the files it does
 * not. A patch-log file needs an explicit disposition; an undeclared change
 * is a divergence that must not be copied silently.
 *
 * The default is a dry run. `--apply` copies the upstream files, then requires
 * `rescope:vendor` and `verify:vendor` before it reports success.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** One file difference. */
export type ChangeKind = 'added' | 'removed' | 'changed'

/** One difference between the vendored tree and its source. */
export interface FileChange {
  /** The path relative to the package root. */
  readonly path: string
  /** What changed. */
  readonly kind: ChangeKind
  /** Whether the patch log names this file. */
  readonly patched: boolean
  /** Whether the rescope codemod owns this file (name/paths, not semantics). */
  readonly rescopeManaged: boolean
}

/** Files the rescope codemod rewrites by design. */
const RESCOPE_MANAGED = /^(?:package\.json|tsconfig\.json|README\.md)$/

/** Normalize the harness scope so a pure rescope rename compares equal. */
function rescopeEquivalent(left: string, right: string): boolean {
  const normalize = (text: string): string => text.replace(/@deepseek-ai\//g, '@aifudogs/')
  return normalize(readFileSync(left, 'utf8')) === normalize(readFileSync(right, 'utf8'))
}

/** Hash a file's bytes. */
function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Every file under a directory, relative and sorted. */
export function filesOf(directory: string): string[] {
  const files: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      if (entry === 'node_modules' || entry === 'lib' || entry === 'dist' || entry.endsWith('.tsbuildinfo')) continue
      const full = join(current, entry)
      if (statSync(full).isDirectory()) walk(full)
      else files.push(relative(directory, full))
    }
  }
  walk(directory)
  return files
}

/**
 * Diff a vendored package against its source.
 * @param current - the vendored directory.
 * @param incoming - the upstream source directory.
 * @param patchLog - the `vendor/README.md` text.
 * @param vendorDirectory - the vendored directory name (for the patch log).
 * @returns the changes.
 */
export function diffTrees(current: string, incoming: string, patchLog: string, vendorDirectory: string): FileChange[] {
  const currentFiles = new Set(filesOf(current))
  const incomingFiles = new Set(filesOf(incoming))
  const patched = new Set<string>()
  const prefixes = [`vendor/${vendorDirectory}/`, `${vendorDirectory}/`]
  for (const match of patchLog.matchAll(/^\- \*\*[A-Z]\d+\s*·\s*`([^`]+)`\*\*/gm)) {
    const file = match[1]!
    const prefix = prefixes.find(candidate => file.startsWith(candidate))
    if (prefix !== undefined) patched.add(file.slice(prefix.length))
  }
  const changes: FileChange[] = []
  for (const file of incomingFiles) {
    const entry = { path: file, patched: patched.has(file), rescopeManaged: RESCOPE_MANAGED.test(file) }
    if (!currentFiles.has(file)) {
      changes.push({ ...entry, kind: 'added' })
    } else if (hash(join(current, file)) !== hash(join(incoming, file))) {
      const rescopeOnly = !entry.rescopeManaged && !entry.patched && rescopeEquivalent(join(current, file), join(incoming, file))
      changes.push({ ...entry, kind: 'changed', rescopeManaged: entry.rescopeManaged || rescopeOnly })
    }
  }
  for (const file of currentFiles) {
    if (!incomingFiles.has(file)) {
      changes.push({ path: file, kind: 'removed', patched: patched.has(file), rescopeManaged: RESCOPE_MANAGED.test(file) })
    }
  }
  return changes.sort((left, right) => left.path.localeCompare(right.path))
}

/** Render the review report. */
export function renderSyncReport(vendorDirectory: string, changes: readonly FileChange[]): string {
  if (changes.length === 0) return `vendor/${vendorDirectory}: already in sync`
  const lines = [`vendor/${vendorDirectory}: ${changes.length} file(s) differ`]
  for (const change of changes) {
    const label = change.patched ? '  [patch-log]' : change.rescopeManaged ? '  [rescope]' : '  [UNDECLARED]'
    lines.push(`  ${change.kind.padEnd(8)} ${change.path}${label}`)
  }
  const undeclared = changes.filter(change => !change.patched && !change.rescopeManaged)
  if (undeclared.length > 0) {
    lines.push('', `${undeclared.length} change(s) have no patch-log entry; add one before --apply.`)
  }
  return lines.join('\n')
}

/** Parse `--name value`. */
function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

/** The CLI. */
function main(argv: readonly string[]): void {
  const vendorDirectory = option(argv, '--package')
  const source = option(argv, '--from')
  if (vendorDirectory === undefined || source === undefined) {
    console.error('usage: vendor-sync --package <vendor-dir> --from <upstream-source-dir> [--apply]')
    process.exit(2)
  }
  const current = join(root, 'vendor', vendorDirectory)
  if (!existsSync(join(current, 'package.json'))) {
    console.error(`vendor/${vendorDirectory} does not exist`)
    process.exit(1)
  }
  if (!existsSync(join(source, 'package.json'))) {
    console.error(`${source} is not a package directory`)
    process.exit(1)
  }
  const patchLog = readFileSync(join(root, 'vendor/README.md'), 'utf8')
  const changes = diffTrees(current, source, patchLog, vendorDirectory)
  console.log(renderSyncReport(vendorDirectory, changes))
  if (!argv.includes('--apply')) {
    console.log('\ndry run — pass --apply to copy, then rescope and verify')
    return
  }
  const undeclared = changes.filter(change => !change.patched && !change.rescopeManaged)
  if (undeclared.length > 0) {
    console.error('refusing to apply: add the undeclared changes to the patch log first')
    process.exit(1)
  }
  cpSync(source, current, { recursive: true })
  execFileSync('node', ['scripts/rescope-vendor.ts', '--apply'], { cwd: root, stdio: 'inherit' })
  execFileSync('node', ['scripts/verify-vendor-manifest.ts'], { cwd: root, stdio: 'inherit' })
  console.log(`vendor/${vendorDirectory}: synced and verified`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2))
}
