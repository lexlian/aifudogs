// SPDX-License-Identifier: Apache-2.0
/**
 * The relative test-lane budget gate.
 *
 * The fast lane must finish in ≤ 75 % of the time the SAME scope takes with
 * `--isolate`, measured back-to-back in one job. An absolute 10 s cannot hold
 * on a 4-vCPU CI runner; a ratio can hold anywhere and fails at 100 % if the
 * `unit` project is silently reverted to isolate:true.
 *
 * Correctness is not checked here — `bun run test` is the gate for that. A
 * non-zero suite exit is reported as a warning with its failing files, so a
 * pre-existing red suite does not turn a timing measurement red too.
 *
 * Usage:
 *   node scripts/verify-test-lane-budget.ts
 *   node scripts/verify-test-lane-budget.ts --json
 */

import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const vitest = join(root, 'node_modules/vitest/vitest.mjs')

/** The gate's threshold, kept here so the arithmetic can be unit-tested. */
export const BUDGET_RATIO = 0.75

export interface BudgetVerdict {
  readonly ratio: number
  readonly ok: boolean
  readonly message: string
}

/** Pure timing verdict. */
export function budgetVerdict(fastMs: number, isolatedMs: number, threshold = BUDGET_RATIO): BudgetVerdict {
  const ratio = isolatedMs > 0 ? fastMs / isolatedMs : Number.POSITIVE_INFINITY
  const ok = Number.isFinite(ratio) && ratio <= threshold
  return {
    ratio,
    ok,
    message: ok
      ? `fast lane is ${(ratio * 100).toFixed(1)} % of the isolated run (limit ${(threshold * 100).toFixed(0)} %)`
      : `fast lane is ${(ratio * 100).toFixed(1)} % of the isolated run — over the ${(threshold * 100).toFixed(0)} % limit`,
  }
}

interface Run {
  readonly ms: number
  readonly exitCode: number | null
  readonly failures: string[]
  readonly summary: string
}

/** One Vitest invocation, timed from process start to exit. */
function timedRun(extra: readonly string[]): Run {
  const args = ['run', '--project', 'carriers', '--project', 'unit', '--reporter=dot', ...extra]
  const started = Date.now()
  const result = spawnSync(process.execPath, [vitest, ...args], {
    cwd: root,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  const ms = Date.now() - started
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const failures = [...output.matchAll(/^ FAIL +\S+ /gm)].map(match => match[0].trim().split(' ').slice(1).join(' '))
  const summary = output.split('\n').filter(line => /^( Test Files|  Tests| Duration)/.test(line)).join('\n').trim()
  return { ms, exitCode: result.status, failures: [...new Set(failures)].sort(), summary }
}

function main(argv: readonly string[]): number {
  const json = argv.includes('--json')
  const fast = timedRun([])
  const isolated = timedRun(['--isolate'])
  const verdict = budgetVerdict(fast.ms, isolated.ms)
  const warnings = [
    ...(fast.exitCode === 0 ? [] : [`fast lane exited ${String(fast.exitCode)}: ${fast.failures.join(', ') || 'see output'}`]),
    ...(isolated.exitCode === 0 ? [] : [`isolated run exited ${String(isolated.exitCode)}: ${isolated.failures.join(', ') || 'see output'}`]),
  ]

  if (json) {
    console.log(JSON.stringify({
      ok: verdict.ok,
      ratio: verdict.ratio,
      threshold: BUDGET_RATIO,
      fast: { ms: fast.ms, exitCode: fast.exitCode },
      isolated: { ms: isolated.ms, exitCode: isolated.exitCode },
      warnings,
    }))
  } else {
    console.log(`  fast lane     ${String(fast.ms).padStart(6)} ms  (${String(fast.exitCode)})`)
    if (fast.summary !== '') console.log(fast.summary.split('\n').map(line => `    ${line}`).join('\n'))
    console.log(`  isolated run  ${String(isolated.ms).padStart(6)} ms  (${String(isolated.exitCode)})`)
    if (isolated.summary !== '') console.log(isolated.summary.split('\n').map(line => `    ${line}`).join('\n'))
    for (const warning of warnings) console.warn(`  ! ${warning}`)
    console.log(`  ${verdict.message}`)
    if (!verdict.ok) console.error('✗ test lane budget failed — check that the unit project still sets isolate:false and pool:threads.')
    else console.log('✓ the fast lane meets the relative budget.')
  }
  return verdict.ok ? 0 : 1
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
