// SPDX-License-Identifier: Apache-2.0
/**
 * Normalize the build shape of the vendored framework layer.
 *
 * The harness vendors Cordis with a two-stage build: `tsc -b` emits into
 * `lib/types/`, then a `tsdown` pass bundles that output into `lib/`. The
 * gateway does not need the bundling pass yet, so this script rewrites the
 * vendored manifests to the single-stage shape — `tsc -b` emits JavaScript
 * and declarations straight into `lib/` — and points `main`/`types`/`exports`
 * at it.
 *
 * It is idempotent and runs after every copy from the harness, so the sync
 * procedure in `vendor/README.md` is: copy → `rescope` → `prepare-vendor` →
 * `vendor:check`.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The vendored packages, in the manifest order `vendor/README.md` records. */
const VENDORED = [
  'cosmokit',
  'schemastery',
  'cordis',
  'loader',
  'include',
  'group',
  'timer',
  'hmr',
  'logger-console',
] as const

interface PackageJson {
  main?: string
  types?: string
  exports?: Record<string, unknown>
  files?: string[]
  [key: string]: unknown
}

for (const name of VENDORED) {
  const dir = join(root, 'vendor', name)
  const manifestPath = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageJson

  manifest.main = 'lib/index.js'
  manifest.types = 'lib/index.d.ts'
  manifest.exports = {
    '.': {
      types: './lib/index.d.ts',
      default: './lib/index.js',
    },
    './src/*': './src/*',
    './package.json': './package.json',
  }
  manifest.files = [
    'lib/index.js',
    'lib/index.d.ts',
    'lib/index.d.ts.map',
    'lib/**/*.js',
    'lib/**/*.d.ts',
    'lib/**/*.d.ts.map',
    ...(name === 'cordis' ? ['bin.js'] : []),
    'src',
  ]

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const tsconfigPath = join(dir, 'tsconfig.json')
  const tsconfig = JSON.parse(readFileSync(tsconfigPath, 'utf8')) as {
    compilerOptions: Record<string, unknown>
    [key: string]: unknown
  }
  tsconfig.compilerOptions.outDir = 'lib'
  writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`)

  console.log(`prepared vendor/${name} → lib/`)
}
