// SPDX-License-Identifier: Apache-2.0
/**
 * The three test lanes. This module is the single source of truth
 * shared by `vitest.config.ts` and the two lane gates, so the config cannot
 * quietly disagree with what the gates believe they are checking.
 *
 * Pure and dependency-free apart from `node:fs`: the drift gate feeds crafted
 * sources through these helpers to prove it fails (a gate nobody has seen fail may be a no-op).
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The carrier register, beside `manifest.tsv` and `quarantine.tsv`. */
export const REGISTER_PATH = 'tests/isolation.tsv'
export const REGISTER_HEADER = 'file\tpattern\treason'

/** Specs that run in the de-isolated `unit` lane, except registered carriers. */
export const UNIT_INCLUDES = [
  'packages/*/tests/**/*.spec.ts',
  'packages/*/tests/**/*.spec.tsx',
  'scripts/**/*.spec.ts',
  'tests/perf/**/*.spec.ts',
] as const

/** Specs that always run isolated, in their own forks pool. */
export const INTEGRATION_INCLUDES = ['tests/integration/**/*.spec.ts'] as const

export const ALL_INCLUDES: readonly string[] = [...UNIT_INCLUDES, ...INTEGRATION_INCLUDES]

/** Project names are load-bearing: BaseSequencer.sort orders by name. */
export const PROJECT_NAMES = ['carriers', 'integration', 'unit'] as const

/**
 * Source fingerprints that make a spec unsafe in a shared module registry.
 * A hit means `vi.mock` factories are silently ignored, `process.env` writes
 * leak into the next file, or fake timers outlive their test — none of which
 * raise an error. Deliberately broad: a false positive costs one isolated
 * file, a false negative costs a test that passes without testing anything.
 */
export interface CarrierPattern {
  readonly name: string
  readonly regex: RegExp
}

