// SPDX-License-Identifier: Apache-2.0
/**
 * The coverage ratchet.
 *
 * Reads the `json-summary` the suite just wrote and compares it with the
 * committed floors in `config/gates/coverage-thresholds.json`. The floors are a ratchet:
 * `--update` may raise them to what was measured, and only `--force` may lower
 * one — an explicit, reviewable act rather than a silent edit in the same
 * commit that dropped the coverage.
 *
 * The gate also proves its own denominator: every first-party source file is
 * expected in the report, so a package that quietly falls out of
 * `coverage.include` is a failure rather than a smaller number nobody notices.
 *
 * Usage:
 *   node scripts/verify-coverage.ts                     # gate (CI)
 *   node scripts/verify-coverage.ts --update            # raise the ratchet
 *   node scripts/verify-coverage.ts --update --force    # accept a drop (reviewed)
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  byPackage,
  checkThresholds,
  fileKey,
  isMeasured,
  parseSummary,
  percent,
  raise,
  type Thresholds,
} from './lib/coverage.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The arguments this gate understands. */
interface Options {
  summary: string
  thresholds: string
  update: boolean
  force: boolean
  json: boolean
}

/** Parse `--flag value` and `--flag` pairs. */
function options(argv: readonly string[]): Options {
  const parsed: Options = {
    summary: join(root, 'coverage/coverage-summary.json'),
    thresholds: join(root, 'config/gates/coverage-thresholds.json'),
    update: false,
    force: false,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--update') parsed.update = true
    else if (argument === '--force') parsed.force = true
    else if (argument === '--json') parsed.json = true
    else if (argument === '--summary') parsed.summary = requireValue(argv, index, '--summary')
    else if (argument === '--thresholds') parsed.thresholds = requireValue(argv, index, '--thresholds')
    else throw new Error(`unknown argument "${String(argument)}"`)
    if (argument === '--summary' || argument === '--thresholds') index += 1
  }
  return parsed
}

/** The value after a flag. */
function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined) throw new Error(`${flag} needs a path`)
  return value
}

/**
 * Every first-party source file the coverage include should measure. The
 * directory walk is deliberately independent of the report: the point is to
 * catch a file the report does not mention.
 */
function sourceFiles(): string[] {
  const measured: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const full = join(directory, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.endsWith('.ts')) continue
      const relative = full.slice(root.length + 1)
      if (isMeasured(relative)) measured.push(relative)
    }
  }
  const packages = join(root, 'packages')
  for (const name of readdirSync(packages).sort()) {
    const src = join(packages, name, 'src')
    if (existsSync(src)) walk(src)
  }
  return measured
}

/** Print a failure in the shape the other `verify:*` gates use. */
function printFailure(scope: string, metric: string, floor: number, measured: number): void {
  console.error(`  ${scope} ${metric}: ${measured}% < ${floor}%`)
}

/** The command. */
function main(argv: readonly string[]): number {
  const opts = options(argv)

  if (!existsSync(opts.summary)) {
    console.error(`✗ no coverage report at ${opts.summary}`)
    console.error('  run `pnpm run coverage` first (it is the same suite, with instrumentation).')
    return 1
  }
  const summary = parseSummary(readFileSync(opts.summary, 'utf8'))
  const packages = byPackage(summary.files)

  if (opts.update) {
    const current = existsSync(opts.thresholds)
      ? (JSON.parse(readFileSync(opts.thresholds, 'utf8')) as Thresholds)
      : { packages: {}, perFile: {}, diff: { changed: {}, added: {} } }
    const { next, changes } = raise(current, packages, { force: opts.force })
    writeFileSync(opts.thresholds, `${JSON.stringify(next, null, 2)}\n`)
    if (changes.length === 0) console.log('✓ the ratchet already matches the measurement')
    else {
      console.log(`✓ raised the ratchet (${changes.length} value${changes.length === 1 ? '' : 's'}):`)
      for (const change of changes) console.log(`  ${change}`)
    }
    return 0
  }

  if (!existsSync(opts.thresholds)) {
    console.error(`✗ no thresholds file at ${opts.thresholds}`)
    console.error('  run `node scripts/verify-coverage.ts --update` once to commit a baseline.')
    return 1
  }
  const thresholds = JSON.parse(readFileSync(opts.thresholds, 'utf8')) as Thresholds
  const { failures, unlisted, unlistedFiles } = checkThresholds(packages, thresholds)

  // The denominator check: a source file with no report entry is unmeasured,
  // whether or not its package is otherwise green.
  const reported = new Set(summary.files.map(file => fileKey(file.file)))
  const missing = sourceFiles().filter(file => !reported.has(file))

  if (failures.length === 0 && unlisted.length === 0 && unlistedFiles.length === 0 && missing.length === 0) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, packages: packages.length, files: summary.files.length, total: summary.total }))
    } else {
      console.log(
        `✓ the coverage ratchet holds: ${packages.length} packages, ${summary.files.length} files, ` +
        `${percent(summary.total.lines)}% lines, ${percent(summary.total.branches)}% branches.`,
      )
    }
    return 0
  }

  console.error('✗ the coverage ratchet failed:')
  for (const failure of failures) printFailure(failure.scope, failure.metric, failure.floor, failure.measured)
  for (const name of unlisted) console.error(`  ${name}: measured but has no floor — add it with --update`)
  for (const file of unlistedFiles) console.error(`  ${file}: measured but has no per-file floor — add it with --update`)
  for (const file of missing) console.error(`  ${file}: not in the report — the coverage include is not measuring it`)
  console.error('  a floor may only rise (--update); lowering one needs --update --force and a reason in review.')
  return 1
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
