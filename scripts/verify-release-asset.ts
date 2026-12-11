// SPDX-License-Identifier: Apache-2.0
/**
 * The release-asset gate.
 *
 * The first published 0.1.0 asset was broken: the staging recipe flattened
 * `dist/aifudogs.mjs` to the tarball root, so the bundle's own
 * `new URL('../package.json', import.meta.url)` resolved **outside** the
 * tarball and every command died with `Cannot find module '../package.json'`.
 * Nothing caught it, because no gate ever opened the asset.
 *
 * This gate opens it. It stages the asset exactly as the release recipe does
 * (`scripts/stage-release-asset.ts`), then proves the published contract:
 *
 * 1. the bundle sits **one level below** a manifest and the console one level
 *    below it — the two paths the bundle resolves relative to itself;
 * 2. the staged manifest's version is the repository's version and its `bin`
 *    points at the bundle;
 * 3. the tarball holds exactly **one** top-level directory, so an unpack never
 *    scatters files over the directory it is unpacked into;
 * 4. the checksum file matches the tarball;
 * 5. the **extracted** bundle answers `--version` with the repository's
 *    version — the probe the broken asset could not pass;
 * 6. the tree carries its **deployment** (`config/gateway.config.yaml` and
 *    the `config/registry.yaml` it points at), and the npm publish tree
 *    carries the same one — without them the published one-liner has code
 *    and no deployment to run it with.
 *
 * The bundle is built into a temporary directory rather than read from
 * `dist/`, so the gate proves the *current* source and never a stale artefact.
 * The full server boot lives in `tests/integration/release-asset-boot.spec.ts`:
 * a server start is a slow, integration-lane affair, and this gate has to stay
 * cheap enough to sit in `verify:all`.
 *
 * Usage:
 *   node scripts/verify-release-asset.ts
 *   node scripts/verify-release-asset.ts --json
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assetName,
  buildStandalone,
  repositoryVersion,
  stageReleaseAsset,
} from './stage-release-asset.ts'
import { stageNpmPackage } from './stage-npm-package.mjs'
import { SEED_CONFIG_FILES } from './staged-config.mjs'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** What a staged tree must satisfy. */
export interface StagedTreeContract {
  /** The staged tree. */
  readonly treeDir: string
  /** The version the manifest must carry. */
  readonly version: string
  /** Whether the tree must carry the SBOM. */
  readonly expectSbom: boolean
}

/**
 * Check a staged tree against the layout the bundle depends on.
 *
 * The bundle resolves `../package.json` and `../console/` relative to itself,
 * so the manifest and the console must sit exactly one level above it — and the
 * bundle must not sit at the package root, which is the layout the first
 * published asset shipped.
 * @param contract - the tree and what it must satisfy.
 * @returns the problems; empty means the layout holds.
 */
export function checkStagedTree(contract: StagedTreeContract): string[] {
  const problems: string[] = []
  const treeDir = contract.treeDir
  const manifestPath = join(treeDir, 'package.json')
  if (!existsSync(manifestPath)) {
    problems.push('the staged tree has no package.json — the bundle resolves ../package.json relative to itself')
  } else {
    let manifest: { name?: string; version?: string; bin?: Record<string, string>; files?: readonly string[] }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest
    } catch (error) {
      problems.push(`the staged manifest is not JSON: ${error instanceof Error ? error.message : String(error)}`)
      manifest = {}
    }
    if (manifest.name !== 'aifudogs') {
      problems.push(`the staged manifest names ${String(manifest.name)}, not "aifudogs"`)
    }
    if (manifest.version !== contract.version) {
      problems.push(`the staged manifest says ${String(manifest.version)}, the repository says ${contract.version}`)
    }
    if (manifest.bin?.aifudogs !== './dist/aifudogs.mjs') {
      problems.push(`the staged manifest's bin.aifudogs is ${String(manifest.bin?.aifudogs)}, not "./dist/aifudogs.mjs"`)
    }
    if (!(manifest.files ?? []).includes('config')) {
      problems.push("the staged manifest's files list does not name config — the deployment would not travel")
    }
  }

  const bundle = join(treeDir, 'dist', 'aifudogs.mjs')
  if (!existsSync(bundle)) {
    problems.push('the staged tree has no dist/aifudogs.mjs')
  } else {
    // `dist/aifudogs.mjs` is two segments below the tree: the manifest is one
    // level above the bundle, which is what `../package.json` resolves to.
    const depth = relative(treeDir, bundle).split(sep).length
    if (depth !== 2) {
      problems.push(`the bundle sits ${String(depth - 1)} level(s) below the package root; it must be exactly one`)
    }
  }
  if (existsSync(join(treeDir, 'aifudogs.mjs'))) {
    problems.push('the staged tree flattens the bundle to the package root — the broken 0.1.0 layout')
  }
  if (!existsSync(join(treeDir, 'console', 'index.html'))) {
    problems.push('the staged tree has no console/index.html — the bundle resolves ../console/ relative to itself')
  }
  // The bundle resolves its deployment relative to itself too. A tree with
  // code and no `config/` has no identity and no model to route, so
  // `aifudogs serve` refuses — which is exactly how the published one-liner
  // failed.
  for (const file of SEED_CONFIG_FILES) {
    if (!existsSync(join(treeDir, 'config', file))) {
      problems.push(`the staged tree has no config/${file} — the bundle resolves its deployment relative to itself`)
    }
  }
  if (contract.expectSbom && !existsSync(join(treeDir, 'dist', 'sbom.cdx.json'))) {
    problems.push('the staged tree carries no dist/sbom.cdx.json — the build produced one and it did not travel')
  }
  for (const file of ['LICENSE', 'NOTICE', 'README.md', 'README.zh.md']) {
    if (!existsSync(join(treeDir, file))) problems.push(`the staged tree has no ${file}`)
  }
  problems.push(...mapFiles(treeDir).map(file => `the staged tree ships a source map: ${file}`))
  return problems
}

