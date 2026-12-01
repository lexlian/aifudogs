// SPDX-License-Identifier: Apache-2.0
/**
 * The requirement/risk coverage gate.
 *
 * `tests/manifest.tsv` is the register of test obligations. The gate checks
 * it in both directions:
 *  1. every row names a live test — the test file exists on disk and the named
 *     test appears in it (a deferred row may be an honest stub);
 *  2. every prerequisite flag (`AIFUDOGS_L7_E2E=1`, `REDIS_URL`, …) is set by
 *     the CI job the row names, and every named job exists in a workflow;
 *     a flag-requiring row with `ci_job = none` must be deferred or recorded
 *     as local-only in the register named by `AIFUDOGS_TEST_ENVIRONMENTS`.
 *
 * Usage:
 *   node scripts/verify-test-manifest.ts         # gate the register
 *   node scripts/verify-test-manifest.ts --json
 *   node scripts/verify-test-manifest.ts --break # prove the gate can fail
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkManifest, parseManifest, type ManifestFailure } from './lib/testman.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** Extract `job name → set of env flags` from a workflow file. */
function workflowJobs(text: string): Map<string, Set<string>> {
  const jobs = new Map<string, Set<string>>()
  const lines = text.split('\n')
  const jobsIndex = lines.findIndex(line => line.trimEnd() === 'jobs:')
  if (jobsIndex < 0) return jobs
  let current: string | undefined
  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '' || line === undefined) continue
    if (!line.startsWith(' ')) break // left the `jobs:` block
    const job = line.match(/^ {2}([\w-]+):\s*$/)
    if (job !== null) {
      current = job[1]
      if (!jobs.has(current)) jobs.set(current, new Set())
      continue
    }
    if (current !== undefined) {
      for (const match of line.matchAll(/([A-Z][A-Z0-9_]+)=/g)) jobs.get(current)!.add(match[1])
      for (const match of line.matchAll(/^ +([A-Z][A-Z0-9_]+):/g)) jobs.get(current)!.add(match[1])
    }
  }
  return jobs
}

/** Read every workflow into one job→flags map. */
function allWorkflowJobs(): Map<string, Set<string>> {
  const workflows = new Map<string, Set<string>>()
  const dir = join(root, '.github/workflows')
  if (!existsSync(dir)) return workflows
  for (const name of readdirSync(dir).filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))) {
    for (const [job, flags] of workflowJobs(readFileSync(join(dir, name), 'utf8'))) {
      workflows.set(job, new Set([...(workflows.get(job) ?? []), ...flags]))
    }
  }
  return workflows
}

/** Read every first-party source the manifest can name. */
function testFiles(): Map<string, string> {
  const files = new Map<string, string>()
  const manifest = parseManifest(readFileSync(join(root, 'tests/manifest.tsv'), 'utf8'))
  for (const row of manifest.rows) {
    if (row.testFile === '' || row.testFile === '—') continue
    const path = join(root, row.testFile)
    if (existsSync(path)) files.set(row.testFile, readFileSync(path, 'utf8'))
  }
  return files
}

/** The gate. */
function main(argv: readonly string[]): number {
  const json = argv.includes('--json')
  const proveBreak = argv.includes('--break')

  const manifestPath = join(root, 'tests/manifest.tsv')
  // The register ships in the repository; an operator can point the gate at
  // another one when the deployment layout differs.
  const environmentsPath =
    process.env.AIFUDOGS_TEST_ENVIRONMENTS ?? join(root, 'config/gates/local-only-suites.md')
  if (!existsSync(manifestPath)) {
    console.error(`✗ no register at ${manifestPath}`)
    return 1
  }

  const parsed = parseManifest(readFileSync(manifestPath, 'utf8'))
  const workflows = allWorkflowJobs()
  const environments = existsSync(environmentsPath) ? readFileSync(environmentsPath, 'utf8') : ''
  const checked = checkManifest(parsed.rows, testFiles(), workflows, environments)
  const all: ManifestFailure[] = [...parsed.failures, ...checked.failures]

  if (json) {
    console.log(JSON.stringify({
      ok: all.length === 0,
      break: proveBreak,
      summary: checked.summary,
      failures: all,
    }))
  } else {
    const { summary } = checked
    console.log(
      `  ${summary.rows} obligations (${summary.live} live, ${summary.deferred} deferred), ` +
      `${workflows.size} CI job(s) seen`,
    )
    for (const failure of all) console.error(`  ✗ ${failure.scope}: ${failure.message}`)
    if (all.length > 0) {
      console.error('✗ test manifest failed — every obligation must be live or honestly deferred, and its prerequisites satisfiable by the named CI job.')
    } else {
      console.log('✓ every manifest obligation is live (or honestly deferred) and its prerequisites are set by the named CI job.')
    }
  }

  if (all.length > 0) return 1
  if (proveBreak) {
    console.error('✗ --break proof: no manifest violation found; run without --break to confirm the register is clean.')
    return 1
  }
  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
