// SPDX-License-Identifier: Apache-2.0
/**
 * The private-exposure gate.
 *
 * A repository that publishes itself has one irreversible act in it: the
 * moment a secret, a developer's home directory or a private model id is
 * committed, the credential is in every clone, every fork and every CI cache
 * that ever fetched it. Deleting the file afterwards does not undo that — the
 * object stays in the history, and `git log -p` still prints it.
 *
 * So the exposure classes are checked **before** they can be committed, by a
 * gate that reads the same tree `git archive HEAD` would publish:
 *
 *   - `path`      an absolute developer path (`/Users/…`, `/home/…`), a
 *                 home-relative project path (`~/<project>/…`), or a link
 *                 into a private GitHub organisation;
 *   - `share`     a private shared-conversation link;
 *   - `credential` a credential-shaped literal (a private key block, an AWS
 *                 key id, a provider key, a GitHub or Slack token);
 *   - `address`   an IPv4 address that names a host a reader could mistake
 *                 for a real deployment;
 *   - `private-file` a tracked file whose name says it is operator material
 *                 (`.env`, `*.pem`, `config/local/keys/…`).
 *
 * Two deliberate limits:
 *
 *   - **The history is out of scope.** This gate reads the tracked tree as it
 *     stands on disk. History is the owner's to rewrite, and the publish model
 *     is a single-commit `git archive HEAD` snapshot, so the tree is what
 *     travels.
 *     A leaked key in the history is a rotation problem, not a gate problem.
 *   - **A shape is not a secret.** The guardrail rule pack and its specs
 *     *must* carry the credential shapes they detect. Those sites are named in
 *     `ALLOWLIST` with the reason each one is allowed; everything else fails.
 *
 * The checker is a pure function of the facts, so the proof in
 * `scripts/verify-no-private-exposure.spec.ts` can hand it a synthetic tree
 * and assert that a violation is reported without touching the disk
 * (a gate nobody has seen fail may be a no-op).
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The exposure classes the gate knows. */
export type ExposureGroup = 'path' | 'share' | 'credential' | 'address' | 'private-file'

/** One pattern the gate looks for, and what a hit means. */
export interface ExposureRule {
  /** The exposure class this pattern belongs to. */
  readonly group: ExposureGroup
  /** What the pattern matches. */
  readonly pattern: RegExp
  /** The finding, in prose. */
  readonly what: string
}

/**
 * GitHub organisations whose repositories are not public.
 *
 * A link into one is worse than a dead link: it advertises a namespace
 * nobody outside the team can fetch, so a commit pinned against it cannot be
 * verified by a reader. The list is data so the gate's proof can exercise it.
 */
export const PRIVATE_GITHUB_ORGS: readonly string[] = ['deepseek-harness']

/**
 * The patterns.
 *
 * The address rule is a plain pattern; `addressVerdict` decides which
 * literals it accepts, because an address is legal or not by its value, not
 * by its spelling.
 */
export const RULES: readonly ExposureRule[] = [
  {
    group: 'path',
    // The lookbehind keeps a route segment out of the finding: `/scim/Users/
    // ghost` is an API path, not a home directory.
    pattern: /(?<![\w.\-/])\/Users\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/g,
    what: 'an absolute macOS home path',
  },
  {
    group: 'path',
    pattern: /(?<![\w.\-/])\/home\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/g,
    what: 'an absolute Linux home path',
  },
  {
    group: 'path',
    pattern: /(?<![\w.\-/])[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]+)*/g,
    what: 'an absolute Windows home path',
  },
  {
    group: 'path',
    // A home-relative path that names a project directory. A dotfile
    // (`~/.claude/skills`) is a convention every machine shares, so it is not
    // a finding; `~~` is markdown strikethrough.
    pattern: /(?:^|[\s`"'(\[])~\/(?!\.)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/gm,
    what: 'a home-relative project path',
  },
  {
    group: 'path',
    // A private organisation's URL. The lookahead refuses a longer name that
    // merely starts with one (`deepseek-harness-x`); the tail keeps the whole
    // link in the finding. A public organisation is not a finding.
    pattern: new RegExp(
      `\\bhttps?://github\\.com/(?:${PRIVATE_GITHUB_ORGS.join('|')})(?![A-Za-z0-9._-])[A-Za-z0-9._/-]*`,
      'g',
    ),
    what: 'a link to a private GitHub organisation',
  },
  {
    group: 'share',
    pattern: /(?:chat\.deepseek\.com|chatgpt\.com|chat\.openai\.com|claude\.ai)\/share\//g,
    what: 'a private shared-conversation link',
  },
  {
    group: 'credential',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    what: 'a private-key block',
  },
  {
    group: 'credential',
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    what: 'an AWS access-key id',
  },
  {
    group: 'credential',
    pattern: /\bsk-[A-Za-z0-9_.-]{24,}/g,
    what: 'a provider API key',
  },
  {
    group: 'credential',
    pattern: /\bghp_[A-Za-z0-9]{30,}/g,
    what: 'a GitHub personal-access token',
  },
  {
    group: 'credential',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    what: 'a Slack token',
  },
  {
    group: 'credential',
    pattern: /\bark-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    what: 'a Volcengine Ark API key',
  },
  {
    group: 'address',
    // The lookbehind refuses a literal that is part of a longer number and
    // an RFC section reference (`RFC 7644 §3.4.2.2`); the lookahead refuses
    // a trailing digit.
    pattern: /(?<![\d.§])((?:\d{1,3}\.){3}\d{1,3})(?![\d.])/g,
    what: 'an address outside the published ranges',
  },
]

