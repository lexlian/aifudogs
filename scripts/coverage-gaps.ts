// SPDX-License-Identifier: Apache-2.0
/**
 * What to test next, from the report the suite already wrote.
 *
 * The coverage policy sets the target (90% lines / 85% branches)
 * and `verify-coverage` decides whether it is met. Neither says *where* the
 * missing lines are, which is the only question a person or an agent asks
 * next. This prints that, per package, ordered by how much is missing.
 *
 * It is a report, not a gate: it always exits 0 and changes nothing.
 *
 *   node scripts/coverage-gaps.ts                      # every package below target
 *   node scripts/coverage-gaps.ts --package budget
 *   node scripts/coverage-gaps.ts --package budget --files 5
 *   node scripts/coverage-gaps.ts --json
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  byPackage,
  fileKey,
  parseLcov,
  parseSummary,
  percent,
  type FileCoverage,
} from './lib/coverage.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The target the strategy sets. */
const TARGET_LINES = 90
const TARGET_BRANCHES = 85

/** The arguments this report understands. */
interface Options {
  package?: string
  files: number
  json: boolean
}

/** Parse `--flag value` and `--flag` pairs. */
function options(argv: readonly string[]): Options {
  const parsed: Options = { files: 8, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') parsed.json = true
    else if (argument === '--package') {
      parsed.package = argv[index + 1]
      if (parsed.package === undefined) throw new Error('--package needs a name')
      index += 1
    } else if (argument === '--files') {
      const value = Number(argv[index + 1])
      if (!Number.isFinite(value) || value < 1) throw new Error('--files needs a positive number')
      parsed.files = value
      index += 1
    } else throw new Error(`unknown argument "${String(argument)}"`)
  }
  return parsed
}

/**
 * Compress a set of line numbers into ranges: `[3,4,5,9]` → `3-5, 9`. A long
 * list is what makes a gap report unreadable, and the ranges are what a test
 * writer acts on.
 */
export function ranges(lines: readonly number[]): string {
  const sorted = [...new Set(lines)].sort((left, right) => left - right)
  const parts: string[] = []
  let start: number | undefined
  let previous: number | undefined
  for (const line of sorted) {
    if (start === undefined) {
      start = line
      previous = line
      continue
    }
    if (previous !== undefined && line === previous + 1) {
      previous = line
      continue
    }
    parts.push(start === previous ? `${start}` : `${start}-${previous}`)
    start = line
    previous = line
  }
  if (start !== undefined) parts.push(start === previous ? `${start}` : `${start}-${previous}`)
  return parts.join(', ')
}

/** The covered/total pair for one file, from the summary row. */
function deficit(file: FileCoverage): { lines: number; branches: number } {
  return {
    lines: Math.max(0, file.lines.total - file.lines.covered),
    branches: Math.max(0, file.branches.total - file.branches.covered),
  }
}

/** The command. */
function main(argv: readonly string[]): number {
  const opts = options(argv)
  const summaryPath = join(root, 'coverage/coverage-summary.json')
  const lcovPath = join(root, 'coverage/lcov.info')
  if (!existsSync(summaryPath) || !existsSync(lcovPath)) {
    console.error('✗ no report: run `pnpm run coverage` first.')
    return 1
  }

  const summary = parseSummary(readFileSync(summaryPath, 'utf8'))
  const lcov = parseLcov(readFileSync(lcovPath, 'utf8'))
  const packages = byPackage(summary.files)
    .filter(entry => opts.package === undefined || entry.package === opts.package)
    .filter(entry => opts.package !== undefined || percent(entry.lines) < TARGET_LINES || percent(entry.branches) < TARGET_BRANCHES)

  if (packages.length === 0) {
    console.log(opts.package === undefined ? '✓ every package meets the target.' : `✓ ${opts.package} meets the target.`)
    return 0
  }

  const report = packages.map((entry) => {
    const files = entry.files
      .map((file) => {
        const record = lcov.get(fileKey(file.file))
        const uncovered = [...(record?.lines.entries() ?? [])]
          .filter(([, hits]) => hits === 0)
          .map(([line]) => line)
        const openBranches = [...(record?.branches.entries() ?? [])]
          .filter(([, bucket]) => bucket.covered < bucket.total)
          .map(([line]) => line)
        return {
          file: fileKey(file.file),
          lines: percent(file.lines),
          branches: percent(file.branches),
          uncoveredLines: uncovered,
          branchLines: openBranches,
          missingLines: deficit(file).lines,
          missingBranches: deficit(file).branches,
        }
      })
      .sort((left, right) => right.missingLines + right.missingBranches - (left.missingLines + left.missingBranches))
      .slice(0, opts.files)
    return {
      package: entry.package,
      lines: percent(entry.lines),
      branches: percent(entry.branches),
      needLines: Math.max(0, Math.ceil((TARGET_LINES / 100) * entry.lines.total) - entry.lines.covered),
      needBranches: Math.max(0, Math.ceil((TARGET_BRANCHES / 100) * entry.branches.total) - entry.branches.covered),
      files,
    }
  })

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
    return 0
  }

  for (const entry of report) {
    console.log(`\n## ${entry.package}  lines ${entry.lines}% (+${entry.needLines} to 90)  branches ${entry.branches}% (+${entry.needBranches} to 85)`)
    for (const file of entry.files) {
      const short = file.file.replace(`packages/${entry.package}/src/`, '')
      console.log(`  ${short}  ${file.lines}% lines / ${file.branches}% branches`)
      if (file.uncoveredLines.length > 0) console.log(`    uncovered lines: ${ranges(file.uncoveredLines)}`)
      if (file.branchLines.length > 0) console.log(`    partial branches: ${ranges(file.branchLines)}`)
    }
  }
  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
