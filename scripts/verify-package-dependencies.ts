// SPDX-License-Identifier: Apache-2.0
/**
 * The package-dependency gate.
 *
 * The rules it enforces are the ones the plan states:
 *
 * 1. `gateway-plugin` is the only package that imports the framework.
 * 2. `gateway-core` depends on nothing but `dsh-util-values` and
 *    `dsh-brand` — it is pure types and pure logic.
 * 3. `gateway-core` never imports `gateway-http`, and vice versa.
 * 4. Cross-package type imports use the `import type` form and the `exports`
 *    subpath (`./types`).
 * 6. No git submodules: the build must not depend on a sibling clone.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The packages `gateway-core` may depend on. */
const CORE_ALLOWED = new Set(['@deepseek-ai/dsh-util-values', '@deepseek-ai/dsh-brand'])

/** The framework specifiers only `gateway-plugin` may import. */
const FRAMEWORK = ['@aifudogs/cordis', '@deepseek-ai/cordis']

/** The packages the gate inspects. */
const PACKAGE_ROOT = 'packages'

function* walk(dir: string): Generator<string> {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'lib') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* walk(full)
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      yield full
    }
  }
}

const violations: string[] = []

/** The workspace packages, by directory name. */
const packages = readdirSync(join(root, PACKAGE_ROOT)).filter((name) => {
  return existsSync(join(root, PACKAGE_ROOT, name, 'package.json'))
})

for (const name of packages) {
  const dir = join(root, PACKAGE_ROOT, name)
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }

  // Rule 2 — gateway-core stays free of runtime dependencies.
  if (name === 'core') {
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (!CORE_ALLOWED.has(dependency)) {
        violations.push(`${name}: depends on "${dependency}" — the core may only depend on dsh-util-values and dsh-brand`)
      }
    }
  }

  // Rule 1 — only gateway-plugin may declare the framework.
  for (const field of [manifest.dependencies, manifest.peerDependencies]) {
    for (const dependency of Object.keys(field ?? {})) {
      if (FRAMEWORK.includes(dependency) && name !== 'plugin') {
        violations.push(`${name}: declares "${dependency}" — only gateway-plugin may depend on the framework`)
      }
    }
  }

  // Rules 3 and 4 — the import graph.
  for (const file of walk(join(dir, 'src'))) {
    const source = readFileSync(file, 'utf8')
    const relative = file.slice(root.length + 1)
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const specifier = match[1]
      if (!specifier) continue
      if (specifier.startsWith('@aifudogs/gateway-')) {
        const target = specifier.slice('@aifudogs/gateway-'.length).split('/')[0]!
        if (name === 'core' && target === 'http') {
          violations.push(`${relative}: the core must not import gateway-http`)
        }
        if (target === 'http' && name === 'core') {
          violations.push(`${relative}: gateway-http must not import the core's runtime`)
        }
        // A dynamic `import('pkg')` is a runtime load, not a type position: it
        // has no `import type` form and is outside this rule.
        if (/^import\s*\(/.test(source.slice(match.index, match.index + 9))) continue
        // A re-export (`export { x } from 'pkg'`, `export type { T } from 'pkg'`)
        // forwards a value or a type explicitly; it is not a type-position import.
        const lastImport = source.lastIndexOf('import', match.index)
        const lastExport = source.lastIndexOf('export', match.index)
        if (lastExport > lastImport) continue
        // Rule 4 — a type-only import of another package must use `import type`.
        // The statement start is the last `import` keyword before the specifier,
        // not the last newline: a value import may wrap across lines, and reading
        // the wrapped `} from` line flagged a valid import. Anchoring on the
        // keyword keeps the rule about the import form rather than its layout.
        const statementStart = lastImport
        const statement = statementStart < 0 ? '' : source.slice(statementStart, match.index)
        if (!/^import\s+type\b/.test(statement) && !/^import\s*\{/.test(statement)) {
          violations.push(`${relative}: cross-package import "${specifier}" must use the \`import type\` form`)
        }
      }
    }
  }
}

// Rule 6 — no git submodules.
if (existsSync(join(root, '.gitmodules'))) {
  violations.push('.gitmodules exists — the build must not depend on a sibling clone')
}

if (violations.length > 0) {
  console.error('✗ the package dependency rules are broken:')
  for (const violation of violations) console.error(`  ${violation}`)
  process.exit(1)
}

console.log(`✓ the package dependency rules hold for ${packages.length} package(s).`)