/**
 * The source maps inside a tree, relative to it.
 *
 * The maps are three quarters of the unpacked size and are not needed to run
 * the gateway, so the asset does not ship them.
 * @param dir - the directory to walk.
 * @returns the relative paths of the `.map` files.
 */
export function mapFiles(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry)
      if (statSync(full).isDirectory()) walk(full)
      else if (entry.endsWith('.map')) found.push(relative(dir, full))
    }
  }
  walk(dir)
  return found
}

/**
 * Check a tarball's entry list against the published layout.
 * @param entries - the archive's entries, as `tar -tzf` prints them.
 * @param name - the one top-level directory the archive must hold.
 * @returns the problems; empty means the archive holds.
 */
export function checkTarballEntries(entries: readonly string[], name: string): string[] {
  const problems: string[] = []
  const roots = new Set<string>()
  for (const entry of entries) {
    const first = entry.split('/')[0]
    if (first !== undefined && first !== '') roots.add(first)
  }
  if (roots.size !== 1 || !roots.has(name)) {
    const found = [...roots].join(', ')
    problems.push(`the tarball holds ${String(roots.size)} top-level entries (${found}); it must hold exactly one: ${name}`)
  }
  for (const required of [
    `${name}/package.json`,
    `${name}/dist/aifudogs.mjs`,
    `${name}/console/index.html`,
    ...SEED_CONFIG_FILES.map(file => `${name}/config/${file}`),
  ]) {
    if (!entries.includes(required)) problems.push(`the tarball has no ${required}`)
  }
  if (entries.includes(`${name}/aifudogs.mjs`)) {
    problems.push('the tarball flattens the bundle to the package root — the broken 0.1.0 layout')
  }
  return problems
}

/**
 * Check the staged npm publish tree against the published contract.
 *
 * The npm tarball and the release asset are the same tree, so the deployment
 * either travels in both or in neither. The manifest's `files` list is the
 * other half of the claim: a tree that carries `config/` but whose manifest
 * does not list it is a tree npm drops on publish.
 * @param stageDir - the staged npm tree.
 * @param version - the version the manifest must carry.
 * @returns the problems; empty means the tree holds.
 */
