// SPDX-License-Identifier: Apache-2.0
/**
 * source-scan gate: the guardrail mode grammar has one owner — the
 * `GUARDRAIL_MODES` tuple in `plugin/facts.ts` — from which the closed type, the
 * `modeOf` validator and the reasoning subset are derived. A fifth producer
 * literal, a re-enumerated validator, or a missed doc change must make this
 * suite fail. Mirrors `compression/tests/reason-taxonomy.spec.ts`.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

/** Extract quoted kebab/word literals (used for the tuple and `expected` lists). */
const quotedLiterals = (source: string): string[] =>
  [...source.matchAll(/'([a-z][a-z0-9-]*)'/g)].map(match => match[1]!)

/** The four literals the closed grammar must declare. */
const EXPECTED_MODES = ['monitor', 'revise', 'block', 'off'] as const

/** The reasoning subset: every mode except `revise`. */
const EXPECTED_REASONING_MODES = ['monitor', 'block', 'off'] as const

/** The one mode the reasoning channel deliberately excludes (D-C06-5). */
const REASONING_EXCLUDED = 'revise'

/** Slice one top-level function's source out of `policy.ts`. */
function functionSource(name: string): string {
  const source = read('../src/policy.ts')
  const start = source.indexOf(`function ${name}(`)
  expect(start, `policy.ts must declare ${name}`).toBeGreaterThanOrEqual(0)
  const tail = source.slice(start)
  const end = tail.indexOf('\n}')
  expect(end, `${name} must close at column zero`).toBeGreaterThan(0)
  return tail.slice(0, end)
}

/** Read the `GUARDRAIL_MODES` tuple members out of facts.ts. */
function unionMembers(): string[] {
  const source = read('../../plugin/src/facts.ts')
  const match = /export const GUARDRAIL_MODES = \[([^\]]+)\] as const/.exec(source)
  expect(match, 'GUARDRAIL_MODES must be declared as an `as const` tuple in facts.ts').not.toBeNull()
  return quotedLiterals(match![1]!)
}

/**
 * Read the accepted-mode list a validator publishes in its `expected`
 * diagnostics. This is the validator's second representation of the grammar.
 */
function validatorExpectedModes(source: string): string[] {
  const values = [...source.matchAll(/expected: '([^']+)'/g)].map(match => match[1]!)
  expect(values.length, 'the validator must declare its accepted modes in `expected`').toBeGreaterThan(0)
  const parsed = values.map(value => value.replace(/\bor\b/g, ',').split(',').map(part => part.trim()).filter(Boolean))
  for (const set of parsed) expect([...set].sort()).toEqual([...parsed[0]!].sort())
  return parsed[0]!
}

/** Slice the package README's Policy modes section. */
function sectionTwoTwo(): string {
  const doc = read('../README.md')
  const heading = '## Policy modes'
  const start = doc.indexOf(heading)
  expect(start, 'the package README must document the policy modes').toBeGreaterThanOrEqual(0)
  const tail = doc.slice(start + heading.length)
  const next = tail.search(/\n#+\s/)
  return next < 0 ? tail : tail.slice(0, next)
}

/** The modes the package README documents. */
function documentedModes(): string[] {
  return [...sectionTwoTwo().matchAll(/^\|\s*`([a-z][a-z0-9-]*)`\s*\|/gm)].map(match => match[1]!)
}

describe('guardrail mode taxonomy', () => {
  it('owns one closed four-literal grammar in the plugin', () => {
    expect([...unionMembers()].sort()).toEqual([...EXPECTED_MODES].sort())
  })

  it('derives the validator literals from the union', () => {
    const modeOf = functionSource('modeOf')
    expect(modeOf, 'modeOf must gate on the owner').toMatch(/!isGuardrailMode\(value\)/)
    expect(modeOf, 'modeOf must not re-enumerate the four modes').not.toMatch(/value !== 'monitor'/)
    expect([...validatorExpectedModes(modeOf)].sort()).toEqual([...unionMembers()].sort())
  })

  it('keeps the documented modes in sync with the union', () => {
    expect([...documentedModes()].sort()).toEqual([...unionMembers()].sort())
  })

  it('derives the reasoning subset as the union minus one mode', () => {
    const reasoning = functionSource('isGuardrailReasoningMode')
    const excluded = /value !== '([a-z][a-z0-9-]*)'/.exec(reasoning)
    expect(excluded, 'the reasoning validator must exclude one named mode').not.toBeNull()
    expect(excluded![1]).toBe(REASONING_EXCLUDED)
    expect([...EXPECTED_MODES.filter(mode => mode !== excluded![1])].sort())
      .toEqual([...EXPECTED_REASONING_MODES].sort())
    expect([...validatorExpectedModes(functionSource('normalizeGuardrailPolicy'))].sort())
      .toEqual([...EXPECTED_REASONING_MODES].sort())
  })
})
