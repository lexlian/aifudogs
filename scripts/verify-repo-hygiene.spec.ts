// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for the repository-hygiene gate.
 *
 * The hygiene gate owns the files a repository needs *besides* its code: the
 * licence, the notice, the security route, the contribution rules, the
 * automation. Each of those can go missing silently, so the gate must have
 * been seen to fail (a gate nobody has seen fail may be
 * a no-op).
 *
 * The checker is a pure function of a set of facts, so the proofs here feed it
 * a synthetic tree. Nothing in this spec touches the disk or the network, and
 * nothing imports the plugin runtime (AP6): the gate reads files and asks git
 * a question, and that is all.
 */

import { describe, expect, it } from 'vitest'
import {
  checkRepositoryHygiene,
  collectFacts,
  IGNORE_PROBES,
  REQUIRED_FILES,
  type RepoFacts,
} from './verify-repo-hygiene.ts'

/** A minimal, wholly compliant set of facts. */
function cleanFacts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  const files = new Map<string, string>([
    ['LICENSE', 'SPDX-License-Identifier: Apache-2.0\n\nApache License\nVersion 2.0, January 2004\n'],
    [
      'NOTICE',
      'aifudogs — NOTICE\n\nCopyright 2026 The aifudogs Authors\n\n- @aifudogs/cordis@4.1.0 — MIT (vendor/cordis)\n\nSee LICENSE.\n',
    ],
    [
      'SECURITY.md',
      '# Security Policy\n\nOpen https://github.com/aifudogs/aifudogs/security/advisories/new\n\n## Supported versions\n\n| `0.0.1` | yes |\n',
    ],
    ['CODE_OF_CONDUCT.md', '# Code of Conduct\n\nThis project adheres to the Contributor Covenant, version 2.1.\n'],
    ['CONTRIBUTING.md', '# Contributing\n\n```bash\npnpm install\nbun run verify:all\n```\n'],
    ['CHANGELOG.md', '# Changelog\n\n## [0.0.1] - 2026-11-27\n'],
    ['.gitattributes', '* text=auto eol=lf\n*.woff2 binary\nvendor/** -text linguist-vendored\n'],
    ['.editorconfig', 'root = true\n\n[*]\nindent_style = space\n'],
    ['.gitignore', '.env\n*.pem\n'],
    ['Dockerfile', 'FROM node:24 AS build\nCOPY LICENSE NOTICE ./\nFROM node:24-slim\nCOPY --from=build /app/LICENSE /app/NOTICE ./\n'],
    [
      'scripts/build-standalone.ts',
      "import { copyFileSync } from 'node:fs'\ncopyFileSync('LICENSE', 'dist/LICENSE')\ncopyFileSync('NOTICE', 'dist/NOTICE')\n",
    ],
    ['.github/ISSUE_TEMPLATE/bug_report.yml', 'name: Bug\n'],
    ['.github/ISSUE_TEMPLATE/feature_request.yml', 'name: Feature\n'],
    ['.github/ISSUE_TEMPLATE/config.yml', 'blank_issues_enabled: false\n'],
    ['.github/pull_request_template.md', '# Pull request\n'],
    ['.github/dependabot.yml', 'version: 2\n'],
    ['.github/release.yml', 'changelog:\n  categories: []\n'],
    ['.github/CODEOWNERS', '* @lexlian\n'],
  ])

  const ignored = new Map<string, boolean>()
  for (const probe of IGNORE_PROBES) ignored.set(probe, true)

  return {
    files,
    packageLicence: 'Apache-2.0',
    packageVersion: '0.0.1',
    ignored,
    hooksPath: '.githooks',
    vendorLicences: new Map([['cordis', true]]),
    gitAvailable: true,
    ...overrides,
  }
}

