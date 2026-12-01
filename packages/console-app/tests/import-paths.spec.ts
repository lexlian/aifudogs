// SPDX-License-Identifier: Apache-2.0
/**
 * gate: one import path and one timestamp formatter.
 *
 * The root compatibility shims are gone; every consumer imports the module
 * under `app/` directly. A source scan keeps the removed paths and a second
 * hand-rolled `replace('T', ' ')` from coming back.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* sources(full)
    } else if (/\.tsx?$/.test(entry)) {
      yield full
    }
  }
}

const removed = [
  'src/appearance.ts',
  'src/live.ts',
  'src/session-context.ts',
]

describe('one import path and one formatter', () => {
  it('removed the three root compatibility shims', () => {
    for (const path of removed) expect(existsSync(join(root, path))).toBe(false)
  })

  it('no source or test imports a removed shim path', () => {
    const offenders: string[] = []
    for (const base of ['src', 'tests']) {
      for (const file of sources(join(root, base))) {
        const source = readFileSync(file, 'utf8')
        // Quoted specifiers only; a prose mention is not an import.
        for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]|vi\.mock\(['"]([^'"]+)['"]/g)) {
          const specifier = match[1] ?? match[2] ?? ''
          if (/(\.\.\/|\.)session-context\.ts$/.test(specifier) && !/app\/session-context\.ts$/.test(specifier)) {
            offenders.push(`${file.slice(root.length)} -> ${specifier}`)
          }
          if (/appearance\.ts$/.test(specifier) && !/app\/appearance\.ts$/.test(specifier)) {
            offenders.push(`${file.slice(root.length)} -> ${specifier}`)
          }
          if (/live\.ts$/.test(specifier) && !/app\/live\.ts$/.test(specifier)) {
            offenders.push(`${file.slice(root.length)} -> ${specifier}`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('routes every timestamp through format.ts when()', () => {
    const offenders: string[] = []
    for (const file of sources(join(root, 'src'))) {
      if (file.endsWith(join('lib', 'format.ts'))) continue
      if (readFileSync(file, 'utf8').includes(".replace('T', ' ')")) offenders.push(file.slice(root.length))
    }
    expect(offenders).toEqual([])
  })
})
