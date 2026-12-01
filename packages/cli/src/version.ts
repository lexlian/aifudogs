// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs version`.
 *
 * It reads a JSON file and nothing else, so `--version` never loads the data
 * plane — a property the CLI test asserts by running it from a clean process.
 */

import { readFileSync } from 'node:fs'

/** The version report. */
export interface VersionReport {
  /** The CLI name. */
  readonly name: string
  /** The package version. */
  readonly version: string
  /** The running Node version. */
  readonly node: string
}

/**
 * Read the version.
 * @returns the report.
 */
export function readVersion(): VersionReport {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name?: string
    version?: string
  }
  return {
    name: manifest.name ?? 'aifudogs',
    version: manifest.version ?? '0.0.0',
    node: process.versions.node,
  }
}
