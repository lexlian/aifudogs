// SPDX-License-Identifier: Apache-2.0
/**
 * The Cordis import boundary gate.
 *
 * `gateway-plugin` is the only package that may import the framework. Every
 * other gateway package imports `gateway-plugin`, never Cordis, so the
 * framework's API surface is absorbed by one boundary and an upgrade touches
 * one package (architecture principle AP6).
 *
 * A deliberate violation must fail this gate.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The package that is allowed to import the framework. */
const OWNER = 'plugin'

/** The framework specifiers no other package may import. */
const FRAMEWORK = ['@aifudogs/cordis', '@deepseek-ai/cordis']

/** The package roots the gate inspects. */
const PACKAGE_ROOTS = ['packages']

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

/** Every module specifier a source file imports. */
function specifiers(source: string): string[] {
  const found: string[] = []
  const pattern = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g
  for (const match of source.matchAll(pattern)) {
    if (match[1]) found.push(match[1])
  }
  return found
}

const violations: string[] = []

for (const packageRoot of PACKAGE_ROOTS) {
  for (const packageDir of readdirSync(join(root, packageRoot))) {
    const name = packageDir
    if (name === OWNER) continue
    const srcDir = join(root, packageRoot, name, 'src')
    for (const file of walk(srcDir)) {
      const source = readFileSync(file, 'utf8')
      for (const specifier of specifiers(source)) {
        if (FRAMEWORK.includes(specifier)) {
          violations.push(`${packageRoot}/${name}: ${file.slice(root.length + 1)} imports "${specifier}"`)
        }
      }
    }
    // The dependency manifest is part of the boundary too.
    const manifestPath = join(root, packageRoot, name, 'package.json')
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        dependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      for (const field of [manifest.dependencies, manifest.peerDependencies, manifest.devDependencies]) {
        for (const dependency of Object.keys(field ?? {})) {
          if (FRAMEWORK.includes(dependency)) {
            violations.push(`${packageRoot}/${name}: package.json depends on "${dependency}"`)
          }
        }
      }
    } catch {
      // A package without a manifest is not a workspace package.
    }
  }
}

if (violations.length > 0) {
  console.error('✗ the Cordis import boundary is broken:')
  for (const violation of violations) console.error(`  ${violation}`)
  console.error('\n  Only packages/plugin may import the framework.')
  process.exit(1)
}

console.log('✓ the Cordis import boundary holds: only gateway-plugin imports the framework.')
