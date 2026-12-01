// SPDX-License-Identifier: Apache-2.0
/**
 * The cross-package bundle-format equality gate.
 *
 * `GATEWAY_BUNDLE_FORMAT` has two code homes — the producer/validator in
 * `audit` and the consumer in `distribution` — and no package edge joins them,
 * so a one-sided bump would make the control plane sign envelopes the data
 * plane refuses whole. Each package's own test pins its own constant to `1`,
 * which is exactly why a fleet-wide refusal can ship with a green suite.
 *
 * This gate reads both declarations and the documented number and requires
 * them to be equal. It adds no package edge and changes no value: the constant
 * stays `1`.
 *
 * The compiled-policy format is a **different fact** (`POLICY_FORMAT_VERSION`
 * in `policy`), so it is checked against its own owner rather than against the
 * envelope format — the two numbers are allowed to move independently.
 *
 * Dependency-free: node:fs / node:path / node:url only, read-only, no writes.
 * Run from anywhere; paths are resolved against the repository root.
 *
 * Usage:
 *   node scripts/verify-bundle-format.ts
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The two code homes of the envelope format. */
export const FORMAT_SOURCES = [
  'packages/audit/src/gateway-bundle.ts',
  'packages/distribution/src/gateway-bundle.ts',
] as const

/** The doc anchors that restate the envelope format number. */
export interface DocAnchor {
  /** repo-relative path */
  readonly file: string
  /** what the anchor states, for the failure message */
  readonly what: string
  /** the source of the number; the capture group holds it */
  readonly pattern: RegExp
}

/**
 * The documented envelope format numbers.
 *
 * `docs/architecture.md` states the envelope number in prose
 * (`formatVersion: 1`) and names the constant itself. Every match of the
 * pattern must carry the code's number, and at least one match must exist — a
 * doc that dropped the claim entirely is a stale claim too.
 */
export const FORMAT_DOC_ANCHORS: readonly DocAnchor[] = [
  {
    file: 'docs/architecture.md',
    what: 'the signed GatewayConfigBundle format version',
    pattern: /`formatVersion: (\d+)`/g,
  },
  {
    file: 'docs/architecture.md',
    what: 'the GATEWAY_BUNDLE_FORMAT constant',
    pattern: /GATEWAY_BUNDLE_FORMAT = (\d+)/g,
  },
]

/** The compiled-policy format owner — a different fact from the envelope. */
export const POLICY_FORMAT_SOURCE = 'packages/policy/src/compile.ts'

/**
 * The compiled-policy format anchor.
 *
 * `docs/architecture.md` also says "compiled policy is format 1". That is
 * `POLICY_FORMAT_VERSION`, not `GATEWAY_BUNDLE_FORMAT`, so it is checked
 * against its own owner.
 */
export const POLICY_FORMAT_DOC_ANCHOR: DocAnchor = {
  file: 'docs/architecture.md',
  what: 'the compiled-policy format version',
  pattern: /compiled policy is format (\d+)/g,
}

/** Read one file from an in-memory tree. */
function read(files: ReadonlyMap<string, string>, file: string): string | null {
  if (files.has(file)) return files.get(file) ?? null
  const absolute = join(root, file)
  if (!existsSync(absolute)) return null
  return readFileSync(absolute, 'utf8')
}

/**
 * Read a numeric `const` declaration out of a TypeScript source.
 *
 * The declaration is matched by name and anchored to `= <number>`, so a
 * mention of the name in a comment or a doc string cannot satisfy it.
 * @param source - the file text.
 * @param name - the exported constant's name.
 * @returns the number, or `null` when the declaration is missing or is not a
 *   plain numeric literal.
 */
export function parseNumericConstant(source: string, name: string): number | null {
  // The declaration must start its own line, so a mention inside a comment
  // (`// export const FOO = 1`) cannot satisfy it.
  const pattern = new RegExp(
    `^\\s*export\\s+const\\s+${name}\\s*(?::[^=]+)?=\\s*(-?\\d+)\\b`,
    'm',
  )
  const match = pattern.exec(source)
  if (match === null) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) ? value : null
}

/** Every number an anchor's pattern finds in a text. */
export function anchorNumbers(text: string, pattern: RegExp): number[] {
  const found: number[] = []
  const scanner = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  let match = scanner.exec(text)
  while (match !== null) {
    const value = Number(match[1])
    if (Number.isSafeInteger(value)) found.push(value)
    match = scanner.exec(text)
  }
  return found
}

