// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { firstBuiltConsole } from '../src/control.ts'

const directories: string[] = []

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aifudogs-console-directory-'))
  directories.push(directory)
  return directory
}

describe('console build discovery', () => {
  it('skips candidates without a build and returns the first one that has index.html', () => {
    const root = workspace()
    const empty = join(root, 'empty')
    const built = join(root, 'built')
    mkdirSync(empty)
    mkdirSync(built)
    writeFileSync(join(built, 'index.html'), '<html></html>')

    expect(firstBuiltConsole([empty, built, join(root, 'never-created')])).toBe(built)
  })

  it('reports no build when every candidate is empty, so the caller keeps the explicit path', () => {
    const root = workspace()
    const explicit = join(root, 'explicit')
    mkdirSync(explicit)

    expect(firstBuiltConsole([explicit, join(root, 'workspace-build')])).toBeUndefined()
  })
})
