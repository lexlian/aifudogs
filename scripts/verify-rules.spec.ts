// SPDX-License-Identifier: Apache-2.0
/**
 * The rule-pack gate's own tests.
 *
 * The shipped pack must pass, and each problem class must fail on a small
 * synthetic pack — a gate nobody has seen fail is a gate that may be a no-op
 * (a gate nobody has seen fail may be a no-op). `scan` takes an explicit rules array, so the fixture
 * runs against exactly the rules under test.
 */

import { describe, expect, it } from 'vitest'
import { defaultRules } from '@aifudogs/gateway-guardrail'
import type { GuardrailRule } from '@aifudogs/gateway-guardrail'
import { checkRulePack } from './verify-rules.ts'

/** A rule that fires on `EXAMPLE-123` and not on `EXAMPLE-12`. */
function rule(overrides: Partial<GuardrailRule> = {}): GuardrailRule {
  return {
    id: 'pii.example',
    category: 'pii',
    description: 'An example.',
    pattern: /\bEXAMPLE-\d{3}\b/,
    examples: { matches: ['EXAMPLE-123'], ignores: ['EXAMPLE-12'] },
    ...overrides,
  }
}

describe('the shipped pack', () => {
  it('has no problems', () => {
    expect(checkRulePack(defaultRules())).toEqual([])
  })
})

describe('the structural checks', () => {
  it('reports a duplicate rule id', () => {
    const problems = checkRulePack([rule(), rule()])
    expect(problems.some(problem => /declared more than once/.test(problem))).toBe(true)
  })

  it('reports an id that is not namespaced', () => {
    const problems = checkRulePack([rule({ id: 'example' })])
    expect(problems.some(problem => /not a well-formed rule id/.test(problem))).toBe(true)
  })

  it('reports a malformed category', () => {
    const problems = checkRulePack([rule({ category: 'PII' })])
    expect(problems.some(problem => /not a well-formed category/.test(problem))).toBe(true)
  })

  it('reports a rule with no examples', () => {
    const bare: GuardrailRule = {
      id: 'pii.example',
      category: 'pii',
      description: 'An example.',
      pattern: /\bEXAMPLE-\d{3}\b/,
    }
    expect(checkRulePack([bare])).toEqual(['pii.example: declares no examples'])
  })

  it('reports an empty matches or ignores list', () => {
    const noMatches = checkRulePack([
      rule({ examples: { matches: [], ignores: ['EXAMPLE-12'] } }),
    ])
    expect(noMatches.some(problem => /declares no match example/.test(problem))).toBe(true)

    const noIgnores = checkRulePack([
      rule({ examples: { matches: ['EXAMPLE-123'], ignores: [] } }),
    ])
    expect(noIgnores.some(problem => /declares no ignore example/.test(problem))).toBe(true)
  })
})

describe('the declared corpus', () => {
  it('reports a match example that does not fire the rule', () => {
    const problems = checkRulePack([
      rule({ examples: { matches: ['NOPE-123'], ignores: ['EXAMPLE-12'] } }),
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('the match example "NOPE-123" does not fire the rule')
  })

  it('reports an ignore example that fires the rule', () => {
    const problems = checkRulePack([
      rule({ examples: { matches: ['EXAMPLE-123'], ignores: ['EXAMPLE-123'] } }),
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('the ignore example "EXAMPLE-123" fires the rule')
  })

  it('accepts a well-formed rule', () => {
    expect(checkRulePack([rule()])).toEqual([])
  })
})
