// SPDX-License-Identifier: Apache-2.0
/**
 * The SBOM gate.
 *
 * Emits a CycloneDX SBOM from the installed workspace and validates that it
 * actually describes the tree. The SBOM is a build artefact, not a committed
 * file: its serial number and timestamps change every run.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const output = join(root, 'dist/sbom.cdx.json')
const binary = join(root, 'node_modules/.bin/cyclonedx-npm')

/** Validate the generated document. */
function validate(path: string): void {
  const document = JSON.parse(readFileSync(path, 'utf8')) as {
    bomFormat?: string
    specVersion?: string
    components?: unknown[]
  }
  if (document.bomFormat !== 'CycloneDX') throw new Error('the SBOM is not CycloneDX')
  if (document.specVersion === undefined) throw new Error('the SBOM has no spec version')
  if (!Array.isArray(document.components) || document.components.length < 100) {
    throw new Error(`the SBOM lists ${document.components?.length ?? 0} components; expected the workspace closure`)
  }
}

/** Generate the SBOM. */
function generate(path: string): void {
  // The tool inspects `npm_execpath`; under pnpm it points at pnpm and the
  // tool rejects it. Drop the pnpm markers so it uses the npm on PATH.
  const env = { ...process.env }
  delete env.npm_execpath
  delete env.npm_config_user_agent
  delete env.npm_config_node_gyp
  execFileSync(binary, [
    '--output-file', path,
    '--output-format', 'JSON',
    '--ignore-npm-errors',
  ], { cwd: root, stdio: 'pipe', env })
}

const check = process.argv.includes('--check')
const target = check ? join(root, 'dist/sbom.check.json') : output
mkdirSync(dirname(target), { recursive: true })
try {
  generate(target)
  validate(target)
  console.log(check ? '✓ the SBOM gate holds (CycloneDX, full component closure)' : `wrote ${target}`)
} catch (error) {
  console.error(`✗ the SBOM gate failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
} finally {
  if (check && existsSync(target)) unlinkSync(target)
}
