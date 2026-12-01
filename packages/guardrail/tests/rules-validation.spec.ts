// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { RulePackError, compileRulePack } from '../src/rules/compile.ts'
import type { RuleSpec } from '../src/rules/compile.ts'
import { patternRejection } from '../src/rules/profile.ts'
import { isIpv4, isSsn } from '../src/rules/checks.ts'
import { normalizeGuardrailPolicy } from '../src/policy.ts'

/**
 * The failure surface of the declarative rule compiler and the guardrail
 * policy normalizer.
 *
 * `rule-pack.spec.ts` proves the accepted pack compiles and a few faults are
 * refused. This file enumerates the remaining classes: an operator rule file
 * is untrusted input, so every field the build cannot honour must fail with a
 * `RulePackError` that names it rather than silently taking a default.
 */

/** A well-formed rule, so one field can be made wrong at a time. */
function rule(over: Partial<RuleSpec> = {}): RuleSpec {
  return {
    id: 'pii.email',
    category: 'pii',
    description: 'an email address',
    pattern: '[a-z]+@[a-z]+\\.example',
    ...over,
  }
}

const compile = (specs: unknown): readonly unknown[] => compileRulePack(specs as readonly RuleSpec[])
const compileOne = (over: Partial<RuleSpec>): readonly unknown[] => compile([rule(over)])

describe('the rule compiler refuses every malformed field', () => {
  it('refuses a pack that is not a list, is empty, or is over the ceiling', () => {
    expect(() => compile('not a list')).toThrow(/expected a list of rules/)
    expect(() => compile([])).toThrow(/the pack is empty/)
    expect(() => compileRulePack([rule()], { maxRules: 0 })).toThrow(/more than 0 rules/)
  })

  it('refuses a rule that is not an object', () => {
    expect(() => compile([null])).toThrow(/expected a rule object/)
  })

  it('refuses a missing or over-long id, description, or pattern', () => {
    expect(() => compileOne({ id: '' as never })).toThrow(/non-empty string/)
    expect(() => compileOne({ id: 'a'.repeat(121) })).toThrow(/at most 120 characters/)
    expect(() => compileOne({ description: 'x'.repeat(241) })).toThrow(/at most 240 characters/)
    expect(() => compileOne({ pattern: '' as never })).toThrow(/non-empty string/)
    expect(() => compileOne({ pattern: 'a'.repeat(513) })).toThrow(/at most 512 characters/)
  })

  it('refuses a flag other than "i"', () => {
    expect(() => compileOne({ flags: 'm' as never })).toThrow(/only accepted flag is "i"/)
  })

  it('refuses a pattern the regex engine cannot compile even though the profile accepts it', () => {
    expect(() => compileOne({ pattern: 'a{2,1}' })).toThrow(/does not compile/)
  })

  it('refuses a checks value that is not an array, or that repeats a check', () => {
    expect(() => compileOne({ checks: 'luhn' as never })).toThrow(/expected an array of check names/)
    expect(() => compileOne({ checks: ['luhn', 'luhn'] })).toThrow(/the checks repeat/)
  })

  it('refuses an unknown data class', () => {
    expect(() => compileOne({ dataClass: 'secret' as never })).toThrow(/is not a data class/)
  })

  it('refuses a malformed example corpus', () => {
    expect(() => compileOne({ examples: 'nope' as never })).toThrow(/expected an example corpus/)
    expect(() => compileOne({ examples: { matches: [1], ignores: [] } as never })).toThrow(/expected an array of strings/)
  })

  it('names the failing field, what was expected, and what arrived', () => {
    try {
      compileOne({ flags: 'm' as never })
      expect.unreachable('the compiler should have refused the flag')
    } catch (error) {
      expect(error).toBeInstanceOf(RulePackError)
      const pack = error as RulePackError
      expect(pack.field).toBe('rules[0].flags')
      expect(pack.expected).toBe('"i" or absent')
      expect(pack.received).toBe('m')
    }
  })
})

describe('the pattern profile refuses the non-linear classes', () => {
  it('refuses an empty or over-long source', () => {
    expect(patternRejection('')).toBe('the pattern is empty')
    expect(patternRejection('a'.repeat(513))).toMatch(/longer than 512/)
  })

  it('refuses a named group, which the profile does not accept', () => {
    expect(patternRejection('(?<name>x)')).toMatch(/named group/)
  })

  it('refuses unbalanced groups in either direction', () => {
    expect(patternRejection('a)')).toMatch(/unbalanced group/)
    expect(patternRejection('(a')).toMatch(/unbalanced group/)
  })

  it('ignores a literal brace that does not open a repeat', () => {
    expect(patternRejection('a{')).toBeUndefined()
  })

  it('accepts a bounded outer group over a bounded body', () => {
    expect(patternRejection('(a(b)+)x')).toBeUndefined()
  })
})

describe('the structural checks cover their false paths', () => {
  it('rejects an SSN with a missing group', () => {
    expect(isSsn('123')).toBe(false)
  })

  it('rejects an IPv4 octet longer than three digits', () => {
    expect(isIpv4('1234.1.1.1')).toBe(false)
  })
})

describe('the guardrail policy normalizer refuses malformed sections', () => {
  it('refuses categories that are not an object', () => {
    expect(() => normalizeGuardrailPolicy({ categories: 'pii' })).toThrow(
      /must be an object keyed by detector family/,
    )
  })

  it('refuses tenants that are not an object', () => {
    expect(() => normalizeGuardrailPolicy({ tenants: 'acme' })).toThrow(/tenants must be an object/)
  })

  it('treats a tenant without categories as carrying none', () => {
    expect(normalizeGuardrailPolicy({ tenants: { acme: { mode: 'monitor' } } })).toMatchObject({
      tenants: { acme: { mode: 'monitor', categories: {} } },
    })
  })

  it('treats a reasoning section with no mode as empty', () => {
    expect(normalizeGuardrailPolicy({ reasoning: {} })).toMatchObject({ reasoning: {} })
  })
})
