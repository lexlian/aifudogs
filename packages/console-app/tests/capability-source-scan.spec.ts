// SPDX-License-Identifier: Apache-2.0
/**
 * gate: `can()` is the one capability predicate.
 *
 * A source scan fails on a bare `capabilities.includes('*')` outside the two
 * allowed homes, and checks that the screens that used to inline the rule now
 * call the shared predicate.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = fileURLToPath(new URL('../src', import.meta.url))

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

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

const ALLOWED = ['src/lib/manifest.ts', 'src/app/session-context.ts']

describe('the capability predicate', () => {
  it('has exactly one copy of the wildcard rule', () => {
    const offenders: string[] = []
    let delegatedCalls = 0
    for (const file of sources(src)) {
      const relative = file.slice(src.length - 3)
      const code = stripComments(readFileSync(file, 'utf8'))
      if (code.includes("capabilities.includes('*')") && !ALLOWED.includes(relative)) offenders.push(relative)
      delegatedCalls += (code.match(/can\(session\.capabilities,/g) ?? []).length
    }
    expect(offenders).toEqual([])
    // The screens and panels that used to inline the predicate now call it.
    expect(delegatedCalls).toBeGreaterThanOrEqual(14)
  })

  it('keeps useCan a thin delegate over can()', () => {
    const code = stripComments(readFileSync(join(src, 'app/session-context.ts'), 'utf8'))
    expect(code).toContain('can(useCapabilities(), required)')
    expect(code).not.toContain("capabilities.includes('*')")
  })
})
