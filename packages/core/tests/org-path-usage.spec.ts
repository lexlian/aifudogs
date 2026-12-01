// SPDX-License-Identifier: Apache-2.0
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The org path is rendered in `core/src/org.ts` and nowhere else.
 *
 * The path is an authorization primitive: a renderer that emits a slightly
 * different keyword silently moves a grant's subtree. This test fails when a
 * package re-introduces a scope-root literal instead of calling `scopePath`

 */

const root = fileURLToPath(new URL('../../../', import.meta.url))

/** Every `.ts` file under a package's `src/`. */
async function sources(): Promise<string[]> {
  const packages = await readdir(join(root, 'packages'), { withFileTypes: true })
  const files: string[] = []
  for (const entry of packages) {
    if (!entry.isDirectory()) continue
    const src = join(root, 'packages', entry.name, 'src')
    try {
      await collect(src, files)
    } catch {
      // a package without a src dir
    }
  }
  return files
}

async function collect(directory: string, files: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'lib') await collect(path, files)
    } else if (entry.name.endsWith('.ts')) {
      files.push(path)
    }
  }
}

/** The ways a renderer used to start a scope path. */
const SCOPE_ROOT = /['"`]org\/['"`]|`org\/\$\{/

describe('the org path has one renderer', () => {
  it('builds a scope path only in core/src/org.ts', async () => {
    const offenders: string[] = []
    for (const file of await sources()) {
      const path = relative(root, file)
      if (path === 'packages/core/src/org.ts') continue
      const text = await readFile(file, 'utf8')
      if (SCOPE_ROOT.test(text)) offenders.push(path)
    }
    expect(offenders).toEqual([])
  })
})
