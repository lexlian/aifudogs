// SPDX-License-Identifier: Apache-2.0
/**
 * The compiled pattern is reused across scans (F-fix A).
 *
 * `scan` used to allocate a fresh `RegExp` for every rule on every call under
 * the claim that a caller's `lastIndex` could otherwise leak between requests.
 * `String.prototype.matchAll` clones the regexp it is given and never mutates
 * the source's `lastIndex`, so the clone was unnecessary. These tests pin the
 * two properties that matter: the matches are unchanged, and scanning the same
 * text twice with the same compiled rules yields the same result.
 */

import { describe, expect, it } from 'vitest'
import type { GuardrailRule } from '../src/rules/index.ts'
import { compileRulePack, defaultRules, scan } from '../src/rules/index.ts'

/** A corpus that fires several shipped detectors at once. */
const CORPUS = 'mail alice@example.com addr 10.0.0.1 card 4111 1111 1111 1111'

describe('compiled guardrail patterns are reused across scans', () => {
  it('produces identical matches when the same compiled rules scan the same text twice', () => {
    const rules = defaultRules()
    const first = scan(CORPUS, rules)
    const second = scan(CORPUS, rules)

    expect(first).toEqual(second)
    expect(first).not.toHaveLength(0)
    expect(first.map(match => match.ruleId)).toEqual(expect.arrayContaining(['pii.email', 'pii.ipv4']))
  })

  it('leaves every compiled pattern lastIndex untouched by a scan', () => {
    const rules = compileRulePack([{
      id: 'test.token',
      category: 'pii',
      description: 'A detector for one repeated token.',
      pattern: 'PROBE',
    }])
    const rule = rules[0]!
    expect(rule.pattern.flags).toContain('g')

    const text = 'PROBE first PROBE second'
    const expected = [
      { ruleId: 'test.token', category: 'pii', start: 0, end: 5, value: 'PROBE' },
      { ruleId: 'test.token', category: 'pii', start: 12, end: 17, value: 'PROBE' },
    ]
    expect(scan(text, rules)).toEqual(expected)
    expect(rule.pattern.lastIndex).toBe(0)
    expect(scan(text, rules)).toEqual(expected)
    expect(rule.pattern.lastIndex).toBe(0)
  })

  it('still accepts a hand-built non-global pattern without changing the match', () => {
    // A caller may construct a rule by hand; the non-global regexp must be
    // normalized once rather than rejected by matchAll.
    const rule: GuardrailRule = {
      id: 'x.literal',
      category: 'pii',
      description: 'literal',
      pattern: /abc/,
    }
    expect(scan('xxabcxx', [rule]).map(match => match.ruleId)).toEqual(['x.literal'])
    expect(scan('xxabcxx', [rule]).map(match => match.ruleId)).toEqual(['x.literal'])
  })
})
