// SPDX-License-Identifier: Apache-2.0
/**
 * The repository-hygiene gate.
 *
 * A repository is more than its code. It is the licence it ships under, the
 * route for reporting a vulnerability, the people who review a change, the
 * automation that keeps the dependencies current, and the rules that say what
 * a commit looks like. Each of those is a file, and each file can go missing
 * without anything else noticing — until a user tries to report a
 * vulnerability, or a downstream consumer goes looking for the licence.
 *
 * This gate asserts the presence and the internal agreement of those files.
 * It is deliberately shallow: it checks that the files exist, that they say
 * the things they must say, and that they agree with each other. It does not
 * judge the prose, and it does not chase facts that change with the
 * organisation — the CODEOWNERS handles and the canonical repository URL are
 * owned by the maintainer, not by a gate.
 *
 * Two rules keep the gate honest:
 *
 *   - A fact that can be asked of the tool that owns it is **probed**, not
 *     parsed. The ignore rules are asked of git itself, so the gate proves
 *     the behaviour of `.gitignore` rather than the spelling of it.
 *   - A fact that lives outside the file tree (the local `core.hooksPath`) is
 *     only a violation when it is **wrong**, never when it is absent. A fresh
 *     clone has no local git config, and the gate must pass there.
 *
 * The gate proofs live in `scripts/verify-repo-hygiene.spec.ts`: the shipped
 * tree must pass, and a synthetic violation must fail (the gate self-check —
 * a gate nobody has seen fail may be a no-op).
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The SPDX identifier the project ships under. */
const SPDX = 'Apache-2.0'

/** The files the gate reads, by repository-relative path. */
export const REQUIRED_FILES: readonly string[] = [
  'LICENSE',
  'NOTICE',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  '.gitattributes',
  '.editorconfig',
  '.gitignore',
  'Dockerfile',
  'scripts/build-standalone.ts',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  '.github/pull_request_template.md',
  '.github/dependabot.yml',
  '.github/release.yml',
  '.github/CODEOWNERS',
]

/** The paths `.gitignore` must ignore. */
export const IGNORE_PROBES: readonly string[] = [
  '.env',
  'config/local/registry-signing.pem',
  'secret.key',
  'store.p12',
  'keystore.jks',
]

/**
 * The facts the gate checks, gathered from the tree and from git.
 *
 * The checker is a pure function of these facts, so a proof can hand it a
 * synthetic tree and assert the failure without touching the disk.
 */
export interface RepoFacts {
  /** The text of each file the gate reads, keyed by repository-relative path. */
  readonly files: ReadonlyMap<string, string>
  /** `package.json`'s `license` field. */
  readonly packageLicence: string
  /** `package.json`'s `version` field. */
  readonly packageVersion: string
  /** Whether git reports each probe path as ignored. */
  readonly ignored: ReadonlyMap<string, boolean>
  /** The local `core.hooksPath`, or null when it is unset. */
  readonly hooksPath: string | null
  /** Which vendored directories carry their own `LICENSE`. */
  readonly vendorLicences: ReadonlyMap<string, boolean>
  /** False when the gate runs outside a git repository. */
  readonly gitAvailable: boolean
}

/** Escape a string for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Ask git which of the probe paths the ignore rules cover.
 *
 * The gate asks git rather than reading `.gitignore`, because the question
 * that matters is "would this file be committed", and git owns that answer.
 */
function probeIgnored(base: string, probes: readonly string[]): { ignored: Map<string, boolean>; available: boolean } {
  const ignored = new Map<string, boolean>()
  for (const probe of probes) ignored.set(probe, false)
  const run = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], {
    cwd: base,
    input: `${probes.join('\n')}\n`,
    encoding: 'utf8',
  })
  // Status 0 means at least one path matched, 1 means none did. Anything else
  // means git could not answer — most often that this is not a repository.
  if (run.error !== undefined || run.status === null || (run.status !== 0 && run.status !== 1)) {
    return { ignored, available: false }
  }
  const matched = new Set(
    (run.stdout ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== ''),
  )
  for (const probe of probes) ignored.set(probe, matched.has(probe))
  return { ignored, available: true }
}

/** Read the local `core.hooksPath`, or null when it is unset. */
function readHooksPath(base: string): string | null {
  const run = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd: base,
    encoding: 'utf8',
  })
  if (run.error !== undefined || run.status !== 0) return null
  const value = (run.stdout ?? '').trim()
  return value === '' ? null : value
}

