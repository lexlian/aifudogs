// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs vendor` — the vendored-tree inventory.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One vendored package. */
export interface VendoredPackage {
  /** The package name. */
  readonly name: string
  /** The version. */
  readonly version: string
  /** The licence. */
  readonly license: string
  /** The directory under `vendor/`. */
  readonly path: string
}

/**
 * Read the vendored packages.
 * @returns the inventory, sorted by directory.
 */
export function readVendored(): VendoredPackage[] {
  const root = fileURLToPath(new URL('../../../vendor/', import.meta.url))
  if (!existsSync(root)) return []
  const packages: VendoredPackage[] = []
  for (const entry of readdirSync(root).sort()) {
    const manifestPath = join(root, entry, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name?: string
      version?: string
      license?: string
    }
    packages.push({
      name: manifest.name ?? entry,
      version: manifest.version ?? '0.0.0',
      license: manifest.license ?? 'UNKNOWN',
      path: `vendor/${entry}`,
    })
  }
  return packages
}
