// SPDX-License-Identifier: Apache-2.0
/**
 * The manifest table's contract, as pure functions.
 *
 * `scripts/verify-vendor-manifest.ts` reads the real tree; this module owns
 * the shape rules for the table it reads. Kept apart so
 * `vendor-manifest-table.spec.ts` can prove each rule fires without touching
 * the disk (a gate nobody has seen fail may be a
 * no-op).
 *
 * The rule the table exists for: the commit column is what makes an upstream
 * bump a mechanical operation, so every row must name a **public** repository
 * and a **full** commit SHA. A row pinned to a private organisation, or to a
 * truncated SHA, cannot be fetched or checked by a reader — it is a claim,
 * not a provenance record.
 */

/** One row of `vendor/README.md`'s manifest table. */
export interface ManifestRow {
  /** `cosmokit/` — the directory under `vendor/`, trailing slash included. */
  readonly directory: string
  /** The rescoped npm name. */
  readonly npmName: string
  /** The upstream package name. */
  readonly upstreamName: string
  /** The version this tree declares. */
  readonly version: string
  /** The public repository URL. */
  readonly repo: string
  /** The full 40-character commit SHA. */
  readonly commit: string
}

/** GitHub organisations whose repositories are not public. */
export const PRIVATE_GITHUB_ORGS: readonly string[] = ['deepseek-harness']

/** A plain, fetchable GitHub repository URL. */
const REPO_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
/** A full commit SHA — a truncated one cannot be fetched. */
const FULL_SHA = /^[0-9a-f]{40}$/
/** The directory cell, written as a `vendor/` child. */
const DIRECTORY_CELL = /^[A-Za-z0-9._-]+\/$/

/** The table rows, in the order they appear. */
export function parseManifestRows(manifest: string): ManifestRow[] {
  const rows: ManifestRow[] = []
  for (const line of manifest.split('\n')) {
    if (!line.trim().startsWith('|') || !line.includes('@aifudogs/')) continue
    const cells = line
      .split('|')
      .map(cell => cell.trim().replace(/`/g, ''))
      .filter(cell => cell.length > 0)
    if (cells.length !== 6) continue
    const [directory = '', npmName = '', upstreamName = '', version = '', repo = '', commit = ''] = cells
    rows.push({ directory, npmName, upstreamName, version, repo, commit })
  }
  return rows
}

/**
 * What is wrong with the manifest table's rows.
 *
 * The declaration checks here are about *shape*: the table must name a public
 * repository, a full SHA and a `vendor/` directory. Whether the row matches
 * the package's own `package.json` is the caller's check, because that needs
 * the tree.
 */
export function manifestTableViolations(manifest: string): string[] {
  const violations: string[] = []
  let rows = 0
  for (const line of manifest.split('\n')) {
    if (!line.trim().startsWith('|') || !line.includes('@aifudogs/')) continue
    const cells = line
      .split('|')
      .map(cell => cell.trim().replace(/`/g, ''))
      .filter(cell => cell.length > 0)
    const label = cells[0] ?? 'a manifest row'
    if (cells.length !== 6) {
      violations.push(
        `${label}: a manifest row must have six cells — directory, npm name, upstream name, version, upstream repo, commit`,
      )
      continue
    }
    rows += 1
    const [directory = '', , , , repo = '', commit = ''] = cells
    if (!DIRECTORY_CELL.test(directory)) {
      violations.push(`${label}: the directory cell must be a vendor/ child ending in "/"`)
    }
    if (!REPO_URL.test(repo)) {
      violations.push(`${label}: the upstream repo "${repo}" is not a plain https://github.com/<org>/<repo> URL`)
    } else {
      const org = repo.split('/')[3] ?? ''
      if (PRIVATE_GITHUB_ORGS.includes(org)) {
        violations.push(`${label}: the upstream repo names "${org}", a private GitHub organisation`)
      }
    }
    if (!FULL_SHA.test(commit)) {
      violations.push(
        `${label}: the commit "${commit}" is not a full 40-character SHA, so a reader cannot fetch it`,
      )
    }
  }
  if (rows === 0) violations.push('the manifest table declares no vendored package')
  return violations
}
