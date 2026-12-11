// SPDX-License-Identifier: Apache-2.0
/**
 * Stage the portable release asset — the GitHub Release tarball.
 *
 * The asset is one universal tarball (the bundle is pure Node, so there are
 * no per-platform binaries) and it ships the built console beside the CLI, so
 * an asset user gets a complete server.
 *
 * **The layout is the npm package's layout, and it is not cosmetic.** The
 * bundle resolves its own manifest and its console *relative to itself*:
 * `packages/cli/src/version.ts` reads `new URL('../package.json',
 * import.meta.url)` and `packages/cli/src/control.ts` reads `new URL(
 * '../console/', import.meta.url)`. A bundle flattened to the tarball root
 * therefore resolves `../package.json` **outside** the tarball and dies with
 * `Cannot find module '../package.json'` — which is exactly what the first
 * published 0.1.0 asset did. The staged tree is a package root:
 *
 * ```
 * aifudogs-<version>-node26/
 *   package.json          # one level above the bundle
 *   dist/aifudogs.mjs     # the bundle, one level below the manifest
 *   dist/aifudogs         # the launcher
 *   dist/sbom.cdx.json    # the SBOM, when the build produced one
 *   console/…             # the built SPA, one level below the manifest
 *   config/…              # the deployment: gateway.config.yaml + registry.yaml
 *   scripts/…             # the audit-chain verifiers
 *   LICENSE, NOTICE, README.md, README.zh.md
 * ```
 *
 * The `config/` directory is the deployment the asset boots with: the bundle
 * finds it relative to itself, exactly as it finds `../package.json` and
 * `../console/`. Without it the unpacked asset has code and no deployment, and
 * `aifudogs serve` refuses for want of an identity.
 *
 * and the tarball wraps that root in exactly **one** top-level directory, so an
 * unpack never scatters files over the directory it is unpacked into.
 *
 * Run after `bun run build && bun run build:standalone && bun run gen:sbom`:
 *
 * ```bash
 * node scripts/stage-release-asset.ts --out-dir data/release-stage
 * ```
 *
 * The gate `scripts/verify-release-asset.ts` stages the same tree and proves
 * the layout, so a flattening regression cannot reach a release.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SEED_CONFIG_FILES } from './staged-config.mjs'

/** The repository root — the directory that holds the root `package.json`. */
export const repoRoot = resolve(fileURLToPath(import.meta.url), '../..')

/** The Node major the portable asset targets. */
export const NODE_TARGET = '26'

/** The built files the bundle directory carries. */
const BUNDLE_FILES = ['aifudogs.mjs', 'aifudogs', 'LICENSE', 'NOTICE'] as const

/** The files the asset carries beside its manifest. */
const ROOT_FILES = ['LICENSE', 'NOTICE', 'README.md', 'README.zh.md'] as const

/** The audit-chain verifiers the npm package ships, and so does the asset. */
const SCRIPT_FILES = ['verify-audit-pack.mjs', 'verify-audit-chain.mjs'] as const

/**
 * The repository's own version.
 *
 * The root manifest owns the version; nothing else restates it.
 * @param root - the repository root.
 * @returns the version.
 */
export function repositoryVersion(root: string): string {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error('the root package.json carries no version')
  }
  return manifest.version
}

/**
 * The asset's name: the directory it unpacks into and its file name stem.
 * @param version - the staged version.
 * @returns the name, e.g. `aifudogs-0.1.0-node26`.
 */
export function assetName(version: string): string {
  return `aifudogs-${version}-node${NODE_TARGET}`
}

/**
 * The manifest the asset ships.
 *
 * It is the repository manifest with the workspace-only fields removed: the
 * asset has no dependencies to install (the bundle carries everything) and no
 * scripts to run. `bin.aifudogs` points at the bundle, so the unpacked tree is
 * also a valid npm package — the two surfaces are the same tree.
 * @param root - the repository root.
 * @param version - the version to stamp.
 * @returns the manifest.
 */
export function assetManifest(root: string, version: string): Record<string, unknown> {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>
  manifest.version = version
  const bin = manifest.bin as Record<string, string> | undefined
  if (bin === undefined) throw new Error('the root package.json carries no bin')
  bin.aifudogs = './dist/aifudogs.mjs'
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
  for (const key of ['dependencies', 'devDependencies', 'scripts']) {
    delete manifest[key]
  }
  return manifest
}

/** Where a staged asset lands. */
export interface ReleaseAssetOptions {
  /** The repository root. */
  readonly root: string
  /** The directory the tree, the tarball and the checksum file land in. */
  readonly outDir: string
  /** The version to stage; defaults to the repository's. */
  readonly version?: string
  /** The directory holding the built bundle; defaults to the repository's `dist/`. */
  readonly bundleDir?: string
}

/** A staged asset. */
export interface ReleaseAsset {
  /** The asset's name, e.g. `aifudogs-0.1.0-node26`. */
  readonly name: string
  /** The staged version. */
  readonly version: string
  /** The staged tree. */
  readonly treeDir: string
  /** The tarball. */
  readonly tarball: string
  /** The checksum file. */
  readonly sums: string
  /** The tarball's SHA-256. */
  readonly sha256: string
  /** Whether the SBOM travelled with the asset. */
  readonly hasSbom: boolean
}

