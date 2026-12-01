// SPDX-License-Identifier: Apache-2.0
/**
 * Static guards for the shared CLI resolvers.
 *
 * A parity test alone cannot catch a field a projection never reads, so these
 * scans assert the *shape* of the consolidation: no second home for a path
 * default, the port/database literals each declared once, and every consumer
 * delegating to the shared helper.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const srcDir = fileURLToPath(new URL('../src/', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : (entry.name.endsWith('.ts') ? [path] : [])
  })
}

/** Strip block and line comments so a documented default is not counted as code. */
function codeOf(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const files = sourceFiles(srcDir)
const code = new Map(files.map(path => [path, codeOf(path)]))
const count = (needle: RegExp): number => [...code.values()].reduce((total, text) => total + (text.match(needle)?.length ?? 0), 0)

function fileWith(needle: string): string {
  const found = files.filter(path => code.get(path)!.includes(needle))
  expect(found, `expected exactly one source file containing ${needle}`).toHaveLength(1)
  return found[0]!
}

describe('path defaults have one home', () => {
  it('has no dataDir ?? data literal outside resolvePaths', () => {
    const owners = files.filter(path => /dataDir \?\? 'data'/.test(code.get(path)!))
    expect(owners.map(path => path.split('/').pop())).toEqual(['config.ts'])
    expect(count(/dataDir \?\? 'data'/g)).toBe(1)
  })

  it('declares the 9080 port literal once', () => {
    expect(fileWith('9080').split('/').pop()).toBe('control.ts')
    expect(count(/9080/g)).toBe(1)
  })

  it('declares the control.sqlite literal once', () => {
    expect(fileWith('control.sqlite').split('/').pop()).toBe('config.ts')
    expect(count(/control\.sqlite/g)).toBe(1)
  })

  it('does not leave a second controlOf guard in cli', () => {
    expect(count(/function controlOf\(/g)).toBe(0)
  })
})

describe('every consumer delegates to the shared resolvers', () => {
  it('resolves the console key in config and reads it from doctor and serve', () => {
    expect(fileWith('export function consoleCredentialsOf').split('/').pop()).toBe('config.ts')
    for (const name of ['doctor.ts', 'serve.ts']) {
      expect(code.get(join(srcDir, name))).toContain('consoleCredentialsOf(')
    }
    expect(count(/typeof config\.consoleKey === 'string'/g)).toBe(1)
    expect(count(/process\.env\.AIFUDOGS_ADMIN_KEY/g)).toBe(1)
  })

  it('resolves the control connection in control and reads it from every client', () => {
    expect(fileWith('export function controlConnectionOf').split('/').pop()).toBe('control.ts')
    for (const name of ['main.ts', 'control.ts', 'reconcile.ts', 'audit-prune.ts']) {
      expect(code.get(join(srcDir, name))).toContain('controlConnectionOf(')
    }
    // serve.ts is the deliberate exception: the identity-bundle org constraint
    // must stay absent when the deployment names no org. The defaulted
    // resolver would turn "unconstrained" into "default",
    // so serve reads `accessPolicy.org` directly and keeps it undefined.
    expect(code.get(join(srcDir, 'serve.ts'))).not.toContain('controlConnectionOf(')
    expect(code.get(join(srcDir, 'serve.ts'))).toContain('const namedOrg = config.accessPolicy?.org')
  })

  it('shares the admin-token hint and the console opener', () => {
    expect(fileWith('export function printAdminTokenHint').split('/').pop()).toBe('control.ts')
    expect(fileWith('export async function openConsole').split('/').pop()).toBe('control.ts')
    for (const name of ['control.ts', 'serve.ts']) {
      expect(code.get(join(srcDir, name))).toContain('printAdminTokenHint(')
      expect(code.get(join(srcDir, name))).toContain('openConsole(')
    }
  })
})