export const CARRIER_PATTERNS: readonly CarrierPattern[] = [
  { name: 'vi.mock', regex: /\bvi\.\s*mock\s*\(/ },
  { name: 'vi.doMock', regex: /\bvi\.\s*doMock\s*\(/ },
  { name: 'vi.unmock', regex: /\bvi\.\s*unmock\s*\(/ },
  { name: 'vi.doUnmock', regex: /\bvi\.\s*doUnmock\s*\(/ },
  { name: 'vi.spyOn', regex: /\bvi\.\s*spyOn\s*\(/ },
  { name: 'vi.stubEnv', regex: /\bvi\.\s*stubEnv\s*\(/ },
  { name: 'vi.stubGlobal', regex: /\bvi\.\s*stubGlobal\s*\(/ },
  { name: 'vi.useFakeTimers', regex: /\bvi\.\s*useFakeTimers\s*\(/ },
  { name: 'vi.restoreAllMocks', regex: /\bvi\.\s*restoreAllMocks\s*\(/ },
  { name: 'vi.resetModules', regex: /\bvi\.\s*resetModules\s*\(/ },
  { name: 'env.write', regex: /process\.env\.[A-Za-z_][A-Za-z0-9_]*\s*=(?!=)/ },
  { name: 'env.delete', regex: /delete\s+process\.env\.[A-Za-z_][A-Za-z0-9_]*/ },
]

/** One row of `tests/isolation.tsv`. */
export interface RegisterRow {
  readonly file: string
  readonly pattern: string
  readonly reason: string
  /** 1-based line in the TSV, for diagnostics. */
  readonly line: number
}

/** A structural failure in the register. */
export interface RegisterFailure {
  readonly code:
    | 'badHeader'
    | 'badRow'
    | 'duplicate'
    | 'badPattern'
    | 'manualWithoutReason'
  readonly message: string
}

/** Parse the TSV, reporting structural problems without touching the disk. */
export function parseRegister(text: string): { rows: RegisterRow[]; failures: RegisterFailure[] } {
  const rows: RegisterRow[] = []
  const failures: RegisterFailure[] = []
  let headerSeen = false
  let line = 0
  for (const raw of text.split('\n')) {
    line += 1
    // Only strip CR: trimEnd() would eat the trailing tab of an empty reason
    // cell and turn a `manual` row into a bad-row failure.
    const textLine = raw.replace(/\r$/, '')
    if (textLine.trim() === '' || textLine.startsWith('#')) continue
    if (!headerSeen) {
      if (textLine !== REGISTER_HEADER) {
        failures.push({ code: 'badHeader', message: `line ${line}: header must be ${REGISTER_HEADER.replaceAll('\t', '|')}` })
      }
      headerSeen = true
      continue
    }
    const cells = textLine.split('\t')
    if (cells.length !== 3) {
      failures.push({ code: 'badRow', message: `line ${line}: expected 3 tab-separated cells, got ${cells.length}` })
      continue
    }
    const [file, pattern, reason] = cells
    if (file === '' || pattern === '') {
      failures.push({ code: 'badRow', message: `line ${line}: file and pattern are required` })
      continue
    }
    if (pattern !== 'manual' && !CARRIER_PATTERNS.some(candidate => candidate.name === pattern)) {
      failures.push({ code: 'badPattern', message: `line ${line}: unknown pattern "${pattern}"` })
    }
    if (pattern === 'manual' && reason === '') {
      failures.push({ code: 'manualWithoutReason', message: `line ${line}: a manual row needs a reason` })
    }
    rows.push({ file, pattern, reason, line })
  }
  if (!headerSeen) failures.push({ code: 'badHeader', message: 'the register is empty or has no header row' })
  const seen = new Set<string>()
  for (const row of rows) {
    if (seen.has(row.file)) failures.push({ code: 'duplicate', message: `line ${row.line}: ${row.file} appears more than once` })
    seen.add(row.file)
  }
  return { rows, failures }
}

/** Read the register from disk; the config fails loudly when it is missing. */
export function readRegister(root: string): RegisterRow[] {
  const path = join(root, REGISTER_PATH)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new Error(`${REGISTER_PATH} is missing — vitest.config.ts cannot build the carrier lane without it`)
  }
  const { rows, failures } = parseRegister(text)
  if (failures.length > 0) {
    throw new Error(`${REGISTER_PATH}: ${failures.map(failure => failure.message).join('; ')}`)
  }
  return rows
}

/** Glob → anchored regex. `**` spans directories, `*` does not. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const source = escaped
    .replace(/\*\*\//g, '@@GLOBSTAR@@')
    .replace(/\*\*/g, '.*')
    .replace(/\?/g, '[^/]')
    .replace(/\*/g, '[^/]*')
    .replace(/@@GLOBSTAR@@/g, '(?:.*/)?')
  return new RegExp(`^${source}$`)
}

const UNIT_GLOBS = UNIT_INCLUDES.map(globToRegExp)
const INTEGRATION_GLOBS = INTEGRATION_INCLUDES.map(globToRegExp)

/** Whether a repo-relative path belongs to the integration lane. */
export function isIntegrationFile(file: string): boolean {
  return INTEGRATION_GLOBS.some(glob => glob.test(file))
}

/** Whether a repo-relative path belongs to the non-integration scope. */
export function isUnitFile(file: string): boolean {
  return UNIT_GLOBS.some(glob => glob.test(file))
}

/** Spec files under the Vitest include globs, as repo-relative paths. */
export function specFiles(root: string): string[] {
  const found: string[] = []
  const skip = new Set(['node_modules', 'lib', 'dist', 'coverage', 'vendor', '.git', 'data'])
  const walk = (directory: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(join(root, directory))
    } catch {
      return
    }
    for (const entry of entries) {
      if (skip.has(entry)) continue
      const path = directory === '' ? entry : `${directory}/${entry}`
      if (statSync(join(root, path)).isDirectory()) {
        walk(path)
        continue
      }
      if (!/\.spec\.tsx?$/.test(entry)) continue
      if (ALL_INCLUDES.some(glob => globToRegExp(glob).test(path))) found.push(path)
    }
  }
  walk('')
  return found.sort()
}

/**
 * Re-derive the carrier set from source. Only the non-integration scope is
 * considered: integration specs are already isolated in their own lane.
 */
export function deriveCarriers(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const [file, content] of sources) {
    if (!isUnitFile(file)) continue
    const matched = CARRIER_PATTERNS.filter(pattern => pattern.regex.test(content)).map(pattern => pattern.name)
    if (matched.length > 0) found.set(file, matched)
  }
  return found
}

/** A lane-claim or register-drift failure. */
export interface IsolationFailure {
  readonly code:
    | 'unregisteredCarrier'
    | 'staleRow'
    | 'integrationRow'
    | 'patternMismatch'
    | 'unclaimedFile'
  readonly message: string
}

/**
 * The full check: derived carriers are registered, rows are live and honest,
 * and every spec on disk is claimed by exactly one lane.
 */
export function checkIsolation(
  rows: readonly RegisterRow[],
  sources: ReadonlyMap<string, string>,
  files: readonly string[],
): IsolationFailure[] {
  const failures: IsolationFailure[] = []
  const registered = new Map(rows.map(row => [row.file, row]))
  const derived = deriveCarriers(sources)
  const onDisk = new Set(files)

  for (const [file, patterns] of derived) {
    if (!registered.has(file)) {
      failures.push({ code: 'unregisteredCarrier', message: `${file}: ${patterns.join(', ')} needs isolation but has no row in ${REGISTER_PATH}` })
    }
  }
  for (const row of rows) {
    if (!onDisk.has(row.file)) {
      failures.push({ code: 'staleRow', message: `${row.file} (line ${row.line}): no such spec under the Vitest include globs` })
      continue
    }
    if (isIntegrationFile(row.file)) {
      failures.push({ code: 'integrationRow', message: `${row.file} (line ${row.line}): already isolated in the integration lane — remove the row` })
      continue
    }
    if (row.pattern !== 'manual') {
      const fingerprint = CARRIER_PATTERNS.find(pattern => pattern.name === row.pattern)
      const content = sources.get(row.file) ?? ''
      if (fingerprint !== undefined && !fingerprint.regex.test(content)) {
        failures.push({ code: 'patternMismatch', message: `${row.file} (line ${row.line}): no ${row.pattern} fingerprint remains — drop or correct the row` })
      }
    }
  }
  for (const file of files) {
    if (isIntegrationFile(file)) continue
    if (isUnitFile(file)) continue
    failures.push({ code: 'unclaimedFile', message: `${file}: not under any lane include glob — the file would never run` })
  }
  return failures
}

/** The carrier file list the config needs, in register order. */
export function carrierFiles(rows: readonly RegisterRow[]): string[] {
  return rows.map(row => row.file)
}
