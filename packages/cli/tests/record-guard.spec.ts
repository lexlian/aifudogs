// SPDX-License-Identifier: Apache-2.0
/**
 * One record guard.
 *
 * The predicate is total, so the interesting assertion is the source scan: a
 * new local `isRecord`/`isMapping`/`isPlainRecord` or a new inline
 * `typeof x === 'object' && x !== null && !Array.isArray(x)` fails here. The
 * table below pins the behaviour every former copy shared.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isRecord } from '../src/record.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const OWNER = 'record.ts'

/** Every TypeScript source under `packages/cli/src`, relative to it. */
function sources(directory = ''): string[] {
  const files: string[] = []
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const relative = directory === '' ? entry.name : `${directory}/${entry.name}`
    if (entry.isDirectory()) files.push(...sources(relative))
    else if (entry.name.endsWith('.ts')) files.push(relative)
  }
  return files
}

describe('isRecord', () => {
  it('accepts a mapping and refuses null, arrays and primitives', () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(new Date())).toBe(true) // an object, not an array
    expect(isRecord(null)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(isRecord([1, 2])).toBe(false)
    expect(isRecord('x')).toBe(false)
    expect(isRecord(1)).toBe(false)
    expect(isRecord(true)).toBe(false)
    expect(isRecord(() => undefined)).toBe(false)
  })
})

describe('the guard has one home', () => {
  it('declares isRecord/isMapping/isPlainRecord only in record.ts', () => {
    const offenders = sources()
      .filter(file => file !== OWNER)
      .filter(file => /function (isRecord|isMapping|isPlainRecord)\b/.test(readFileSync(join(root, file), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('has no inline non-null object guard outside record.ts', () => {
    // The two clauses may wrap across lines, so look at a window around each
    // `=== 'object'` rather than one line at a time.
    const offenders = sources()
      .filter(file => file !== OWNER)
      .filter(file => {
        const source = readFileSync(join(root, file), 'utf8')
        for (let index = source.indexOf("=== 'object'"); index !== -1; index = source.indexOf("=== 'object'", index + 1)) {
          const window = source.slice(Math.max(0, index - 80), index + 80)
          if (window.includes('!Array.isArray')) return true
        }
        return false
      })
    expect(offenders).toEqual([])
  })
})
