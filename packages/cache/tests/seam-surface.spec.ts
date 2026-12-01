// SPDX-License-Identifier: Apache-2.0
/**
 * source-scan gate for the cache seam surface.
 *
 * The seam's public surface must not treat a test helper as API. Every export
 * in the audited inventory has either a production call site or an `@internal`
 * tag naming the spec that reaches it. The scan reads shipped `.ts` sources
 * only: `tests/`, `lib/` and re-exporting `index.ts` files are not callers.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const gatewayRoot = fileURLToPath(new URL('../../', import.meta.url))

/** All shipped TypeScript sources under `packages`, keyed by relative path. */
function collect(directory: string, into: Map<string, string> = new Map()): Map<string, string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'tests' || entry.name === 'lib' || entry.name === 'dist' || entry.name === 'node_modules') continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) collect(path, into)
    else if (entry.name.endsWith('.ts')) {
      into.set(relative(gatewayRoot, path).split('\\').join('/'), readFileSync(path, 'utf8'))
    }
  }
  return into
}

const sources = collect(gatewayRoot)

interface SeamExport {
  /** The declaration, relative to `packages`. */
  readonly declaration: string
  /** A production call site, excluding re-export barrels. */
  readonly calledAs: RegExp
}

/** The exact seam-export audit list. Add a row when a new seam export is introduced. */
const INVENTORY: ReadonlyArray<{ readonly name: string } & SeamExport> = [
  { name: 'SingleFlight.size()', declaration: 'cache/src/single-flight.ts', calledAs: /\.size\(\)/ },
  { name: 'cacheableTokens', declaration: 'cache/src/plan.ts', calledAs: /\bcacheableTokens\s*\(/ },
  { name: 'checkMinPrefix', declaration: 'cache/src/min-prefix.ts', calledAs: /\bcheckMinPrefix\s*\(/ },
  { name: 'DEFAULT_L0_POLICY', declaration: 'core/src/cache-policy.ts', calledAs: /\bDEFAULT_L0_POLICY\b/ },
  { name: 'DEFAULT_L1_POLICY', declaration: 'core/src/cache-policy.ts', calledAs: /\bDEFAULT_L1_POLICY\b/ },
]

describe('seam surface: no export without a caller', () => {
  it.each(INVENTORY)('$name has a production caller or an @internal tag', (entry) => {
    const declaration = sources.get(entry.declaration)
    expect(declaration, `missing source: ${entry.declaration}`).toBeDefined()
    const callers = [...sources.entries()].filter(([path, source]) =>
      path !== entry.declaration && !path.endsWith('/index.ts') && entry.calledAs.test(source))
    if (callers.length === 0) {
      expect(declaration, `${entry.name} has no production caller`).toMatch(/@internal/)
    }
  })

  it('DEFAULT_L0_POLICY and DEFAULT_L1_POLICY are kept: the resolver is a real caller', () => {
    const policy = sources.get('cache/src/policy.ts')!
    expect(policy).toMatch(/\bDEFAULT_L0_POLICY\b/)
    expect(policy).toMatch(/\bDEFAULT_L1_POLICY\b/)
  })
})
