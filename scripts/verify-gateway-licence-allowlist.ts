// SPDX-License-Identifier: Apache-2.0
/**
 * The licence allowlist gate.
 *
 * The project's licence boundary is Apache-2.0 (architecture principle AP5).
 * Every dependency that ships must be on the allowlist — transitively as well
 * as directly. Unlicense, BSL/MSCL, AGPL, SSPL, GPL and proprietary licences
 * are denied.
 *
 * The gate walks the **production closure**: the runtime dependencies of the
 * workspace packages and everything they pull in. The development toolchain
 * (the test runner, the bundler) is not distributed and is not part of the
 * shipped artefact, so it is not gated here — the harness's own licence gate
 * covers the toolchain.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The licences the Apache-2.0 boundary accepts. */
const ALLOWED = new Set([
  'apache-2.0',
  'mit',
  'bsd-2-clause',
  'bsd-3-clause',
  'isc',
  'postgresql',
  'apache-2.0-with-llvm-exception',
  '0bsd',
  'cc0-1.0',
  'python-2.0',
  // The console's three vendored font families (D64). A font's licences are
  // files beside it, not a package manifest, so the closure walk below cannot
  // see them; FONTS is checked separately.
  'ofl-1.1',
])

/** The vendored console fonts: each woff2, and the text that licenses it. */
const FONT_DIRECTORY = join(root, 'packages/console-app/public/fonts')
const FONTS: ReadonlyArray<{
  readonly family: string
  readonly licence: string
  readonly text: string
  readonly files: readonly string[]
}> = [
  { family: 'Archivo', licence: 'SIL Open Font License 1.1', text: 'Archivo-OFL.txt', files: ['archivo-latin.woff2'] },
  { family: 'Instrument Sans', licence: 'SIL Open Font License 1.1', text: 'Instrument-Sans-OFL.txt', files: ['instrument-sans-latin.woff2'] },
  {
    family: 'IBM Plex Mono',
    licence: 'SIL Open Font License 1.1',
    text: 'IBM-Plex-Mono-OFL.txt',
    files: ['ibm-plex-mono-400-latin.woff2', 'ibm-plex-mono-500-latin.woff2', 'ibm-plex-mono-600-latin.woff2'],
  },
]

/** The licences the boundary denies, whatever a package claims. */
const DENIED = [
  { pattern: /agpl/i, reason: 'AGPL' },
  { pattern: /sspl/i, reason: 'SSPL' },
  { pattern: /unlicense/i, reason: 'Unlicense' },
  { pattern: /\bbsl\b|busl|source-available/i, reason: 'BSL / source-available' },
  { pattern: /\bgpl\b/i, reason: 'GPL' },
  { pattern: /eupl|osl|artistic/i, reason: 'weak copyleft' },
  { pattern: /proprietary|commercial/i, reason: 'proprietary' },
]

/** The workspace's own packages, and the vendored tree, are declared elsewhere. */
const IGNORED = new Set(['@aifudogs/gateway-core', '@aifudogs/gateway-plugin'])

interface PackageInfo {
  name: string
  version: string
  licence: string
  dependencies: Record<string, string>
  peers: Record<string, string>
  optionalPeers: string[]
}

/** The part of a package the allowlist decision depends on. */
export interface LicenceSubject {
  readonly name: string
  readonly version: string
  readonly licence: string
}

/** Read a package manifest, if it is there. */
function readManifest(dir: string): PackageInfo | null {
  const path = join(dir, 'package.json')
  if (!existsSync(path)) return null
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      name?: string
      version?: string
      license?: string | { type?: string }
      licences?: Array<{ type?: string }>
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    const licence = typeof manifest.license === 'string'
      ? manifest.license
      : manifest.license?.type ?? manifest.licences?.[0]?.type ?? 'UNKNOWN'
    const peers = manifest.peerDependencies ?? {}
    const optionalPeers = Object.keys(peers).filter(
      peer => manifest.peerDependenciesMeta?.[peer]?.optional === true,
    )
    return {
      name: manifest.name ?? dir,
      version: manifest.version ?? '0.0.0',
      licence,
      dependencies: manifest.dependencies ?? {},
      peers,
      optionalPeers,
    }
  } catch {
    return null
  }
}

