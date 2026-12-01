// SPDX-License-Identifier: Apache-2.0
/**
 * The skip-accounting gate.
 *
 * Every `it.skip`, `describe.skip`, `it.skipIf(...)` and `describe.skipIf(...)`
 * in a test file must be registered in `tests/quarantine.tsv` with owner,
 * reason and expiry. Environment-gated skips (Redis, nginx, a browser, a live
 * model) and capability skips are permanent (`expiry = never`); a quarantine
 * is a failing or flaky test parked for at most 14 days. An unregistered,
 * stale, misclassified or expired entry fails the gate — a skip that no one
 * accounts for is a test that silently stopped running (AP8).
 *
 * Usage:
 *   node scripts/verify-skips.ts                 # scan + register check
 *   node scripts/verify-skips.ts --json
 *   node scripts/verify-skips.ts --break         # prove the gate can fail
 */

import { existsSync, readFileSync } from 'node:fs'
import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkSkips,
  findSkips,
  kindOfCondition,
  parseQuarantine,
  type SkipSite,
} from './lib/skipscan.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The directories that hold suites. */
const ROOTS = [join(root, 'tests'), join(root, 'packages'), join(root, 'scripts')]

/** Walk a directory collecting `*.spec.ts` / `*.spec.tsx` files. */
function specFiles(dir: string): string[] {
  const found: string[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return found
  }
  for (const entry of entries) {
    const full = join(dir, entry)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      if (entry === 'node_modules' || entry === 'lib' || entry === 'dist' || entry === '.git') continue
      found.push(...specFiles(full))
    } else if (entry.endsWith('.spec.ts') || entry.endsWith('.spec.tsx')) {
      found.push(full)
    }
  }
  return found
}

/** Collect every skip site in the repo, attaching the kind its condition implies. */
function collectSites(): SkipSite[] {
  const sites: SkipSite[] = []
  for (const rootDir of ROOTS) {
    for (const file of specFiles(rootDir)) {
      const rel = relative(root, file).split('\\').join('/')
      const source = readFileSync(file, 'utf8')
      for (const found of findSkips(source)) {
        sites.push({
          file: rel,
          title: found.title,
          line: found.line,
          condition: found.condition,
          kind: kindOfCondition(found.condition),
        })
      }
    }
  }
  return sites
}

/** The gate. */
function main(argv: readonly string[]): number {
  const json = argv.includes('--json')
  const proveBreak = argv.includes('--break')
  const today = new Date().toISOString().slice(0, 10)

  const quarantinePath = join(root, 'tests/quarantine.tsv')
  if (!existsSync(quarantinePath)) {
    console.error(`✗ no register at ${quarantinePath} — create tests/quarantine.tsv (header + one row per skip).`)
    return 1
  }

  const sites = collectSites()
  const register = parseQuarantine(readFileSync(quarantinePath, 'utf8'))
  const { failures, summary } = checkSkips(sites, register.rows, today)
  const all = [...register.failures, ...failures]

  if (json) {
    console.log(JSON.stringify({
      ok: all.length === 0,
      break: proveBreak,
      today,
      sites: sites.map(site => ({ file: site.file, line: site.line, title: site.title, condition: site.condition, kind: site.kind })),
      summary,
      failures: all,
    }))
  } else {
    const byKind = new Map<string, number>()
    for (const site of sites) byKind.set(site.kind, (byKind.get(site.kind) ?? 0) + 1)
    console.log(
      `  ${sites.length} skip site(s): ` +
      [...byKind.entries()].map(([kind, count]) => `${count} ${kind}`).join(', ') +
      `, ${summary.registered} registered, ${summary.quarantined} time-boxed`,
    )
    for (const failure of all) {
      console.error(`  ✗ ${failure.scope}: ${failure.message}`)
    }
    if (all.length > 0) {
      console.error('✗ skip accounting failed — every skip must be registered in tests/quarantine.tsv with owner, reason and expiry.')
    } else {
      console.log('✓ every skip site is registered, classified and within its expiry.')
    }
  }

  if (all.length > 0) return 1
  if (proveBreak) {
    // The proof: on a clean tree the gate can still fail — a violation would
    // be reported identically. `pnpm run verify:skips --break` must exit 1.
    console.error('✗ --break proof: no unregistered skip found; run without --break to confirm the tree is clean.')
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