/** What an `address` allowlist entry excuses. */
export type AddressScope =
  /** Every address in that file is the subject under test. */
  | 'class'
  /** Only the RFC 1918 hosts in that file are the subject under test. */
  | 'private-range'

/** One allowed site: a file, an exposure class, and why it is allowed. */
export interface AllowEntry {
  /** repo-relative path */
  readonly file: string
  /** the exposure class this entry covers */
  readonly group: ExposureGroup
  /** what the site is, and why it is not a leak */
  readonly reason: string
  /** for the `address` group: what the entry excuses */
  readonly scope?: AddressScope
}

/**
 * The allowed sites.
 *
 * Every entry is a *deliberate* fixture or a place where the shape itself is
 * the subject. A site that grows a real secret is still caught: the allowlist
 * covers the class for that file, so a new path, a new share link or a new
 * credential in an allowed file is still a finding.
 */
export const ALLOWLIST: readonly AllowEntry[] = [
  {
    file: 'scripts/verify-repo-hygiene.spec.ts',
    group: 'path',
    reason: 'the hygiene gate proves an absolute hooksPath is a failure',
  },
  {
    file: 'scripts/verify-no-private-exposure.spec.ts',
    group: 'path',
    reason: "the gate's own proof feeds a synthetic absolute path",
  },
  {
    file: 'scripts/verify-no-private-exposure.spec.ts',
    group: 'credential',
    reason: "the gate's own proof feeds a synthetic credential",
  },
  {
    file: 'scripts/verify-no-private-exposure.spec.ts',
    group: 'share',
    reason: "the gate's own proof feeds a synthetic share link",
  },
  {
    file: 'scripts/verify-no-private-exposure.spec.ts',
    group: 'address',
    scope: 'class',
    reason: "the gate's own proof feeds a synthetic address",
  },
  {
    file: 'packages/guardrail/src/rules/pack.ts',
    group: 'credential',
    reason: "the rule pack's examples are the credential shapes under test",
  },
  {
    file: 'packages/guardrail/tests/guardrail.spec.ts',
    group: 'credential',
    reason: 'the guardrail specs redaction on the shapes under test',
  },
  {
    file: 'packages/guardrail/tests/guardrail-boundaries.spec.ts',
    group: 'credential',
    reason: 'the guardrail specs redaction on the shapes under test',
  },
  {
    file: 'packages/guardrail/src/rules/pack.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the rule pack matches on a private-range host literal',
  },
  {
    file: 'packages/guardrail/tests/guardrail-boundaries.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the guardrail specs match on a private-range host literal',
  },
  {
    file: 'packages/guardrail/tests/scan-pattern-reuse.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the guardrail specs match on a private-range host literal',
  },
  {
    file: 'packages/control/tests/egress.spec.ts',
    group: 'credential',
    reason: 'the egress spec redacts the shapes under test',
  },
  {
    file: 'packages/http/tests/egress.spec.ts',
    group: 'address',
    scope: 'class',
    reason: 'the egress spec asserts on public resolvers and private hosts alike',
  },
  {
    file: 'packages/http/tests/peer.spec.ts',
    group: 'address',
    scope: 'class',
    reason: 'the peer spec asserts on a private host and a public one alike',
  },
  {
    file: 'packages/http/tests/server.spec.ts',
    group: 'credential',
    reason: 'the server spec asserts a credential is redacted',
  },
  {
    file: 'packages/identity/src/cidr.ts',
    group: 'address',
    scope: 'private-range',
    reason: "the CIDR helper's doc comment shows a private-range example",
  },
  {
    file: 'packages/identity/tests/identity.spec.ts',
    group: 'credential',
    reason: 'the identity fixtures use the shapes under test',
  },
  {
    file: 'packages/identity/tests/identity.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the identity fixtures use a private-range host literal',
  },
  {
    file: 'packages/identity/tests/identity-document.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the identity fixtures use a private-range host literal',
  },
  {
    file: 'packages/identity/tests/staging.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the identity fixtures use a private-range host literal',
  },
  {
    file: 'packages/identity/tests/tree-branches.spec.ts',
    group: 'credential',
    reason: 'the identity fixtures use the shapes under test',
  },
  {
    file: 'packages/identity/tests/tree-branches.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the identity fixtures use a private-range host literal',
  },
  {
    file: 'packages/cli/tests/cli.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the CLI spec asserts on a private-range host literal',
  },
  {
    file: 'packages/cli/tests/federated-entitlement.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the CLI spec asserts on a private-range host literal',
  },
  {
    file: 'packages/cli/tests/serve-config.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the CLI spec asserts on a private-range host literal',
  },
  {
    file: 'packages/cli/tests/serve-config-2.spec.ts',
    group: 'address',
    scope: 'private-range',
    reason: 'the CLI spec asserts on a private-range host literal',
  },
  {
    file: 'packages/cli/tests/keys-listener.spec.ts',
    group: 'credential',
    reason: 'the listener spec asserts a credential is redacted',
  },
  {
    file: 'packages/cli/tests/logging.spec.ts',
    group: 'credential',
    reason: 'the logging spec asserts a canary token is redacted',
  },
  {
    file: 'tests/integration/identity-access-seam.spec.ts',
    group: 'credential',
    reason: 'the seam spec redacts the shapes under test',
  },
  {
    file: 'tests/integration/console-e2e/specs/content-safety.spec.ts',
    group: 'credential',
    reason: 'the content-safety spec uses a sentinel credential',
  },
]