export function checkNpmStage(stageDir: string, version: string): string[] {
  const problems: string[] = []
  const manifestPath = join(stageDir, 'package.json')
  if (!existsSync(manifestPath)) {
    problems.push('the staged npm tree has no package.json')
  } else {
    let manifest: { version?: string; bin?: Record<string, string>; files?: readonly string[] }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest
    } catch (error) {
      problems.push(`the staged npm manifest is not JSON: ${error instanceof Error ? error.message : String(error)}`)
      manifest = {}
    }
    if (manifest.version !== version) {
      problems.push(`the staged npm manifest says ${String(manifest.version)}, the repository says ${version}`)
    }
    if (manifest.bin?.aifudogs !== './dist/aifudogs.mjs') {
      problems.push(`the staged npm manifest's bin.aifudogs is ${String(manifest.bin?.aifudogs)}, not "./dist/aifudogs.mjs"`)
    }
    if (!(manifest.files ?? []).includes('config')) {
      problems.push("the staged npm manifest's files list does not name config — npm would drop the deployment")
    }
  }
  if (!existsSync(join(stageDir, 'dist', 'aifudogs.mjs'))) {
    problems.push('the staged npm tree has no dist/aifudogs.mjs')
  }
  for (const file of SEED_CONFIG_FILES) {
    if (!existsSync(join(stageDir, 'config', file))) {
      problems.push(`the staged npm tree has no config/${file} — the published one-liner would refuse to boot`)
    }
  }
  problems.push(...mapFiles(stageDir).map(file => `the staged npm tree ships a source map: ${file}`))
  return problems
}

/**
 * Parse a `sha256sums.txt` file.
 * @param text - the file's text.
 * @returns the file name → digest map.
 */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>()
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim())
    if (match !== null) sums.set(match[2] ?? '', match[1] ?? '')
  }
  return sums
}

/** The archive's entry list. */
function tarEntries(tarball: string): string[] {
  const output = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
  return output.split('\n').filter(line => line.trim() !== '')
}

/** The gate. */
function main(argv: readonly string[]): number {
  const json = argv.includes('--json')
  const problems: string[] = []
  const version = repositoryVersion(root)
  const name = assetName(version)
  const expectSbom = existsSync(join(root, 'dist', 'sbom.cdx.json'))
  const workspace = mkdtempSync(join(tmpdir(), 'aifudogs-release-asset-'))
  try {
    // The bundle is built fresh, into the workspace: the gate must prove the
    // current source, not whatever a previous run left in `dist/`.
    const bundleDir = join(workspace, 'bundle')
    buildStandalone(root, bundleDir)

    const asset = stageReleaseAsset({ root, outDir: join(workspace, 'stage'), bundleDir })
    problems.push(...checkStagedTree({ treeDir: asset.treeDir, version, expectSbom }))

    // The npm tarball is the same tree; it has to carry the same deployment.
    const npmStage = join(workspace, 'npm-stage')
    stageNpmPackage({ root, outDir: npmStage, bundleDir })
    problems.push(...checkNpmStage(npmStage, version))

    const entries = tarEntries(asset.tarball)
    problems.push(...checkTarballEntries(entries, name))

    const sums = parseSums(readFileSync(asset.sums, 'utf8'))
    const recorded = sums.get(`${name}.tar.gz`)
    if (recorded === undefined) {
      problems.push(`the checksum file has no entry for ${name}.tar.gz`)
    } else if (recorded !== asset.sha256) {
      problems.push(`the checksum file records ${recorded}, the tarball hashes to ${asset.sha256}`)
    }

    const extracted = join(workspace, 'extracted')
    mkdirSync(extracted, { recursive: true })
    execFileSync('tar', ['-xzf', asset.tarball, '-C', extracted], { stdio: 'pipe' })
    const unpacked = join(extracted, name)
    problems.push(...checkStagedTree({ treeDir: unpacked, version, expectSbom }))

    const bundle = join(unpacked, 'dist', 'aifudogs.mjs')
    if (!existsSync(bundle)) {
      problems.push('the extracted asset has no dist/aifudogs.mjs')
    } else {
      const probe = spawnSync(process.execPath, [bundle, '--version'], { encoding: 'utf8' })
      const output = `${probe.stdout ?? ''}${probe.stderr ?? ''}`.trim()
      if (probe.status !== 0) {
        problems.push(`the extracted bundle failed --version (exit ${String(probe.status)}): ${output}`)
      } else if (!output.includes(`aifudogs ${version}`)) {
        problems.push(`the extracted bundle reports "${output}", not "aifudogs ${version}"`)
      }
    }
  } catch (error) {
    problems.push(`the asset could not be staged: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }

  if (json) {
    console.log(JSON.stringify({ ok: problems.length === 0, version, asset: name, problems }))
    return problems.length === 0 ? 0 : 1
  }
  if (problems.length > 0) {
    console.error(`✗ the release-asset gate failed (${String(problems.length)} problem(s)):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    return 1
  }
  console.log(`✓ the release asset holds: ${name} (version ${version}, one top-level directory, the extracted bundle answers --version)`)
  return 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)))
}