/**
 * Resolve a package by name from a directory, following Node's resolution
 * order: the directory's own `node_modules`, then the workspace root.
 */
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

/** The production closure, walked from the workspace packages. */
export function productionClosure(): PackageInfo[] {
  const found = new Map<string, PackageInfo>()
  const queue: Array<{ name: string; from: string }> = []

  for (const entry of readdirSync(join(root, 'packages'))) {
    const dir = join(root, 'packages', entry)
    const manifest = readManifest(dir)
    if (!manifest) continue
    for (const dependency of Object.keys(manifest.dependencies)) {
      queue.push({ name: dependency, from: dir })
    }
  }

  while (queue.length > 0) {
    const item = queue.shift()!
    if (found.has(item.name)) continue
    const dir = resolvePackage(item.name, item.from)
    if (!dir) continue
    const manifest = readManifest(dir)
    if (!manifest) continue
    found.set(item.name, manifest)
    for (const dependency of Object.keys(manifest.dependencies)) {
      queue.push({ name: dependency, from: dir })
    }
    // A required peer is a runtime requirement, so it is part of the closure.
    for (const peer of Object.keys(manifest.peers)) {
      if (!manifest.optionalPeers.includes(peer)) queue.push({ name: peer, from: dir })
    }
  }

  return [...found.values()]
}

/** The SPDX tokens of a licence expression. */
function tokens(licence: string): string[] {
  return licence
    .split(/\s+(?:OR|AND|WITH)\s+|\(|\)/)
    .map(token => token.trim().toLowerCase())
    .filter(token => token.length > 0)
}

/**
 * Apply the Apache-2.0 boundary to a production closure. Pure so the gate proof
 * can feed a synthetic closure — including a transitively reached AGPL package
 * — and assert the failure without spawning the gate.
 */
export function checkLicenceBoundary(subjects: readonly LicenceSubject[]): string[] {
  const violations: string[] = []
  for (const info of subjects) {
    if (IGNORED.has(info.name)) continue
    const expression = info.licence
    for (const denied of DENIED) {
      if (denied.pattern.test(expression)) {
        violations.push(`${info.name}@${info.version} — ${denied.reason} (${expression})`)
        break
      }
    }
    const parts = tokens(expression)
    if (parts.length === 0 || parts.every(part => part === 'unknown')) {
      violations.push(`${info.name}@${info.version} — no declared licence`)
      continue
    }
    if (!parts.some(part => ALLOWED.has(part))) {
      violations.push(`${info.name}@${info.version} — licence "${expression}" is not on the allowlist`)
    }
  }
  return violations
}

function main(): void {
  const packages = productionClosure()
  const violations = checkLicenceBoundary(packages)

  // The vendored fonts ship in the console bundle, so their licences are part of
  // the same boundary. Every woff2 must be declared, and every declared family
  // must carry its OFL text — a font with no text is a font with no licence.
  const declaredFonts = new Set(FONTS.flatMap(font => font.files))
  for (const font of FONTS) {
    const text = join(FONT_DIRECTORY, font.text)
    if (!existsSync(text)) {
      violations.push(`${font.family} — the licence text ${font.text} is missing`)
    } else if (!readFileSync(text, 'utf8').includes('SIL OPEN FONT LICENSE Version 1.1')) {
      violations.push(`${font.family} — ${font.text} is not the SIL Open Font License 1.1`)
    }
    for (const file of font.files) {
      if (!existsSync(join(FONT_DIRECTORY, file))) violations.push(`${font.family} — the vendored file ${file} is missing`)
    }
  }
  if (existsSync(FONT_DIRECTORY)) {
    for (const entry of readdirSync(FONT_DIRECTORY).filter(file => file.endsWith('.woff2'))) {
      if (!declaredFonts.has(entry)) violations.push(`${entry} ships but no FONTS entry licenses it`)
    }
  }

  if (violations.length > 0) {
    console.error('✗ the licence boundary is broken:')
    for (const violation of violations) console.error(`  ${violation}`)
    process.exit(1)
  }

  console.log(`✓ the licence boundary holds for ${packages.length} package(s) in the production closure.`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