/**
 * Stage the asset: the tree, the tarball and the checksum file.
 *
 * The SBOM is staged when the build produced one and skipped when it did not,
 * so the gate can stage an asset without paying for a five-second SBOM
 * generation. The release recipe requires it (see {@link stageReleaseAsset}'s
 * caller in `main`).
 * @param options - where to stage and which version.
 * @returns the staged paths.
 */
export function stageReleaseAsset(options: ReleaseAssetOptions): ReleaseAsset {
  const root = options.root
  const version = options.version ?? repositoryVersion(root)
  const name = assetName(version)
  const outDir = options.outDir
  const bundleDir = options.bundleDir ?? join(root, 'dist')
  const treeDir = join(outDir, name)

  rmSync(treeDir, { recursive: true, force: true })
  mkdirSync(treeDir, { recursive: true })

  writeFileSync(join(treeDir, 'package.json'), `${JSON.stringify(assetManifest(root, version), null, 2)}\n`)

  mkdirSync(join(treeDir, 'dist'), { recursive: true })
  for (const file of BUNDLE_FILES) {
    const from = join(bundleDir, file)
    if (!existsSync(from)) {
      throw new Error(`${from} is missing — run \`bun run build:standalone\` first`)
    }
    cpSync(from, join(treeDir, 'dist', file))
  }

  const sbom = join(root, 'dist', 'sbom.cdx.json')
  const hasSbom = existsSync(sbom)
  if (hasSbom) cpSync(sbom, join(treeDir, 'dist', 'sbom.cdx.json'))

  const consoleDir = join(root, 'packages', 'console-app', 'dist')
  if (!existsSync(join(consoleDir, 'index.html'))) {
    throw new Error(`${consoleDir}/index.html is missing — run \`bun run build\` first`)
  }
  cpSync(consoleDir, join(treeDir, 'console'), {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  })

  mkdirSync(join(treeDir, 'scripts'), { recursive: true })
  for (const file of SCRIPT_FILES) {
    cpSync(join(root, 'scripts', file), join(treeDir, 'scripts', file))
  }

  // The deployment the asset boots with. `modelRegistry.seed` names
  // `registry.yaml`, and the registry path is resolved *beside* the config,
  // so the two files have to travel together.
  mkdirSync(join(treeDir, 'config'), { recursive: true })
  for (const file of SEED_CONFIG_FILES) {
    cpSync(join(root, 'config', file), join(treeDir, 'config', file))
  }

  for (const file of ROOT_FILES) {
    cpSync(join(root, file), join(treeDir, file))
  }

  const tarball = join(outDir, `${name}.tar.gz`)
  rmSync(tarball, { force: true })
  execFileSync('tar', ['-czf', tarball, '-C', outDir, name], { stdio: 'pipe' })

  const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex')
  const sums = join(outDir, 'sha256sums.txt')
  writeFileSync(sums, `${sha256}  ${name}.tar.gz\n`)

  return { name, version, treeDir, tarball, sums, sha256, hasSbom }
}

/**
 * Build the single-file bundle into a directory.
 *
 * The script is spawned rather than imported: `build-standalone.ts` is a
 * top-level-await program that writes as it runs, so importing it would build
 * the bundle into the repository's `dist/` as a side effect of an import.
 * @param root - the repository root.
 * @param outDir - the directory the bundle lands in.
 */
export function buildStandalone(root: string, outDir: string): void {
  mkdirSync(outDir, { recursive: true })
  execFileSync(process.execPath, [join(root, 'scripts', 'build-standalone.ts'), '--out-dir', outDir], {
    cwd: root,
    stdio: 'pipe',
  })
}

/**
 * Generate the SBOM when the build has not produced one.
 * @param root - the repository root.
 * @returns whether the SBOM was generated.
 */
export function ensureSbom(root: string): boolean {
  const output = join(root, 'dist', 'sbom.cdx.json')
  if (existsSync(output)) return false
  mkdirSync(join(root, 'dist'), { recursive: true })
  execFileSync(process.execPath, [join(root, 'scripts', 'gen-sbom.ts')], { cwd: root, stdio: 'pipe' })
  return true
}

/** Read an option's value, or `undefined` when it is absent or the next token is a flag. */
function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) return undefined
  return value
}

/** The command line: stage the asset and report where it landed. */
function main(argv: readonly string[]): number {
  const outDir = option(argv, '--out-dir') ?? join(repoRoot, 'data', 'release-stage')
  const version = option(argv, '--version')
  try {
    const bundleDir = join(repoRoot, 'dist')
    if (!existsSync(join(bundleDir, 'aifudogs.mjs'))) buildStandalone(repoRoot, bundleDir)
    if (ensureSbom(repoRoot)) console.log('  generated dist/sbom.cdx.json')
    const asset = stageReleaseAsset({
      root: repoRoot,
      outDir,
      ...(version === undefined ? {} : { version }),
    })
    if (!asset.hasSbom) {
      console.error('✗ the staged asset carries no SBOM — run `bun run gen:sbom`')
      return 1
    }
    console.log(`✓ staged ${asset.name}`)
    console.log(`  ${asset.treeDir}`)
    console.log(`  ${asset.tarball}`)
    console.log(`  ${asset.sums} (${asset.sha256})`)
    return 0
  } catch (error) {
    console.error(`✗ the release asset could not be staged: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)))
}
