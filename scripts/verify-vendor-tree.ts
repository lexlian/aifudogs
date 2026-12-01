// SPDX-License-Identifier: Apache-2.0
/**
 * The vendored-tree audit.
 *
 * Every vendored package keeps its upstream LICENSE, an origin README, and a
 * manifest entry in `vendor/README.md`. A squashed or unlicensed tree fails.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const violations: string[] = []
const manifest = readFileSync(join(root, 'vendor/README.md'), 'utf8')

for (const entry of readdirSync(join(root, 'vendor'))) {
  const directory = join(root, 'vendor', entry)
  if (!existsSync(join(directory, 'package.json'))) continue
  if (!existsSync(join(directory, 'LICENSE')) && !existsSync(join(directory, 'LICENSE.md'))) {
    violations.push(`vendor/${entry}: missing LICENSE`)
  }
  if (!existsSync(join(directory, 'README.md'))) {
    violations.push(`vendor/${entry}: missing README.md`)
  }
  if (!manifest.includes(entry)) {
    violations.push(`vendor/${entry}: not listed in vendor/README.md`)
  }
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { repository?: unknown }
  if (pkg.repository === undefined) violations.push(`vendor/${entry}: package.json has no repository`)
}

if (violations.length > 0) {
  console.error('✗ the vendored-tree audit failed:')
  for (const violation of violations) console.error(`  ${violation}`)
  process.exit(1)
}
console.log('✓ every vendored package keeps its licence, origin README, and manifest entry.')
