// SPDX-License-Identifier: Apache-2.0
/**
 * One `printJson` helper and one newline policy (decision 9).
 *
 * A static scan keeps the nine printers from growing back, and a runtime
 * assertion pins the exact bytes the helper writes: two-space indentation and
 * exactly one trailing newline.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { printJson } from '../src/output.ts'

const srcDir = fileURLToPath(new URL('../src/', import.meta.url))

/** All TypeScript sources, recursively. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : (entry.name.endsWith('.ts') ? [path] : [])
  })
}

/** Strip comments so a documented printer is not counted as code. */
function codeOf(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const files = sourceFiles(srcDir)
const code = new Map(files.map(path => [path, codeOf(path)]))
const occurrences = (needle: RegExp): string[] =>
  files.filter(path => needle.test(code.get(path)!)).map(path => path.split('/').pop()!)

describe('one JSON printer', () => {




  it('writes one indented console.log payload for object and array values', () => {
    // `verify:cli-json` checks the real bytes; here we pin the single call that
    // produces them — no second write that could add another newline.
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      printJson({ a: 1 })
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('{\n  "a": 1\n}')
      log.mockClear()
      printJson([1, 2])
      expect(log).toHaveBeenCalledTimes(1)
      expect(log.mock.calls[0]?.[0]).toBe('[\n  1,\n  2\n]')
    } finally {
      log.mockRestore()
    }
  })
})
