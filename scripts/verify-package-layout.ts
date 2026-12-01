// SPDX-License-Identifier: Apache-2.0
/**
 * The workspace layout gate.
 *
 * The packages live directly under `packages/<name>/`, one directory per
 * package; there is no intermediate group directory. A group directory is
 * harmless at runtime — pnpm and TypeScript both follow package names — but it
 * silently removes the moved packages from every gate that walks
 * `packages/*`, which is why the layout is asserted rather than assumed.
 *
 * Three claims:
 *
 * 1. No tracked text file names the retired group path (the needle is built
 *    from parts so this file does not match itself).
 * 2. `pnpm-workspace.yaml` declares `packages/*`.
 * 3. Every package directory (a child of `packages/` with a `package.json`)
 *    has a `README.md`, because `verify-docs.ts` only proves the README it
 *    finds.
 *
 * Dependency-free and read-only apart from the optional `--root` used by the
 * drift spec to feed a synthetic tree.
 *
 * Usage:
 *   node scripts/verify-package-layout.ts [--root <dir>]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(import.meta.url), '../..')

/** The retired group segment, joined so a grep for this literal does not match. */
export const RETIRED_GROUP = ['packages', 'gateway'].join('/')

/** Directories a fallback walk never descends into. */
const SKIP_DIRECTORIES = new Set([
  '.git',
  '.supercov',
  'coverage',
  'data',
  'dist',
  'lib',
  'node_modules',
])

/** Files over this size are build output, not a path surface. */
const MAX_BYTES = 2 * 1024 * 1024

/** The workspace manifest. */
export const WORKSPACE_MANIFEST = 'pnpm-workspace.yaml'

/** The glob that owns package discovery. */
export const WORKSPACE_GLOB = 'packages/*'

/** Resolve the root from an optional `--root` argument. */
export function rootOf(argv: readonly string[]): string {
  const index = argv.indexOf('--root')
  if (index === -1) return repoRoot
  const value = argv[index + 1]
  if (value === undefined) throw new Error('--root needs a directory')
  return resolve(value)
}

/** Repo-relative paths of the tracked files, or a walk when git is absent. */
function listFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' })
    return out.split('\0').filter(Boolean)
  } catch {
    const found: string[] = []
    const walk = (relative: string): void => {
      for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const child = relative === '' ? entry.name : `${relative}/${entry.name}`
        if (entry.isDirectory()) {
          if (!SKIP_DIRECTORIES.has(entry.name)) walk(child)
        } else {
          found.push(child)
        }
      }
    }
    walk('')
    return found
  }
}

/** Read a text file, or `undefined` when it is missing, huge, or binary. */
function readText(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_BYTES) return undefined
    const buffer = readFileSync(path)
    if (buffer.subarray(0, 8192).includes(0)) return undefined
    return buffer.toString('utf8')
  } catch {
    return undefined
  }
}

/** Every file that names the retired group path, as `file:line` sites. */
export function retiredPathSites(root: string): string[] {
  const sites: string[] = []
  const needle = RETIRED_GROUP
  for (const relative of listFiles(root)) {
    if (relative.includes(needle)) {
      sites.push(`${relative}: path`)
      continue
    }
    const text = readText(join(root, relative))
    if (text === undefined || !text.includes(needle)) continue
    for (const [index, line] of text.split('\n').entries()) {
      if (line.includes(needle)) sites.push(`${relative}:${index + 1}`)
    }
  }
  return sites
}

/** Package directories that sit directly under `packages/`. */
export function packageDirectories(root: string): string[] {
  const base = join(root, 'packages')
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name))
    .filter((entry) => existsSync(join(base, entry.name, 'package.json')))
    .map((entry) => entry.name)
    .sort()
}

/** Everything wrong with the layout, as human-readable problems. */
export function layoutProblems(root: string): string[] {
  const problems: string[] = []

  for (const site of retiredPathSites(root)) {
    problems.push(`${site}: names the retired group path \`${RETIRED_GROUP}\``)
  }

  const workspace = readText(join(root, WORKSPACE_MANIFEST))
  if (workspace === undefined) {
    problems.push(`${WORKSPACE_MANIFEST}: missing — package discovery has no owner`)
  } else if (!workspace.split('\n').some((line) => line.trim() === `- ${WORKSPACE_GLOB}`)) {
    problems.push(`${WORKSPACE_MANIFEST}: must declare \`- ${WORKSPACE_GLOB}\``)
  }

  for (const name of packageDirectories(root)) {
    if (!existsSync(join(root, 'packages', name, 'README.md'))) {
      problems.push(`packages/${name}: missing README.md`)
    }
  }

  return problems
}

/** Run the gate. */
function main(argv: readonly string[]): number {
  const root = rootOf(argv)
  const problems = layoutProblems(root)
  if (problems.length === 0) {
    console.log(
      `✓ every package sits directly under ${WORKSPACE_GLOB} (${String(packageDirectories(root).length)} packages, no retired group path).`,
    )
    return 0
  }
  console.error('✗ package layout gate failed:')
  for (const problem of problems) console.error(`  ${problem}`)
  return 1
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
