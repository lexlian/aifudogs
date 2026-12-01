// SPDX-License-Identifier: Apache-2.0
/**
 * The OSV vulnerability gate.
 *
 * Runs `osv-scanner` against the lockfile. CI downloads the binary and sets
 * `OSV_SCANNER`; a local run without the tool warns and skips, but a CI run
 * without it fails — a silently absent security gate is worse than a red one.
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const binary = process.env.OSV_SCANNER ?? 'osv-scanner'

/** Try the v2 command shape, then the v1 shape. */
function scan(): void {
  try {
    execFileSync(binary, ['scan', '--lockfile=pnpm-lock.yaml'], { cwd: root, stdio: 'pipe' })
    return
  } catch (error) {
    const message = String((error as { stderr?: Buffer }).stderr ?? error)
    // A usage error means this is the other major version; a finding is a
    // finding and must not be retried away.
    if (!/unknown command|Usage:|unrecognized|no such file/i.test(message)) throw error
  }
  execFileSync(binary, ['--lockfile=pnpm-lock.yaml'], { cwd: root, stdio: 'pipe' })
}

try {
  scan()
  console.log('✓ OSV found no known vulnerabilities in the lockfile')
} catch (error) {
  const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
  if (missing && process.env.CI !== 'true') {
    console.warn('! osv-scanner is not installed; skipping locally (CI requires it)')
    process.exit(0)
  }
  console.error(`✗ the OSV gate failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
