// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  bin: Record<string, string>
  scripts: Record<string, string>
}

/**
 * The public name has one owner. The root manifest used to point at the
 * dependency-free prototype, so `npm run serve` started a mock gateway while
 * the shipped bundle and every product doc ran the TypeScript CLI. The
 * prototype was retired on 2026-11-18; the bin and every alias must stay on
 * the product launcher.
 */
describe('the public aifudogs command', () => {
  it('is owned by cli in the root bin and every CLI npm script', () => {
    expect(manifest.bin.aifudogs).toBe('packages/cli/bin/aifudogs.mjs')
    for (const name of ['serve', 'admin', 'doctor', 'keys']) {
      expect(manifest.scripts[name], `npm run ${name}`).toContain('packages/cli/bin/aifudogs.mjs')
    }
  })

  it('runs one launcher for the built TypeScript entry, not a second dispatcher', () => {
    // The retired prototype *was* the whole CLI in one dependency-free `.mjs`
    // file. The product's bin is a shim for the built TypeScript entry, so the
    // two are distinguishable by what the file under the public name imports.
    const shim = readFileSync(join(root, manifest.bin.aifudogs), 'utf8')
    expect(shim).toContain("from '../lib/main.js'")
    for (const name of ['serve', 'admin', 'doctor', 'keys']) {
      expect(manifest.scripts[name], `npm run ${name}`).toContain(manifest.bin.aifudogs)
    }
  })
})
