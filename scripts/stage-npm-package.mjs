#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Assemble the npm publish surface from the built repository tree.
 *
 * The root manifest keeps the CLI-owned `bin` (a unit test asserts it), so the
 * tarball is staged here instead: same built code, but the single-file bundle
 * is the `aifudogs` command and the console assets sit beside it. Source maps
 * are excluded — they are three quarters of the unpacked size and are not
 * needed to run the gateway.
 *
 * Run after `bun run build && bun run build:standalone && bun run gen:sbom`.
 * The GitHub Actions workflow `publish.yml` runs exactly this sequence before
 * `npm publish --provenance` from `data/npm-stage/`.
 */

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const stage = join(root, 'data', 'npm-stage')

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
manifest.bin.aifudogs = './dist/aifudogs.mjs'
// A patch publish can override the repository version without renaming the
// release tag (used for a metadata-only correction to an already published
// version, which npm does not allow to be overwritten).
if (process.env.NPM_PUBLISH_VERSION !== undefined && process.env.NPM_PUBLISH_VERSION !== '') {
  manifest.version = process.env.NPM_PUBLISH_VERSION
}
// The single-file bundle has no installable dependencies — only node:* is
// external. Leaving the workspace/link: entries in the published manifest
// makes `npm install` fail with EUNSUPPORTEDPROTOCOL.
delete manifest.dependencies
delete manifest.devDependencies
delete manifest.scripts
manifest.files = [
  'dist',
  'console',
  'scripts/verify-audit-pack.mjs',
  'scripts/verify-audit-chain.mjs',
  'LICENSE',
  'NOTICE',
  '!**/*.map',
]
writeFileSync(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)

mkdirSync(join(stage, 'dist'), { recursive: true })
for (const name of ['aifudogs.mjs', 'aifudogs', 'LICENSE', 'NOTICE', 'sbom.cdx.json']) {
  cpSync(join(root, 'dist', name), join(stage, 'dist', name))
}

mkdirSync(join(stage, 'scripts'), { recursive: true })
for (const name of ['verify-audit-pack.mjs', 'verify-audit-chain.mjs']) {
  cpSync(join(root, 'scripts', name), join(stage, 'scripts', name))
}

for (const name of ['LICENSE', 'NOTICE', 'README.md', 'README.zh.md']) {
  cpSync(join(root, name), join(stage, name))
}

cpSync(join(root, 'packages', 'console-app', 'dist'), join(stage, 'console'), {
  recursive: true,
  filter: (source) => !source.endsWith('.map'),
})

console.log(`npm publish stage ready at ${stage}`)