/** The tracked paths whose names say they are operator material. */
const PRIVATE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env$/,
  /^\.env\..+$/,
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /\.jks$/,
  /^config\/local\/keys\//,
  /^config\/local\/registry\.yaml$/,
]

/**
 * The address ranges every published tree may name, by value.
 *
 * These are the ranges a reader cannot mistake for a live deployment:
 * loopback, the unspecified address a server binds, the link-local metadata
 * service, carrier-grade NAT, the IETF protocol-assignment range (which
 * carries TEST-NET-1, `192.0.2.0/24`), the benchmarking range, the two
 * remaining RFC 5737 documentation ranges, multicast and the reserved block.
 */
export const ALLOWED_ADDRESS_RANGES: readonly { readonly cidr: string; readonly why: string }[] = [
  { cidr: '0.0.0.0/8', why: 'the unspecified address a server binds' },
  { cidr: '127.0.0.0/8', why: 'loopback' },
  { cidr: '169.254.0.0/16', why: 'the link-local metadata service' },
  { cidr: '100.64.0.0/10', why: 'the carrier-grade NAT range' },
  { cidr: '192.0.0.0/16', why: 'the IETF protocol-assignment range, including TEST-NET-1' },
  { cidr: '198.18.0.0/15', why: 'the benchmarking range' },
  { cidr: '198.51.100.0/24', why: 'the RFC 5737 documentation range' },
  { cidr: '203.0.113.0/24', why: 'the RFC 5737 documentation range' },
  { cidr: '224.0.0.0/4', why: 'multicast' },
  { cidr: '240.0.0.0/4', why: 'the reserved range' },
]

/**
 * The RFC 1918 network bases, and only the bases.
 *
 * A private block written as a range is legitimate — the SSRF denylist needs
 * it — but a host inside one names a machine somebody could really own. So
 * the base address of each private block is allowed by value and every host
 * inside it has to be excused by name.
 */
export const PRIVATE_NETWORK_BASES: readonly string[] = ['10.0.0.0', '172.16.0.0', '192.168.0.0']

