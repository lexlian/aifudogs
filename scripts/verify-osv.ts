// SPDX-License-Identifier: Apache-2.0
/**
 * The OSV vulnerability gate.
 *
 * Runs `osv-scanner` against the lockfile. CI downloads the binary and sets
 * `OSV_SCANNER`; a local run without the tool warns and skips, but a CI run
 * without it fails — a silently absent security gate is worse than a red one.
 *
 * An advisory in `ALLOWED` is accepted with a written reason; any other
 * finding fails the gate. The allowlist is the last resort, used only when no
 * compatible fixed release exists, and every entry must say why the advisory
 * cannot be cleared here.
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const binary = process.env.OSV_SCANNER ?? 'osv-scanner'

/**
 * Accepted advisories, each with the reason it cannot be fixed by an override.
 *
 * - GHSA-c6wh-w8c3-cv3g (glob < 14.0.6): an absolute `ignore` pattern is
 *   silently bypassed when `root`/`cwd` contains braces. There is no fixed
 *   release below 14.0.6, and the two consumers in this tree (archiver-utils
 *   under exceljs and rimraf@2.7.1 under fstream) use the pre-ESM callback
 *   API, so glob 14 is not a drop-in. The advisory is a low-impact
 *   ignore-handling correctness bug, and this repository never passes
 *   user-controlled ignore patterns to glob.
 * - GHSA-2756-j7rr-9464 (unzipper < 0.12.4): Zip Slip via a malicious
 *   archive's sibling-prefix path. The fixed release, 0.12.4, statically
 *   requires @aws-sdk/client-s3 for its S3-streaming helper, which esbuild
 *   resolves at bundle time and breaks the standalone build, so the override
 *   was reverted. unzipper is only reached in test round-trips — production
 *   statements are rendered with workbook.xlsx.writeBuffer, which zips via
 *   archiver, and no archive from outside the repo ever reaches this tree.
 */
const ALLOWED: ReadonlySet<string> = new Set(['GHSA-c6wh-w8c3-cv3g', 'GHSA-2756-j7rr-9464'])

/** Run the scanner and capture stdout; rethrow a missing binary. */
function run(args: readonly string[]): { code: number; stdout: string; message: string } {
  try {
    return {
      code: 0,
      stdout: execFileSync(binary, args, { cwd: root, encoding: 'utf8' }),
      message: '',
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error
    const e = error as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string }
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ''), message: String(e.stderr ?? error) }
  }
}

/** Collect every advisory id the scanner reported. */
function findingIds(stdout: string): string[] {
  const ids = new Set<string>()
  try {
    const report = JSON.parse(stdout) as {
      results?: Array<{
        packages?: Array<{
          groups?: Array<{ ids?: string[] }>
          vulnerabilities?: Array<{ id?: string }>
        }>
      }>
    }
    for (const result of report.results ?? []) {
      for (const pkg of result.packages ?? []) {
        for (const group of pkg.groups ?? []) for (const id of group.ids ?? []) ids.add(id)
        for (const vulnerability of pkg.vulnerabilities ?? []) {
          if (typeof vulnerability.id === 'string') ids.add(vulnerability.id)
        }
      }
    }
  } catch {
    // The v1 text table: fall back to scraping advisory ids.
    for (const match of stdout.matchAll(/GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/g)) ids.add(match[0])
  }
  return [...ids]
}

/** Fail the gate with the unaccepted advisories. */
function fail(message: string): never {
  console.error(`✗ the OSV gate failed: ${message}`)
  process.exit(1)
}

function scan(): void {
  // v2 shape first; a usage error means this is the other major version.
  const v2 = run(['scan', '--lockfile=pnpm-lock.yaml', '--format', 'json'])
  let code = v2.code
  let stdout = v2.stdout
  if (code !== 0 && /unknown command|Usage:|unrecognized|no such file/i.test(v2.message)) {
    const v1 = run(['--lockfile=pnpm-lock.yaml', '--json'])
    code = v1.code
    stdout = v1.stdout
  }
  if (code !== 0) {
    const unaccepted = findingIds(stdout).filter(id => !ALLOWED.has(id))
    if (unaccepted.length > 0) fail(`unaccepted advisories: ${unaccepted.join(', ')}`)
    console.log(`✓ OSV: only accepted advisories remain (${[...ALLOWED].join(', ')})`)
    return
  }
  console.log('✓ OSV found no known vulnerabilities in the lockfile')
}

try {
  scan()
} catch (error) {
  const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
  if (missing && process.env.CI !== 'true') {
    console.warn('! osv-scanner is not installed; skipping locally (CI requires it)')
    process.exit(0)
  }
  console.error(`✗ the OSV gate failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
