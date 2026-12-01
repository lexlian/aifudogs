// SPDX-License-Identifier: Apache-2.0
/**
 * The vendored-tree gate.
 *
 * The vendored framework layer must be provably in sync and honestly
 * declared. This gate checks that:
 *
 * - every vendored package appears in `vendor/README.md`'s manifest, and the
 *   manifest's npm name matches the package's own manifest;
 * - every manifest row names a public repository and a full 40-character
 *   commit SHA, so a reader can fetch the pin and diff it;
 * - every vendored package keeps its upstream `LICENSE` (AP4);
 * - every vendored package records a justification for being vendored rather
 *   than imported (the reuse strategy's "T1 is the default" rule);
 * - the tree carries exactly one scope: no residue of the harness's scope in
 *   a module specifier;
 * - the patch log is exhaustive: every entry names a file that exists.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { manifestTableViolations, parseManifestRows, type ManifestRow } from './vendor-manifest-table.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const vendorRoot = join(root, 'vendor')
const manifestPath = join(vendorRoot, 'README.md')

/** The harness's scope must not survive in a module specifier. */
const FOREIGN_SCOPE = ['@deepseek-ai/cordis', '@deepseek-ai/cosmokit', '@deepseek-ai/schemastery']

const violations: string[] = []

if (!existsSync(manifestPath)) {
  console.error('✗ vendor/README.md is missing — the vendored tree is not declared.')
  process.exit(1)
}

const manifest = readFileSync(manifestPath, 'utf8')

const tableRows = parseManifestRows(manifest)
violations.push(...manifestTableViolations(manifest))

const declared = new Map<string, ManifestRow>()
for (const row of tableRows) {
  if (!row.directory || !row.npmName || !row.upstreamName || !row.version) continue
  declared.set(row.directory.replace(/\/$/, ''), row)
}

const vendored = readdirSync(vendorRoot).filter((entry) => {
  return entry !== 'README.md' && existsSync(join(vendorRoot, entry, 'package.json'))
})

for (const name of vendored) {
  const row = declared.get(name)
  if (!row) {
    violations.push(`vendor/${name} is not declared in the manifest table`)
    continue
  }
  const packageJson = JSON.parse(readFileSync(join(vendorRoot, name, 'package.json'), 'utf8')) as {
    name?: string
    version?: string
  }
  if (packageJson.name !== row.npmName) {
    violations.push(`vendor/${name}: manifest says "${row.npmName}", package.json says "${packageJson.name}"`)
  }
  if (packageJson.version !== row.version) {
    violations.push(`vendor/${name}: manifest says version ${row.version}, package.json says ${packageJson.version}`)
  }
  if (!existsSync(join(vendorRoot, name, 'LICENSE'))) {
    violations.push(`vendor/${name}: the upstream LICENSE file is missing`)
  }
}

for (const directory of declared.keys()) {
  if (!vendored.includes(directory)) {
    violations.push(`the manifest declares vendor/${directory}, which does not exist`)
  }
}

/** The justification section must name every vendored package. */
const justification = manifest.slice(manifest.indexOf('## Why vendored'))
for (const name of vendored) {
  if (!justification.includes(`vendor/${name}`)) {
    violations.push(`vendor/${name}: no justification for being vendored rather than imported`)
  }
}

/** The patch log entries must name files that exist. */
const patchLog = manifest.slice(manifest.indexOf('## Local modifications'))
for (const match of patchLog.matchAll(/^- \*\*([A-Z]\d+)\s*·\s*`([^`]+)`\*\*/gm)) {
  const file = match[2]!
  // A vendored file is named relative to `vendor/`; a gateway file is named
  // relative to the repository root.
  const path = file.startsWith('packages/') ? join(root, file) : join(vendorRoot, file)
  if (!existsSync(path)) {
    violations.push(`patch log entry ${match[1]} names "${file}", which does not exist`)
  }
}

/** No residue of the harness's scope in a module specifier. */
function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'lib') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* walk(full)
    } else if (entry.endsWith('.ts') || entry.endsWith('.json')) {
      yield full
    }
  }
}

for (const file of walk(vendorRoot)) {
  const source = readFileSync(file, 'utf8')
  for (const specifier of FOREIGN_SCOPE) {
    const pattern = new RegExp(`['"\`]${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
    if (pattern.test(source)) {
      violations.push(`${file.slice(root.length + 1)}: imports "${specifier}" — the vendored tree must carry one scope`)
    }
  }
}

if (violations.length > 0) {
  console.error('✗ the vendored tree is not in sync:')
  for (const violation of violations) console.error(`  ${violation}`)
  process.exit(1)
}

console.log(`✓ the vendored tree is declared and in sync (${vendored.length} package(s)).`)