/** Gather the facts from a tree on disk. */
export function collectFacts(base: string = root): RepoFacts {
  const files = new Map<string, string>()
  for (const path of REQUIRED_FILES) {
    const full = join(base, path)
    if (existsSync(full)) files.set(path, readFileSync(full, 'utf8'))
  }

  let packageLicence = ''
  let packageVersion = ''
  const manifestPath = join(base, 'package.json')
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        license?: string
        version?: string
      }
      packageLicence = manifest.license ?? ''
      packageVersion = manifest.version ?? ''
    } catch {
      // A manifest that does not parse is a finding in itself; the licence and
      // version stay empty and the checks below report the disagreement.
    }
  }

  const vendorLicences = new Map<string, boolean>()
  const vendorRoot = join(base, 'vendor')
  if (existsSync(vendorRoot)) {
    for (const entry of readdirSync(vendorRoot)) {
      vendorLicences.set(entry, existsSync(join(vendorRoot, entry, 'LICENSE')))
    }
  }

  const { ignored, available } = probeIgnored(base, IGNORE_PROBES)

  return {
    files,
    packageLicence,
    packageVersion,
    ignored,
    hooksPath: readHooksPath(base),
    vendorLicences,
    gitAvailable: available,
  }
}

/**
 * Apply the hygiene contract to a set of facts.
 *
 * Pure, so a proof can feed it a synthetic tree and assert that each
 * violation is reported.
 */