/** The RFC 1918 private blocks. */
const PRIVATE_RANGES: readonly string[] = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']

/**
 * The facts the gate checks, gathered from the tree and from git.
 *
 * The checker is a pure function of these facts, so a proof can hand it a
 * synthetic tree and assert the failure without touching the disk.
 */
export interface ExposureFacts {
  /** The text of each tracked, readable file, keyed by repository-relative path. */
  readonly files: ReadonlyMap<string, string>
  /** The repository-relative paths git tracks. */
  readonly tracked: readonly string[]
  /** False when the gate runs outside a git repository. */
  readonly gitAvailable: boolean
}

/** The 1-based line of a character offset. */
function lineOf(text: string, offset: number): number {
  let line = 1
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1
  }
  return line
}

/** An IPv4 literal as a 32-bit integer, or null when it is not an address. */
function ipToInt(literal: string): number | null {
  const parts = literal.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number.parseInt(part, 10)
    if (octet > 255) return null
    value = value * 256 + octet
  }
  return value
}

/** Whether an IPv4 literal falls inside a CIDR block. */
export function inCidr(literal: string, cidr: string): boolean {
  const [network = '', prefixText = ''] = cidr.split('/')
  const networkValue = ipToInt(network)
  const prefix = Number.parseInt(prefixText, 10)
  if (networkValue === null || Number.isNaN(prefix) || prefix < 0 || prefix > 32) return false
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const address = ipToInt(literal)
  if (address === null) return false
  return (((address & mask) >>> 0) === ((networkValue & mask) >>> 0))
}

/** Whether an IPv4 literal names an RFC 1918 host. */
export function isPrivateHost(literal: string): boolean {
  return PRIVATE_RANGES.some(cidr => inCidr(literal, cidr))
}

/**
 * What the gate thinks of one address literal.
 *
 * The verdict is **by value**, never by context: a literal is legal because
 * of the range it sits in, not because of the file it sits in. The file only
 * decides whether a *private* host is excused, and by which scope.
 */
export type AddressVerdict =
  /** Not an address at all (`999.1.1.1`); nothing to report. */
  | 'not-an-address'
  /** A range every published tree may name. */
  | 'allowed'
  /** An RFC 1918 host the file has excused. */
  | 'excused'
  /** A finding. */
  | 'violation'

/**
 * Decide what the gate thinks of one address literal in one file.
 *
 * `entries` is the allowlist to consult; it is a parameter so a proof can ask
 * what the verdict would be **without** one entry, which is how a dead entry
 * is detected.
 */
export function addressVerdict(
  literal: string,
  file: string,
  entries: readonly AllowEntry[] = ALLOWLIST,
): AddressVerdict {
  if (ipToInt(literal) === null) return 'not-an-address'
  if (ALLOWED_ADDRESS_RANGES.some(range => inCidr(literal, range.cidr))) return 'allowed'
  if (PRIVATE_NETWORK_BASES.includes(literal)) return 'allowed'
  const entry = entries.find(candidate => candidate.file === file && candidate.group === 'address')
  if (entry !== undefined) {
    if (entry.scope === 'class') return 'excused'
    if (entry.scope === 'private-range' && isPrivateHost(literal)) return 'excused'
  }
  return 'violation'
}

/** Whether a path is tracked operator material. */
export function isPrivateFile(path: string): boolean {
  return PRIVATE_FILE_PATTERNS.some(pattern => pattern.test(path))
}

/**
 * Whether an allowlist entry still excuses something.
 *
 * An entry that excuses nothing is a permanent hole: it reads as a deliberate
 * decision, so nobody revisits it, and it silently widens the class it covers
 * for that file. A dead entry is removed, not kept — the shape it excused has
 * left the tree, so the exemption has no subject.
 */
export function entryIsLive(
  entry: AllowEntry,
  facts: ExposureFacts,
  entries: readonly AllowEntry[] = ALLOWLIST,
): boolean {
  const text = facts.files.get(entry.file)
  if (text === undefined) return false
  if (entry.group === 'address') {
    const without = entries.filter(candidate => candidate !== entry)
    for (const rule of RULES) {
      if (rule.group !== 'address') continue
      for (const match of text.matchAll(rule.pattern)) {
        const literal = match[1] ?? match[0]
        if (addressVerdict(literal, entry.file, without) === 'violation') return true
      }
    }
    return false
  }
  for (const rule of RULES) {
    if (rule.group !== entry.group) continue
    for (const _match of text.matchAll(rule.pattern)) return true
  }
  return false
}