describe('the shipped repository', () => {
  it('passes the hygiene gate', () => {
    expect(checkRepositoryHygiene(collectFacts())).toEqual([])
  })

  it('has every file the gate requires', () => {
    const facts = collectFacts()
    for (const path of REQUIRED_FILES) {
      expect(facts.files.has(path), `${path} is missing`).toBe(true)
    }
  })
})

describe('the hygiene contract', () => {
  it('accepts a compliant tree', () => {
    expect(checkRepositoryHygiene(cleanFacts())).toEqual([])
  })

  it('fails when the licence is missing', () => {
    const facts = cleanFacts()
    facts.files.delete('LICENSE')
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('LICENSE is missing'))).toBe(true)
  })

  it('fails when the licence is not Apache-2.0', () => {
    const facts = cleanFacts()
    facts.files.set('LICENSE', 'SPDX-License-Identifier: MIT\n\nMIT License\n')
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('Apache-2.0 text'))).toBe(true)
  })

  it('fails when the manifest licence disagrees with the LICENSE file', () => {
    const facts = cleanFacts({ packageLicence: 'MIT' })
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('package.json'))).toBe(true)
  })

  it('fails when the NOTICE names a vendored package whose licence is absent', () => {
    const facts = cleanFacts({ vendorLicences: new Map([['cordis', false]]) })
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('vendor/cordis/LICENSE is missing'))).toBe(true)
  })

  it('fails when SECURITY.md has no private disclosure route', () => {
    const facts = cleanFacts()
    facts.files.set('SECURITY.md', '# Security Policy\n\n## Supported versions\n\n| `0.0.1` | yes |\n')
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('private disclosure route'))).toBe(true)
  })

  it('fails when SECURITY.md does not mention the current version', () => {
    const facts = cleanFacts()
    facts.files.set(
      'SECURITY.md',
      '# Security Policy\n\nhttps://github.com/aifudogs/aifudogs/security/advisories/new\n\n## Supported versions\n\n| `0.0.0` | no |\n',
    )
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('current version 0.0.1'))).toBe(true)
  })

  it('fails when the changelog has no entry for the current version', () => {
    const facts = cleanFacts({ packageVersion: '0.2.0' })
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('no entry for the current version 0.2.0'))).toBe(
      true,
    )
  })

  it('fails when a required GitHub platform file is missing', () => {
    const facts = cleanFacts()
    facts.files.delete('.github/dependabot.yml')
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('.github/dependabot.yml is missing'))).toBe(true)
  })

  it('fails when the Dockerfile runtime stage does not carry the licence', () => {
    const facts = cleanFacts()
    facts.files.set('Dockerfile', 'FROM node:24 AS build\nFROM node:24-slim\nCOPY . .\n')
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('runtime stage does not copy LICENSE'))).toBe(true)
  })

  it('fails when the standalone bundle does not ship the licence', () => {
    const facts = cleanFacts()
    facts.files.set('scripts/build-standalone.ts', "import { build } from 'esbuild'\n")
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('bundle does not ship LICENSE'))).toBe(true)
  })

  it('fails when an ignore probe is not ignored', () => {
    const facts = cleanFacts()
    facts.ignored.set('.env', false)
    const violations = checkRepositoryHygiene(facts)
    expect(violations.some(violation => violation.includes('.gitignore does not ignore .env'))).toBe(true)
  })

  it('fails on an absolute hooks path, and passes on an unset one', () => {
    const absolute = checkRepositoryHygiene(cleanFacts({ hooksPath: '/Users/somebody/aifudogs/.githooks' }))
    expect(absolute.some(violation => violation.includes('absolute path'))).toBe(true)

    // A fresh clone has no local git config. That is not a defect.
    expect(checkRepositoryHygiene(cleanFacts({ hooksPath: null }))).toEqual([])
  })

  it('skips the ignore probes when git cannot answer', () => {
    const facts = cleanFacts({ gitAvailable: false })
    facts.ignored.set('.env', false)
    expect(checkRepositoryHygiene(facts)).toEqual([])
  })
})