export function checkRepositoryHygiene(facts: RepoFacts): string[] {
  const violations: string[] = []
  const file = (path: string): string | undefined => facts.files.get(path)

  // --- A1: the licence -----------------------------------------------------
  const licence = file('LICENSE')
  if (licence === undefined) {
    violations.push('LICENSE is missing at the repository root')
  } else {
    if (!licence.includes('Apache License') || !licence.includes('Version 2.0, January 2004')) {
      violations.push('LICENSE does not carry the Apache-2.0 text')
    }
    const marker = licence.match(/SPDX-License-Identifier:\s*(\S+)/)
    if (marker === null) {
      violations.push('LICENSE carries no SPDX-License-Identifier marker')
    } else if (marker[1]!.toLowerCase() !== SPDX.toLowerCase()) {
      violations.push(`LICENSE's SPDX identifier is "${marker[1]}", not "${SPDX}"`)
    }
    if (facts.packageLicence !== '' && facts.packageLicence.toLowerCase() !== SPDX.toLowerCase()) {
      violations.push(`package.json's licence is "${facts.packageLicence}", not "${SPDX}"`)
    }
  }

  // --- A2: the notice ------------------------------------------------------
  const notice = file('NOTICE')
  if (notice === undefined) {
    violations.push('NOTICE is missing')
  } else {
    if (!/\bLICENSE\b/.test(notice)) {
      violations.push('NOTICE names no licence file')
    }
    for (const match of notice.matchAll(/^- \S+@\S+ — .+ \(vendor\/([^)]+)\)$/gm)) {
      const directory = match[1]!
      if (facts.vendorLicences.get(directory) !== true) {
        violations.push(`NOTICE lists vendor/${directory}, but vendor/${directory}/LICENSE is missing`)
      }
    }
  }

  // --- A4: the security policy --------------------------------------------
  const security = file('SECURITY.md')
  if (security === undefined) {
    violations.push('SECURITY.md is missing')
  } else {
    if (!/security\/advisories\/new/.test(security)) {
      violations.push('SECURITY.md names no private disclosure route')
    }
    if (!/^#{2,3}\s*Supported versions/im.test(security)) {
      violations.push('SECURITY.md has no supported-versions section')
    }
    if (facts.packageVersion !== '' && !new RegExp(`\\b${escapeRegExp(facts.packageVersion)}\\b`).test(security)) {
      violations.push(`SECURITY.md does not mention the current version ${facts.packageVersion}`)
    }
  }

  // --- A5: the code of conduct --------------------------------------------
  const conduct = file('CODE_OF_CONDUCT.md')
  if (conduct === undefined) {
    violations.push('CODE_OF_CONDUCT.md is missing')
  } else if (!conduct.includes('Contributor Covenant')) {
    violations.push('CODE_OF_CONDUCT.md does not name the Contributor Covenant')
  }

  // --- C: the human hand-off ----------------------------------------------
  const contributing = file('CONTRIBUTING.md')
  if (contributing === undefined) {
    violations.push('CONTRIBUTING.md is missing')
  } else {
    if (!contributing.includes('pnpm install')) {
      violations.push('CONTRIBUTING.md does not name the install command')
    }
    if (!contributing.includes('verify:all')) {
      violations.push('CONTRIBUTING.md does not name the gate chain')
    }
  }

  // --- B2: the changelog ---------------------------------------------------
  const changelog = file('CHANGELOG.md')
  if (changelog === undefined) {
    violations.push('CHANGELOG.md is missing')
  } else if (facts.packageVersion !== '') {
    const entry = new RegExp(`^## \\[${escapeRegExp(facts.packageVersion)}\\]`, 'm')
    if (!entry.test(changelog)) {
      violations.push(`CHANGELOG.md has no entry for the current version ${facts.packageVersion}`)
    }
  }

  // --- B3: the git configuration ------------------------------------------
  const attributes = file('.gitattributes')
  if (attributes === undefined) {
    violations.push('.gitattributes is missing')
  } else {
    if (!/\beol=lf\b/.test(attributes)) {
      violations.push('.gitattributes declares no eol=lf rule')
    }
    if (!/^\s*\*\.woff2\s+binary\s*$/m.test(attributes)) {
      violations.push('.gitattributes does not mark *.woff2 binary')
    }
    if (!/^vendor\/\*\*.*linguist-vendored/m.test(attributes)) {
      violations.push('.gitattributes does not mark vendor/ linguist-vendored')
    }
  }

  const editorconfig = file('.editorconfig')
  if (editorconfig === undefined) {
    violations.push('.editorconfig is missing')
  } else if (!/^root\s*=\s*true\s*$/m.test(editorconfig)) {
    violations.push('.editorconfig does not set root = true')
  }

  // --- B5: the ignore rules, probed rather than parsed --------------------
  if (facts.gitAvailable) {
    for (const probe of IGNORE_PROBES) {
      if (facts.ignored.get(probe) !== true) {
        violations.push(`.gitignore does not ignore ${probe}`)
      }
    }
  }

  // --- B4: the hooks path --------------------------------------------------
  // An unset path is a fresh clone with no local git config — not a defect.
  // An absolute path is a defect: it works on one machine and on no other.
  if (facts.hooksPath !== null && facts.hooksPath.startsWith('/')) {
    violations.push(`core.hooksPath is the absolute path "${facts.hooksPath}" — it must be relative, so a fresh clone activates the committed hooks`)
  }

  // --- A3: the licence travels with the artefacts -------------------------
  const dockerfile = file('Dockerfile')
  if (dockerfile === undefined) {
    violations.push('Dockerfile is missing')
  } else {
    const runtimeStart = dockerfile.lastIndexOf('\nFROM ')
    const runtime = runtimeStart === -1 ? dockerfile : dockerfile.slice(runtimeStart)
    if (!/\bLICENSE\b/.test(runtime)) {
      violations.push('the Dockerfile runtime stage does not copy LICENSE')
    }
    if (!/\bNOTICE\b/.test(runtime)) {
      violations.push('the Dockerfile runtime stage does not copy NOTICE')
    }
  }

  const standalone = file('scripts/build-standalone.ts')
  if (standalone === undefined) {
    violations.push('scripts/build-standalone.ts is missing')
  } else {
    if (!/\bLICENSE\b/.test(standalone)) {
      violations.push('the standalone bundle does not ship LICENSE')
    }
    if (!/\bNOTICE\b/.test(standalone)) {
      violations.push('the standalone bundle does not ship NOTICE')
    }
  }

  // --- C: the GitHub platform files ---------------------------------------
  for (const path of REQUIRED_FILES) {
    if (path.startsWith('.github/') && !facts.files.has(path)) {
      violations.push(`${path} is missing`)
    }
  }

  return violations
}

function main(): void {
  const facts = collectFacts()
  const violations = checkRepositoryHygiene(facts)

  if (violations.length > 0) {
    console.error('✗ the repository hygiene gate failed:')
    for (const violation of violations) console.error(`  ${violation}`)
    process.exit(1)
  }

  console.log(`✓ the repository is hygienic: ${REQUIRED_FILES.length} file(s), the ignore rules, and the hooks path all agree.`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