export interface BundleFormatResult {
  /** Every problem found; empty means the gate holds. */
  readonly problems: string[]
  /** The envelope format the code declares, when every source agreed. */
  readonly value: number | null
  /** How many anchors were checked. */
  readonly anchors: number
}

/**
 * Check the envelope format across the two code homes and the doc anchors.
 *
 * Everything is derived from the supplied files, so a spec can feed drifted
 * sources through it and prove it fails (a gate nobody has seen fail may be a no-op).
 * @param files - repo-relative path to file text; missing files are read from
 *   disk so the gate can run from the repository.
 * @returns the problems and the agreed value.
 */
export function checkBundleFormat(files: ReadonlyMap<string, string>): BundleFormatResult {
  const problems: string[] = []
  const values = new Map<string, number>()

  for (const file of FORMAT_SOURCES) {
    const source = read(files, file)
    if (source === null) {
      problems.push(`${file}: missing — the envelope format has no home`)
      continue
    }
    const value = parseNumericConstant(source, 'GATEWAY_BUNDLE_FORMAT')
    if (value === null) {
      problems.push(`${file}: no numeric GATEWAY_BUNDLE_FORMAT declaration`)
      continue
    }
    values.set(file, value)
  }

  let agreed: number | null = null
  if (values.size === FORMAT_SOURCES.length) {
    const distinct = new Set(values.values())
    if (distinct.size > 1) {
      const detail = [...values.entries()].map(([file, value]) => `${file}: ${String(value)}`).join(', ')
      problems.push(`the envelope format is not equal across its homes — ${detail}`)
    } else {
      agreed = [...distinct][0] ?? null
    }
  }

  let anchors = 0
  for (const anchor of FORMAT_DOC_ANCHORS) {
    anchors += 1
    const text = read(files, anchor.file)
    if (text === null) {
      problems.push(`${anchor.file}: missing — ${anchor.what} has no doc anchor`)
      continue
    }
    const numbers = anchorNumbers(text, anchor.pattern)
    if (numbers.length === 0) {
      problems.push(`${anchor.file}: no anchor for ${anchor.what} — the doc no longer states the number`)
      continue
    }
    for (const number of numbers) {
      if (agreed !== null && number !== agreed) {
        problems.push(
          `${anchor.file}: ${anchor.what} is documented as ${String(number)}, but the code reads ${String(agreed)}`,
        )
      }
    }
  }

  // The compiled policy carries its own version; it is not the envelope format.
  const policySource = read(files, POLICY_FORMAT_SOURCE)
  if (policySource === null) {
    problems.push(`${POLICY_FORMAT_SOURCE}: missing — the compiled-policy format has no home`)
  } else {
    const policyValue = parseNumericConstant(policySource, 'POLICY_FORMAT_VERSION')
    if (policyValue === null) {
      problems.push(`${POLICY_FORMAT_SOURCE}: no numeric POLICY_FORMAT_VERSION declaration`)
    } else {
      const text = read(files, POLICY_FORMAT_DOC_ANCHOR.file)
      if (text === null) {
        problems.push(`${POLICY_FORMAT_DOC_ANCHOR.file}: missing — ${POLICY_FORMAT_DOC_ANCHOR.what} has no doc anchor`)
      } else {
        const numbers = anchorNumbers(text, POLICY_FORMAT_DOC_ANCHOR.pattern)
        if (numbers.length === 0) {
          problems.push(
            `${POLICY_FORMAT_DOC_ANCHOR.file}: no anchor for ${POLICY_FORMAT_DOC_ANCHOR.what} — the doc no longer states the number`,
          )
        }
        for (const number of numbers) {
          if (number !== policyValue) {
            problems.push(
              `${POLICY_FORMAT_DOC_ANCHOR.file}: ${POLICY_FORMAT_DOC_ANCHOR.what} is documented as ${String(number)}, but the code reads ${String(policyValue)}`,
            )
          }
        }
      }
    }
  }

  return { problems, value: agreed, anchors }
}

function main(): void {
  const result = checkBundleFormat(new Map())
  for (const problem of result.problems) console.error(`  - ${problem}`)
  if (result.problems.length > 0) {
    console.error(`✗ the bundle format gate failed (${String(result.problems.length)} problem(s)):`)
    process.exit(1)
  }
  console.log(
    `✓ the bundle format gate holds: audit, distribution and the docs all read format ${String(result.value)} (${String(result.anchors)} doc anchors)`,
  )
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
