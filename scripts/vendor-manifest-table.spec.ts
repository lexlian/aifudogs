// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for the vendor manifest table.
 *
 * The table is the only record of what the vendored tree was cut from, so a
 * row that names a private repository or a truncated SHA is a claim nobody
 * can check. Each shape rule gets a synthetic table that must fail, and the
 * shipped `vendor/README.md` must pass (a gate nobody
 * has seen fail may be a no-op).
 *
 * Nothing here touches the network: resolvability is a property of the SHA's
 * shape at gate time, and of the public repository when a reader follows it.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { manifestTableViolations, parseManifestRows, PRIVATE_GITHUB_ORGS } from './vendor-manifest-table.ts'

/** The commit the whole tree was cut from. */
const SHA = '60d811de43a819eb4317966845c9fc677c41b50d'
/** A public repository. */
const PUBLIC_REPO = 'https://github.com/deepseek-ai/deepseek-harness'
/**
 * A private repository, assembled from `PRIVATE_GITHUB_ORGS` so this proof
 * does not itself carry the link the exposure gate forbids.
 */
const PRIVATE_ORG = PRIVATE_GITHUB_ORGS[0] ?? 'private-org'
const PRIVATE_REPO = `https://github.com/${PRIVATE_ORG}/cosmokit`

/** One manifest table with exactly one data row. */
function table(repo: string, commit: string, directory = '`cosmokit/`'): string {
  return [
    '| Directory | npm name | Upstream name | Version | Upstream repo | Commit |',
    '|---|---|---|---|---|---|',
    `| ${directory} | \`@aifudogs/cosmokit\` | \`cosmokit\` | 1.9.0 | ${repo} | \`${commit}\` |`,
    '',
  ].join('\n')
}

describe('the manifest table', () => {
  it('accepts a public repository and a full SHA', () => {
    expect(manifestTableViolations(table(PUBLIC_REPO, SHA))).toEqual([])
  })

  it('fails on a link to a private GitHub organisation', () => {
    const violations = manifestTableViolations(table(PRIVATE_REPO, SHA))
    expect(violations.some(violation => violation.includes('private GitHub organisation'))).toBe(true)
  })

  it('knows the private organisations it refuses', () => {
    expect(PRIVATE_GITHUB_ORGS).toContain('deepseek-harness')
  })

  it('fails on a truncated or abbreviated SHA', () => {
    for (const commit of ['60d811de…', SHA.slice(0, 12)]) {
      const violations = manifestTableViolations(table(PUBLIC_REPO, commit))
      expect(violations.some(violation => violation.includes('40-character SHA')), commit).toBe(true)
    }
    // An empty commit cell collapses to a five-cell row, which the row-shape
    // rule refuses.
    expect(manifestTableViolations(table(PUBLIC_REPO, ''))).not.toEqual([])
  })

  it('fails on a repo cell that is not a plain fetchable URL', () => {
    for (const repo of ['github.com/deepseek-ai/deepseek-harness', `${PUBLIC_REPO} (\`vendor/cordis\`)`]) {
      const violations = manifestTableViolations(table(repo, SHA))
      expect(violations.some(violation => violation.includes('plain https://github.com')), repo).toBe(true)
    }
  })

  it('fails on a row with the wrong number of cells', () => {
    const short = '| `cosmokit/` | `@aifudogs/cosmokit` | `cosmokit` | 1.9.0 |\n'
    expect(manifestTableViolations(short).some(violation => violation.includes('six cells'))).toBe(true)
  })

  it('fails on an empty table', () => {
    expect(manifestTableViolations('# no rows here\n')).toEqual([
      'the manifest table declares no vendored package',
    ])
  })

  it('reads the six cells in order', () => {
    const rows = parseManifestRows(table(PUBLIC_REPO, SHA))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      directory: 'cosmokit/',
      npmName: '@aifudogs/cosmokit',
      upstreamName: 'cosmokit',
      version: '1.9.0',
      repo: PUBLIC_REPO,
      commit: SHA,
    })
  })

  it('passes on the shipped manifest', () => {
    const manifest = readFileSync(new URL('../vendor/README.md', import.meta.url), 'utf8')
    expect(manifestTableViolations(manifest)).toEqual([])
    const rows = parseManifestRows(manifest)
    expect(rows.length).toBeGreaterThanOrEqual(9)
    for (const row of rows) {
      expect(row.commit).toBe(SHA)
      expect(row.repo).toBe(PUBLIC_REPO)
    }
  })
})
