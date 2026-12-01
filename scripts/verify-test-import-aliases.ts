// SPDX-License-Identifier: Apache-2.0
/**
 * Every first-party package a spec imports through its bare name must be
 * aliased to TypeScript source in vitest.config.ts.
 * Without the alias the spec silently exercises the compiled `lib/` output:
 * it then contributes no source coverage, needs a prior build, and can pass
 * against stale code.
 *
 * Explicit `@aifudogs/gateway-<pkg>/src/...` subpaths are already source and
 * are allowed. Only bare-barrel imports are checked.
 *
 * Usage: node scripts/verify-test-import-aliases.ts
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** Packages whose bare import must resolve to src in Vitest. */
function aliasedPackages(): Set<string> {
  const config = readFileSync(join(root, 'vitest.config.ts'), 'utf8')
  const aliases = new Set<string>()
  const pattern = /\['@aifudogs\/(gateway-[^']+)',\s*'packages\//g
  for (const match of config.matchAll(pattern)) aliases.add(match[1]!)
  return aliases
}

/** All first-party packages with a shipped src tree. */
function firstPartyPackages(): Set<string> {
  const packages = new Set<string>()
  const base = join(root, 'packages')
  for (const name of readdirSync(base)) {
    if (existsSync(join(base, name, 'src'))) packages.add(`gateway-${name}`)
  }
  return packages
}

/** Spec files under the Vitest include globs. */
function specFiles(): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      if (entry === 'node_modules' || entry === 'lib' || entry === 'dist' || entry === 'coverage') continue
      const full = join(directory, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.spec\.tsx?$/.test(entry)) continue
      found.push(full.slice(root.length + 1))
    }
  }
  for (const directory of ['packages', 'tests', 'scripts']) {
    const full = join(root, directory)
    if (existsSync(full)) walk(full)
  }
  return found
}

interface Site {
  file: string
  line: number
  specifier: string
}

/** Bare first-party package imports and vi.mock() calls in a spec. */
function bareImports(file: string, shipped: Set<string>): Site[] {
  const source = readFileSync(join(root, file), 'utf8')
  const sites: Site[] = []
  const pattern = /(?:from\s*|vi\.mock\(\s*|import\(\s*)['"](@aifudogs\/[^'"]+)['"]/g
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1]!
    if (!specifier.startsWith('@aifudogs/gateway-')) continue
    const name = specifier.slice('@aifudogs/'.length)
    if (specifier.includes('/src/') || !shipped.has(name)) continue
    sites.push({ file, line: source.slice(0, match.index).split('\n').length, specifier })
  }
  return sites
}

function main(): number {
  const aliases = aliasedPackages()
  const shipped = firstPartyPackages()
  const sites = specFiles().flatMap(file => bareImports(file, shipped))
  const failures = sites.filter(site => !aliases.has(site.specifier.slice('@aifudogs/'.length)))

  if (failures.length === 0) {
    console.log(`✓ every bare first-party import in ${specFiles().length} specs resolves to src (${aliases.size} aliases)`)
    return 0
  }
  console.error('✗ specs import first-party barrels that are not aliased to src in vitest.config.ts:')
  for (const site of failures) console.error(`  ${site.file}:${site.line} ${site.specifier}`)
  console.error('  add the alias to vitest.config.ts or import @aifudogs/gateway-<pkg>/src/... directly.')
  return 1
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
