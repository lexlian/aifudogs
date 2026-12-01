// SPDX-License-Identifier: Apache-2.0
/**
 * source-scan gate: the failure-reason taxonomy has one producer vocabulary
 * (`compress.ts`), one closed type (`CompressionReason` in `types.ts`) and one
 * documented list. A sixth producer literal without the
 * matching type and doc change must make this suite fail.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

/** Extract `reason: 'some-literal'` occurrences from a source fragment. */
const reasonLiterals = (source: string): string[] =>
  [...source.matchAll(/reason:\s*'([a-z][a-z0-9-]*)'/g)].map(match => match[1]!)

/** Extract quoted kebab-case literals (used for the union declaration). */
const quotedLiterals = (source: string): string[] =>
  [...source.matchAll(/'([a-z][a-z0-9-]*)'/g)].map(match => match[1]!)

/** The five literals the closed union must declare. */
const EXPECTED_REASONS = [
  'stage-off',
  'no-live-zone',
  'below-min-tokens',
  'no-savings',
  'below-min-savings',
] as const

/** Read the `CompressionReason` union members out of types.ts. */
function unionMembers(): string[] {
  const source = read('../src/types.ts')
  const match = /export type CompressionReason = ([^\n]+)/.exec(source)
  expect(match, 'CompressionReason must be declared on one line in types.ts').not.toBeNull()
  return quotedLiterals(match![1]!)
}

/** Slice the package README's Failure reasons section. */
function sectionSix(): string {
  const doc = read('../README.md')
  const heading = '## Failure reasons'
  const start = doc.indexOf(heading)
  expect(start, 'the package README must document the failure reasons').toBeGreaterThanOrEqual(0)
  const tail = doc.slice(start + heading.length)
  const next = tail.search(/\n## /)
  return next < 0 ? tail : tail.slice(0, next)
}

describe('compression failure-reason taxonomy', () => {
  it('declares the closed five-literal union', () => {
    expect([...unionMembers()].sort()).toEqual([...EXPECTED_REASONS].sort())
  })

  it('emits exactly the union — a sixth producer literal fails', () => {
    const producer = new Set(reasonLiterals(read('../src/compress.ts')))
    expect([...producer].sort()).toEqual([...EXPECTED_REASONS].sort())
  })

  it('keeps the documented reasons in sync with the union', () => {
    const documented = new Set(reasonLiterals(sectionSix()))
    expect([...documented].sort()).toEqual([...unionMembers()].sort())
  })
})
