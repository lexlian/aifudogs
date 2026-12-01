// SPDX-License-Identifier: Apache-2.0
/**
 * The header audit.
 *
 * Every first-party source file carries its SPDX licence identifier. A file
 * derived from MIT/Apache-2.0 source must keep the upstream copyright notice;
 * for the vendored tree that notice lives in the package's LICENSE, which the
 * vendored-tree audit checks separately.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const SPDX = 'SPDX-License-Identifier: Apache-2.0'

const violations: string[] = []

/** Walk a directory for source files. */
function* walk(dir: string): Generator<string> {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'lib' || entry === 'dist') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* walk(full)
    } else if (/\.(?:ts|mjs|js)$/.test(entry)) {
      yield full
    }
  }
}

/** The header-bearing roots. */
function sources(): string[] {
  const files: string[] = []
  for (const packageEntry of readdirSync(join(root, 'packages'))) {
    const directory = join(root, 'packages', packageEntry)
    if (!statSync(directory).isDirectory()) continue
    const src = join(directory, 'src')
    try {
      for (const file of walk(src)) files.push(file)
    } catch {
      // A package without src is not a source package.
    }
    const bin = join(directory, 'bin')
    try {
      for (const file of walk(bin)) files.push(file)
    } catch {
      // No bin directory.
    }
  }
  for (const file of walk(join(root, 'scripts'))) files.push(file)
  return files
}

for (const file of sources()) {
  const head = readFileSync(file, 'utf8').split('\n', 3).join('\n')
  if (!head.includes(SPDX)) {
    violations.push(`${file.slice(root.length + 1)}: missing "${SPDX}"`)
  }
}

if (violations.length > 0) {
  console.error('✗ the header audit failed:')
  for (const violation of violations.slice(0, 40)) console.error(`  ${violation}`)
  if (violations.length > 40) console.error(`  … and ${violations.length - 40} more`)
  process.exit(1)
}
console.log('✓ every first-party source file carries its SPDX licence header.')
