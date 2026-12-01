// SPDX-License-Identifier: Apache-2.0
/**
 * The documentation gate.
 *
 * A package without a README, or a repo without an architecture document, is
 * a broken hand-off. The gate checks the minimum: the root README, the
 * architecture doc, AGENTS.md, and a README naming each workspace package.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const violations: string[] = []

for (const path of ['README.md', 'AGENTS.md', 'docs/architecture.md']) {
  if (!existsSync(join(root, path))) violations.push(`${path}: missing`)
}

const readme = existsSync(join(root, 'README.md')) ? readFileSync(join(root, 'README.md'), 'utf8') : ''
if (readme.length < 500) violations.push('README.md: suspiciously short')
if (!readme.includes('aifudogs')) violations.push('README.md: does not name the project')

for (const entry of readdirSync(join(root, 'packages'))) {
  const directory = join(root, 'packages', entry)
  if (!existsSync(join(directory, 'package.json'))) continue
  if (!existsSync(join(directory, 'README.md'))) {
    violations.push(`packages/${entry}/README.md: missing`)
    continue
  }
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: string }
  const text = readFileSync(join(directory, 'README.md'), 'utf8')
  if (manifest.name !== undefined && !text.includes(manifest.name)) {
    violations.push(`packages/${entry}/README.md: does not name ${manifest.name}`)
  }
}

if (violations.length > 0) {
  console.error('✗ the documentation gate failed:')
  for (const violation of violations) console.error(`  ${violation}`)
  process.exit(1)
}
console.log('✓ the documentation gate holds (root, architecture, AGENTS, and every package README).')