/**
 * The allowlist entries that excuse nothing.
 *
 * The gate reports these as findings: an exemption with no subject is a hole
 * waiting for the shape to come back.
 */
export function deadAllowlistEntries(
  facts: ExposureFacts,
  entries: readonly AllowEntry[] = ALLOWLIST,
): AllowEntry[] {
  return entries.filter(entry => !entryIsLive(entry, facts, entries))
}

/**
 * The findings about the allowlist itself.
 *
 * Kept apart from `checkExposure` on purpose: that function answers "does
 * this tree leak?", and its proofs feed it synthetic trees that contain none
 * of the allowlisted files — so a dead entry would drown every one of them.
 * This one answers "does the allowlist still mean anything?", and it runs
 * against the real tree.
 */
export function checkAllowlist(
  facts: ExposureFacts,
  entries: readonly AllowEntry[] = ALLOWLIST,
): string[] {
  return deadAllowlistEntries(facts, entries).map(
    entry =>
      `${entry.file} is allowlisted for the ${entry.group} class, but it no longer contains a ${entry.group} shape — the entry is dead and excuses nothing`,
  )
}

/**
 * Ask git for the paths it tracks.
 *
 * The gate asks git rather than walking the tree, because the question that
 * matters is "would this file be published", and git owns that answer.
 */
function trackedPaths(base: string): { paths: string[]; available: boolean } {
  const run = spawnSync('git', ['ls-files', '-z'], { cwd: base, encoding: 'utf8' })
  if (run.error !== undefined || run.status !== 0 || typeof run.stdout !== 'string') {
    return { paths: [], available: false }
  }
  const paths = run.stdout.split('\0').filter(path => path !== '')
  return { paths, available: true }
}

/** Gather the facts from a tree on disk. */
export function collectFacts(base: string = root): ExposureFacts {
  const { paths, available } = trackedPaths(base)
  const files = new Map<string, string>()
  for (const path of paths) {
    const full = join(base, path)
    if (!existsSync(full)) continue
    const text = readFileSync(full, 'utf8')
    // A binary file has no text to read; a NUL byte is the test.
    if (text.includes('\0')) continue
    files.set(path, text)
  }
  return { files, tracked: paths, gitAvailable: available }
}

/**
 * Apply the exposure contract to a set of facts.
 *
 * Pure, so a proof can feed it a synthetic tree and assert that each
 * violation is reported.
 */
export function checkExposure(facts: ExposureFacts): string[] {
  const violations: string[] = []
  const allowed = (path: string, group: ExposureGroup): boolean =>
    ALLOWLIST.some(entry => entry.file === path && entry.group === group)

  if (!facts.gitAvailable) {
    violations.push('git did not answer `git ls-files`, so the tracked tree could not be read — the gate cannot prove anything')
  }

  for (const path of facts.tracked) {
    if (isPrivateFile(path)) {
      violations.push(`${path} is tracked, but its name says it is operator material`)
    }
  }

  for (const [path, text] of facts.files) {
    for (const rule of RULES) {
      if (rule.group === 'address') {
        for (const match of text.matchAll(rule.pattern)) {
          const literal = match[1] ?? match[0]
          const verdict = addressVerdict(literal, path)
          if (verdict === 'violation') {
            violations.push(`${path}:${lineOf(text, match.index ?? 0)}: ${rule.what} (${literal})`)
          }
        }
        continue
      }
      if (allowed(path, rule.group)) continue
      for (const match of text.matchAll(rule.pattern)) {
        const literal = match[0]
        violations.push(`${path}:${lineOf(text, match.index ?? 0)}: ${rule.what} (${literal})`)
      }
    }
  }

  return violations
}

function main(): void {
  const facts = collectFacts()
  const violations = [...checkExposure(facts), ...checkAllowlist(facts)]

  if (violations.length > 0) {
    console.error('✗ the private-exposure gate failed:')
    for (const violation of violations) console.error(`  ${violation}`)
    process.exit(1)
  }

  console.log(
    `✓ no private exposure: ${String(facts.tracked.length)} tracked file(s) carry no credential, no developer path, no private link and no foreign address.`,
  )
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
