// SPDX-License-Identifier: Apache-2.0
/**
 * The diff-coverage gate.
 *
 * A global percentage hides the debt a change adds: a 47k-line repo stays at
 * "83%" while a new 200-line adapter ships untested. This gate asks the
 * question about the patch instead — of the lines this change *adds*, how many
 * did the suite execute?
 *
 * The unit is the added line, not the file. Gating the whole file would make a
 * one-line fix to a legacy module fail for coverage that existed before the
 * PR, which trains people to route around the gate. The floors are the
 * strategy's: 90% of changed lines, 85% of their branch outcomes, and 80% for
 * a file the change creates.
 *
 * Usage:
 *   node scripts/verify-coverage-diff.ts                 # against origin/main
 *   node scripts/verify-coverage-diff.ts --base origin/main
 *   node scripts/verify-coverage-diff.ts --json
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkDiff,
  diffCoverage,
  isMeasured,
  parseDiff,
  parseLcov,
  percent,
  type Thresholds,
} from './lib/coverage.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The arguments this gate understands. */
interface Options {
  base?: string
  lcov: string
  thresholds: string
  json: boolean
}

/** Parse `--flag value` and `--flag` pairs. */
function options(argv: readonly string[]): Options {
  const parsed: Options = {
    lcov: join(root, 'coverage/lcov.info'),
    thresholds: join(root, 'config/gates/coverage-thresholds.json'),
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') parsed.json = true
    else if (argument === '--base') {
      parsed.base = requireValue(argv, index, '--base')
      index += 1
    } else if (argument === '--lcov') {
      parsed.lcov = requireValue(argv, index, '--lcov')
      index += 1
    } else if (argument === '--thresholds') {
      parsed.thresholds = requireValue(argv, index, '--thresholds')
      index += 1
    } else throw new Error(`unknown argument "${String(argument)}"`)
  }
  return parsed
}

/** The value after a flag. */
function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined) throw new Error(`${flag} needs a value`)
  return value
}

/** Run git and return stdout, or `undefined` when the ref is unusable. */
function git(args: readonly string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return undefined
  }
}

/**
 * The ref to diff against. CI names it in `GITHUB_BASE_REF`; locally the merge
 * base with `main` is the honest answer. A missing ref is an error, not an
 * empty diff — a gate that passes because it could not look is worse than one
 * that fails loudly (AP8).
 */
function resolveBase(requested: string | undefined): string {
  if (requested !== undefined) {
    if (git(['rev-parse', '--verify', '--quiet', requested]) === undefined) {
      throw new Error(`base ref "${requested}" does not exist in this checkout (fetch it, or pass --base)`)
    }
    return requested
  }
  if (process.env.GITHUB_BASE_REF !== undefined && process.env.GITHUB_BASE_REF !== '') {
    return `origin/${process.env.GITHUB_BASE_REF}`
  }
  for (const candidate of ['origin/main', 'main']) {
    if (git(['rev-parse', '--verify', '--quiet', candidate]) !== undefined) return candidate
  }
  throw new Error('no base ref: pass --base <ref> (the branches this checkout has are not main)')
}

/** The command. */
function main(argv: readonly string[]): number {
  const opts = options(argv)

  if (!existsSync(opts.lcov)) {
    console.error(`✗ no lcov report at ${opts.lcov}`)
    console.error('  run `pnpm run coverage` first (it is the same suite, with instrumentation).')
    return 1
  }
  if (!existsSync(opts.thresholds)) {
    console.error(`✗ no thresholds file at ${opts.thresholds}`)
    return 1
  }

  const thresholds = JSON.parse(readFileSync(opts.thresholds, 'utf8')) as Thresholds
  const base = resolveBase(opts.base)
  const diff = git(['diff', '--unified=0', '--no-color', base, '--', 'packages']) ?? ''
  const changed = parseDiff(diff).filter(file => isMeasured(file.file))

  if (changed.length === 0) {
    console.log(`✓ diff coverage: no first-party source lines added against ${base} — nothing to gate.`)
    return 0
  }

  const results = diffCoverage(changed, parseLcov(readFileSync(opts.lcov, 'utf8')))
  const { failures } = checkDiff(results, thresholds.diff)
  const failing = new Set(failures.map(failure => failure.scope))

  if (opts.json) {
    console.log(JSON.stringify({
      ok: failures.length === 0,
      base,
      files: results.map(result => ({
        file: result.file,
        created: result.created,
        lines: { ...result.lines, pct: percent(result.lines) },
        branches: { ...result.branches, pct: percent(result.branches) },
        unmeasuredLines: result.unmeasured,
      })),
      failures,
    }))
    return failures.length === 0 ? 0 : 1
  }

  for (const result of results) {
    const branch = result.branches.total === 0 ? '—' : `${percent(result.branches)}%`
    const unmeasured = result.unmeasured.length === 0 ? '' : ` (${result.unmeasured.length} line(s) not in the report)`
    console.log(
      `  ${failing.has(result.file) ? '✗' : '✓'} ${result.file} ${result.lines.covered}/${result.lines.total} lines, ` +
      `${branch} branches${unmeasured}${result.created ? ' [new]' : ''}`,
    )
  }

  if (failures.length > 0) {
    console.error(`✗ diff coverage failed against ${base}:`)
    for (const failure of failures) {
      const what = failure.metric === 'branches' ? 'branch' : 'line'
      console.error(`  ${failure.scope} ${what} coverage ${failure.measured}% < ${failure.floor}%`)
    }
    console.error('  add a test for the added lines, or lower the floor in config/gates/coverage-thresholds.json (reviewed).')
    return 1
  }

  console.log(`✓ diff coverage holds against ${base}: every changed file meets its floor.`)
  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
