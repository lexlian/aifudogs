// SPDX-License-Identifier: Apache-2.0
/**
 * The exported-symbol reachability gate.
 *
 * Every named export of a package barrel must either appear in shipped source
 * outside `tests/` and the barrels, be tagged `@internal`, or be registered in
 * `tests/reachability-allowlist.tsv` with a reason. A new dead export fails the
 * gate; a stale registration fails too, so the exception list cannot drift.
 *
 * Usage:
 *   node scripts/verify-reachability.ts
 *   node scripts/verify-reachability.ts --json
 *   node scripts/verify-reachability.ts --break
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkReachability,
  parseAllowlist,
  parseExports,
  renderAllowlist,
  unreachableExports,
  type AllowlistRow,
  type ExportRef,
} from './lib/reachability.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const gatewayRoot = join(root, 'packages')
const allowlistPath = join(root, 'tests/reachability-allowlist.tsv')

/** Walk `*.ts` source outside tests and lib, skipping the re-export barrels. */
function shippedSources(dir: string, found: string[] = []): string[] {
  let entries: string[]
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
      if (entry === 'tests' || entry === 'lib' || entry === 'dist' || entry === 'node_modules') continue
      shippedSources(full, found)
    } else if (entry.endsWith('.ts') && entry !== 'index.ts' && !entry.endsWith('.d.ts')) {
      found.push(readFileSync(full, 'utf8'))
    }
  }
  return found
}

function main(argv: readonly string[]): number {
  const json = argv.includes('--json')
  const proveBreak = argv.includes('--break')
  const update = argv.includes('--update')

  const packages = readdirSync(gatewayRoot).filter((entry) => {
    try {
      return statSync(join(gatewayRoot, entry)).isDirectory()
    } catch {
      return false
    }
  })

  const byPackage = new Map<string, ExportRef[]>()
  const sources: string[] = []
  let candidates = 0
  for (const pkg of packages) {
    sources.push(...shippedSources(join(gatewayRoot, pkg, 'src')))
    let barrel: string
    try {
      barrel = readFileSync(join(gatewayRoot, pkg, 'src/index.ts'), 'utf8')
    } catch {
      continue
    }
    const exports = parseExports(barrel)
    candidates += exports.length
    byPackage.set(pkg, exports)
  }

  const unreachable = unreachableExports(byPackage, sources)
  const { rows, failures: parseFailures } = parseAllowlist(readFileSync(allowlistPath, 'utf8'))

  if (update) {
    const current = new Set(unreachable.map(entry => `${entry.package}:${entry.symbol}`))
    const kept: AllowlistRow[] = rows.filter(row => current.has(`${row.package}:${row.symbol}`))
    const known = new Set(kept.map(row => `${row.package}:${row.symbol}`))
    for (const entry of unreachable) {
      const key = `${entry.package}:${entry.symbol}`
      if (!known.has(key)) kept.push({ ...entry, reason: 'registered by --update; add a real reason' })
    }
    writeFileSync(allowlistPath, renderAllowlist(kept))
    if (!json) console.log(`updated ${relative(root, allowlistPath)}: ${kept.length} registered exception(s).`)
    return 0
  }

  const { failures, summary } = checkReachability(unreachable, rows)
  const all = [...parseFailures, ...failures]
  summary.candidates = candidates

  if (json) {
    console.log(JSON.stringify({
      ok: all.length === 0,
      break: proveBreak,
      summary,
      unreachable,
      failures: all,
    }))
  } else {
    console.log(
      `  ${candidates} export(s) checked: ${summary.unreachable} with no shipped use, ` +
      `${summary.registered} registered exception(s)`,
    )
    for (const failure of all) console.error(`  ✗ ${failure}`)
    if (all.length > 0) {
      console.error('✗ reachability gate failed — tag new dead exports @internal or register them with a reason.')
    } else {
      console.log('✓ every exported symbol is reachable, tagged @internal, or registered with a reason.')
    }
  }

  if (all.length > 0) return 1
  if (proveBreak) {
    console.error('✗ --break proof: no unaccounted export found; run without --break to confirm the tree is clean.')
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
