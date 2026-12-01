// SPDX-License-Identifier: Apache-2.0
/**
 * The NOTICE generator.
 *
 * It walks the production dependency closure, the vendored tree, and the
 * workspace package graph, and emits one machine-generated `NOTICE` with the
 * origin, licence, and version of every component. `--check` fails the build
 * when the committed file drifts.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

interface Component {
  readonly name: string
  readonly version: string
  readonly license: string
  readonly origin: string
}

/** Read a manifest. */
function manifestOf(directory: string): {
  name?: string
  version?: string
  license?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
} | null {
  const path = join(directory, 'package.json')
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as never
  } catch {
    return null
  }
}

/** Resolve a package by name from a directory. */
function resolvePackage(name: string, from: string): string | null {
  let current = from
  while (true) {
    const candidate = join(current, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    const parent = resolve(current, '..')
    if (parent === current) return null
    current = parent
  }
}

/** The workspace package directories. */
function workspaceDirectories(): string[] {
  return readdirSync(join(root, 'packages'))
    .map(entry => join(root, 'packages', entry))
    .filter(directory => existsSync(join(directory, 'package.json')))
}

/** The vendored directories. */
function vendoredDirectories(): string[] {
  return readdirSync(join(root, 'vendor'))
    .map(entry => join(root, 'vendor', entry))
    .filter(directory => existsSync(join(directory, 'package.json')))
}

/** The production closure. */
function productionClosure(): Component[] {
  const found = new Map<string, Component>()
  const queue: Array<{ name: string; from: string }> = []
  for (const directory of workspaceDirectories()) {
    const manifest = manifestOf(directory)
    for (const dependency of Object.keys(manifest?.dependencies ?? {})) queue.push({ name: dependency, from: directory })
  }
  while (queue.length > 0) {
    const item = queue.shift()!
    if (found.has(item.name)) continue
    const directory = resolvePackage(item.name, item.from)
    if (directory === null) continue
    const manifest = manifestOf(directory)
    if (manifest === null) continue
    found.set(item.name, {
      name: manifest.name ?? item.name,
      version: manifest.version ?? '0.0.0',
      license: manifest.license ?? 'UNKNOWN',
      origin: 'npm',
    })
    for (const dependency of Object.keys(manifest.dependencies ?? {})) queue.push({ name: dependency, from: directory })
    for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
      if (manifest.peerDependenciesMeta?.[peer]?.optional === true) continue
      queue.push({ name: peer, from: directory })
    }
  }
  return [...found.values()]
}

/**
 * The first-party copyright notice (Apache-2.0 §4(d)).
 *
 * The project owns the work; the NOTICE carries the attribution for it, the
 * LICENSE file at the repository root carries the terms.
 */
export const FIRST_PARTY_NOTICE = 'Copyright 2026 The aifudogs Authors'

/** The vendored console fonts (D64): the families ship in the bundle, so they are named here even though no manifest describes them. */
const FONT_NOTICES: ReadonlyArray<{ readonly family: string; readonly weights: string; readonly text: string }> = [
  { family: 'Archivo', weights: '400–700 (variable)', text: 'Archivo-OFL.txt' },
  { family: 'Instrument Sans', weights: '400–600 (variable)', text: 'Instrument-Sans-OFL.txt' },
  { family: 'IBM Plex Mono', weights: '400, 500, 600', text: 'IBM-Plex-Mono-OFL.txt' },
]

/**
 * Generate the NOTICE body.
 * @returns the document.
 */
export function generateNotice(): string {
  const workspace = workspaceDirectories().map((directory) => {
    const manifest = manifestOf(directory)!
    return {
      name: manifest.name ?? directory,
      version: manifest.version ?? '0.0.0',
      license: manifest.license ?? 'Apache-2.0',
      origin: 'workspace',
    } satisfies Component
  })
  const vendored = vendoredDirectories().map((directory) => {
    const manifest = manifestOf(directory)!
    return {
      name: manifest.name ?? directory,
      version: manifest.version ?? '0.0.0',
      license: manifest.license ?? 'UNKNOWN',
      origin: `vendor/${directory.slice(join(root, 'vendor').length + 1)}`,
    } satisfies Component
  })
  const thirdParty = productionClosure().sort((left, right) => left.name.localeCompare(right.name))
  const workspaceNames = new Set(workspace.map(entry => entry.name))
  const vendoredNames = new Set(vendored.map(entry => entry.name))
  const external = thirdParty.filter(entry => !workspaceNames.has(entry.name) && !vendoredNames.has(entry.name))

  return [
    'aifudogs — NOTICE',
    '',
    FIRST_PARTY_NOTICE,
    '',
    'This product includes software developed by third parties.',
    'The list below is machine-generated by scripts/gen-notice.ts from the',
    'production dependency closure, the vendored tree, and the workspace',
    'package graph. Do not edit it by hand.',
    '',
    '## Workspace packages',
    '',
    ...workspace.map(entry => `- ${entry.name}@${entry.version} — ${entry.license}`),
    '',
    '## Vendored components',
    '',
    ...vendored.map(entry => `- ${entry.name}@${entry.version} — ${entry.license} (${entry.origin})`),
    '',
    '## Third-party components',
    '',
    ...external.map(entry => `- ${entry.name}@${entry.version} — ${entry.license}`),
    '',
    '## Vendored fonts',
    '',
    ...FONT_NOTICES.map(entry => `- ${entry.family}, ${entry.weights} — SIL Open Font License 1.1`),
    '',
    'The font licence texts ship in',
    'packages/console-app/public/fonts/ beside the WOFF2 files.',
    '',
    'The Apache-2.0 licence text for this project is in the LICENSE file at',
    'the repository root. Vendored component licence texts are in',
    'vendor/<name>/LICENSE for the vendored tree.',
    '',
  ].join('\n')
}

/** The CLI. */
function main(argv: readonly string[]): void {
  const path = join(root, 'NOTICE')
  const content = generateNotice()
  if (argv.includes('--check')) {
    if (!existsSync(path) || readFileSync(path, 'utf8') !== content) {
      console.error('✗ NOTICE is stale; run `pnpm run gen:notice`')
      process.exit(1)
    }
    console.log('✓ NOTICE is current')
    return
  }
  writeFileSync(path, content)
  console.log(`wrote ${path}`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2))
}
