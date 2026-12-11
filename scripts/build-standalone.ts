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
 *
 * `--out-dir` builds somewhere else. The release-asset gate builds into a
 * temporary directory so it proves the *current* source, not whatever bundle
 * a previous run happened to leave in `dist/`.
 *
 * ```bash
 * node scripts/build-standalone.ts --out-dir /tmp/aifudogs-bundle
 * ```
 */

import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/**
 * The output directory: `--out-dir` when it is given, the repository's `dist/`
 * otherwise.
 * @param argv - the process arguments.
 * @returns the directory the bundle lands in.
 */
export function outDirOf(argv: readonly string[]): string {
  const index = argv.indexOf('--out-dir')
  const value = index < 0 ? undefined : argv[index + 1]
  if (value === undefined || value.startsWith('--')) return join(root, 'dist')
  return resolve(root, value)
}

const outdir = outDirOf(process.argv.slice(2))

/**
 * `unicode-properties` (reached through fontkit/pdfkit) loads its Unicode trie
 * with `readFileSync(new URL('./data.trie', import.meta.url))`. Inside the
 * single-file bundle `import.meta.url` is `dist/aifudogs.mjs`, so that read
 * looks for `dist/data.trie` and fails on the first PDF render. The package's
 * own `#binary-trie` import map has a browser entry that inlines the same trie
 * as base64; Node's condition order picks the file-reading one, so the bundle
 * resolves the specifier to the browser loader explicitly.
 */
const inlineUnicodeTrie: Plugin = {
  name: 'inline-unicode-properties-trie',
  setup(esbuild) {
    esbuild.onResolve({ filter: /^#binary-trie$/ }, (args) => ({
      path: join(dirname(args.importer), 'binaryTrie.browser.js'),
    }))
  },
}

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
  plugins: [inlineUnicodeTrie],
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
