// SPDX-License-Identifier: Apache-2.0
/**
 * The layout gate's proof: a synthetic tree that reintroduces the retired group
 * directory, names it from a doc, or drops a package README must fail, and the
 * clean tree must pass. Feed a crafted root through the real CLI so the gate
 * cannot pass by proving a helper the runner never calls.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./verify-package-layout.ts', import.meta.url))
const retired = ['packages', 'gateway'].join('/')

let root: string

function write(relative: string, content: string): void {
  const path = join(root, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function run(): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, output }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string }
    return { status: failed.status ?? -1, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` }
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aifudogs-layout-'))
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  write('packages/alpha/package.json', '{"name":"alpha"}\n')
  write('packages/alpha/README.md', '# alpha\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('package layout gate', () => {
  it('passes a flat workspace', () => {
    const result = run()
    expect(result.status).toBe(0)
    expect(result.output).toContain('1 packages')
  })

  it('fails a package nested in the retired group directory', () => {
    write(`${retired}/nested/package.json`, '{"name":"nested"}\n')
    write(`${retired}/nested/README.md`, '# nested\n')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.output).toContain('names the retired group path')
  })

  it('fails a file that still names the retired path', () => {
    write('docs/old-map.md', `the package lived at ${retired}/core\n`)
    const result = run()
    expect(result.status).toBe(1)
    expect(result.output).toContain('docs/old-map.md:1')
  })

  it('fails a package without a README', () => {
    write('packages/beta/package.json', '{"name":"beta"}\n')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.output).toContain('packages/beta: missing README.md')
  })

  it('fails when the workspace glob stops discovering packages/*', () => {
    write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.output).toContain('must declare `- packages/*`')
  })
})
