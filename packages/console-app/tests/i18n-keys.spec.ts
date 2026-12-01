// SPDX-License-Identifier: Apache-2.0
/**
 * Console copy is addressed by stable keys, never by its English source text.
 *
 * The codemod that moved strings into `@aifudogs/gateway-i18n` left one rule
 * behind: a `t()`/`translate()` call whose literal argument is not a `console.*`
 * key. This scan fails when source text sneaks back into a call site.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../src', import.meta.url))

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) yield* sources(full)
    else if (/\.tsx?$/.test(entry)) yield full
  }
}

describe('console messages are keys', () => {
  it('never passes an English source string to t() or translate()', () => {
    const offenders: string[] = []
    for (const file of sources(root)) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/\b(?:t|translate)\(\s*(['"])(.*?)\1/g)) {
        const literal = match[2] ?? ''
        if (!literal.startsWith('console.') && literal.length > 0) {
          offenders.push(`${file.slice(root.length)} -> ${JSON.stringify(literal.slice(0, 60))}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
