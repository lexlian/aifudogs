// SPDX-License-Identifier: Apache-2.0
/**
 * The single-file build.
 *
 * One command produces `dist/aifudogs.mjs` (the CLI and the whole data plane
 * bundled) plus a `dist/aifudogs` launcher. The SQLite ledger uses Node's
 * built-in `node:sqlite`, so the bundle has no native storage dependency.
 *
 * This is a single-file distribution rather than a Node SEA binary: it keeps
 * the build portable across platforms and still satisfies "one command starts
 * a working gateway".
 */

import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const outdir = join(root, 'dist')

await build({
  entryPoints: [join(root, 'packages/cli/src/entry.ts')],
  outfile: join(outdir, 'aifudogs.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  // Node builtins, including node:sqlite, stay external.
  external: ['node:*'],
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __aifudogsCreateRequire } from 'node:module'",
      'const require = __aifudogsCreateRequire(import.meta.url)',
    ].join('\n'),
  },
  logLevel: 'warning',
})

mkdirSync(outdir, { recursive: true })
const launcher = join(outdir, 'aifudogs')
writeFileSync(launcher, [
  '#!/bin/sh',
  '# The admin SPA is not in this bundle; its control plane uses',
  '# AIFUDOGS_CONSOLE_DIR.',
  'exec node "$(dirname "$0")/aifudogs.mjs" "$@"',
  '',
].join('\n'))
chmodSync(launcher, 0o755)

// Apache-2.0 §4(a): a recipient of the distribution gets a copy of the
// licence. §4(d): the attribution notices travel with it. The single-file
// bundle is a distribution, so both files ship beside it.
for (const file of ['LICENSE', 'NOTICE']) {
  copyFileSync(join(root, file), join(outdir, file))
}

console.log(`built ${join(outdir, 'aifudogs.mjs')} and ${launcher}`)
