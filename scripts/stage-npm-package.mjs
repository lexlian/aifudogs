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
 * The tree also carries a **deployment**: `config/gateway.config.yaml` and
 * the `config/registry.yaml` it points at. Without them `aifudogs serve` has
 * no identity and no model to route, so the published one-liner
 * (`npm install -g aifudogs && aifudogs serve`) could not boot — the tarball
 * shipped code and no deployment to run it with.
 *
 * Run after `bun run build && bun run build:standalone && bun run gen:sbom`.
 * The GitHub Actions workflow `publish.yml` runs exactly this sequence before
 * `npm publish --provenance` from `data/npm-stage/`.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SEED_CONFIG_FILES } from './staged-config.mjs'

/** The repository root — the directory that holds the root `package.json`. */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Where the staged tree lands when no directory is named. */
const defaultStage = join(root, 'data', 'npm-stage')

/** Where the built bundle lives when no directory is named. */
const defaultBundleDir = join(root, 'dist')

/**
 * The manifest the published tarball carries.
 *
 * It is the repository manifest with the workspace-only fields removed: the
 * tarball has no dependencies to install (the bundle carries everything) and
 * no scripts to run. `bin.aifudogs` points at the bundle, so the staged tree
 * is also a valid npm package — the two surfaces are the same tree.
 * @param repositoryRoot - the repository root.
 * @param version - the version to stamp.
 * @returns the manifest.
 */
export function npmManifest(repositoryRoot, version) {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
  manifest.bin.aifudogs = './dist/aifudogs.mjs'
  manifest.version = version
  // The single-file bundle has no installable dependencies — only node:* is
  // external. Leaving the workspace/link: entries in the published manifest
  // makes `npm install` fail with EUNSUPPORTEDPROTOCOL.
  delete manifest.dependencies
  delete manifest.devDependencies
  delete manifest.scripts
  manifest.files = [
    'dist',
    'console',
    'config',
    'scripts/verify-audit-pack.mjs',
    'scripts/verify-audit-chain.mjs',
    'LICENSE',
    'NOTICE',
    '!**/*.map',
  ]
  return manifest
}

/**
 * Stage the npm publish tree.
 *
 * The SBOM travels when the build produced one and is skipped when it did
 * not, so the release gates can stage a tree without paying for a five-second
 * SBOM generation. The publish recipe requires it.
 * @param options - where to stage, which bundle to ship and which version to
 *   stamp.
 * @returns the staged directory and whether the SBOM travelled.
 */
export function stageNpmPackage(options = {}) {
  const repositoryRoot = options.root ?? root
  const stage = options.outDir ?? defaultStage
  const bundleDir = options.bundleDir ?? defaultBundleDir
  const version = options.version ?? repositoryVersion(repositoryRoot)

  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })

  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(npmManifest(repositoryRoot, version), null, 2)}\n`)

  mkdirSync(join(stage, 'dist'), { recursive: true })
  for (const name of ['aifudogs.mjs', 'aifudogs', 'LICENSE', 'NOTICE']) {
    cpSync(join(bundleDir, name), join(stage, 'dist', name))
  }
  const sbom = join(bundleDir, 'sbom.cdx.json')
  const hasSbom = existsSync(sbom)
  if (hasSbom) cpSync(sbom, join(stage, 'dist', 'sbom.cdx.json'))

  mkdirSync(join(stage, 'scripts'), { recursive: true })
  for (const name of ['verify-audit-pack.mjs', 'verify-audit-chain.mjs']) {
    cpSync(join(repositoryRoot, 'scripts', name), join(stage, 'scripts', name))
  }

  for (const name of ['LICENSE', 'NOTICE', 'README.md', 'README.zh.md']) {
    cpSync(join(repositoryRoot, name), join(stage, name))
  }

  // The deployment the published one-liner boots with. `modelRegistry.seed`
  // names `registry.yaml`, and the registry path is resolved *beside* the
  // config, so the two files have to travel together.
  mkdirSync(join(stage, 'config'), { recursive: true })
  for (const name of SEED_CONFIG_FILES) {
    cpSync(join(repositoryRoot, 'config', name), join(stage, 'config', name))
  }

  cpSync(join(repositoryRoot, 'packages', 'console-app', 'dist'), join(stage, 'console'), {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  })

  return { stage, hasSbom }
}

/**
 * The repository's own version.
 * @param repositoryRoot - the repository root.
 * @returns the version.
 */
export function repositoryVersion(repositoryRoot) {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error('the root package.json carries no version')
  }
  return manifest.version
}

/** Read an option's value, or `undefined` when it is absent or the next token is a flag. */
function option(argv, name) {
  const index = argv.indexOf(name)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) return undefined
  return value
}

/** The command line: stage the tree and report where it landed. */
function main(argv) {
  // A patch publish can override the repository version without renaming the
  // release tag (used for a metadata-only correction to an already published
  // version, which npm does not allow to be overwritten).
  const override = process.env.NPM_PUBLISH_VERSION
  const staged = stageNpmPackage({
    outDir: option(argv, '--out-dir') ?? defaultStage,
    bundleDir: option(argv, '--bundle-dir') ?? defaultBundleDir,
    ...(override !== undefined && override !== '' ? { version: override } : {}),
  })
  if (!staged.hasSbom) {
    console.error('✗ the staged package carries no SBOM — run `bun run gen:sbom`')
    return 1
  }
  console.log(`npm publish stage ready at ${staged.stage}`)
  return 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)))
}
