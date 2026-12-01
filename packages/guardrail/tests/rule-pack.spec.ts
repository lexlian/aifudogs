// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  DATA_CLASS_KEY,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import {
  DEFAULT_RULE_PACK,
  RulePackError,
  compileRulePack,
  defaultRules,
  digestOfRules,
  guardrailPlugin,
  patternRejection,
  scan,
} from '../src/index.ts'
import type { RuleSpec } from '../src/index.ts'

/**
 * The declarative rule pack.
 *
 * The refactor that moved the detectors out of code is only safe if it is
 * **behaviour-preserving**, so the first test pins the compiled pack to the
 * digest the shipped set had before the move. The rest prove the properties an
 * operator-supplied pack has to keep: the profile accepts linear patterns and
 * refuses the exponential ones, every fault names its field, and a new detector
 * family is usable without a code change.
 */

const identity = definePlugin({
  name: 'test.identity',
  phase: 'auth',
  apply(_ctx, hooks) {
    hooks.on('auth', (scope) => {
      scope.assign({ tenant: 'acme', principalId: 'developer', roles: ['admin'] })
    })
  },
})

/** A runtime with the supplied plugins registered. */
async function runtimeWith(plugins: Parameters<GatewayRuntime['use']>[0][]): Promise<GatewayRuntime> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of plugins) runtime.use(plugin)
  await runtime.ready()
  return runtime
}

/** Admit and mint a request scope. */
async function scopeFor(runtime: GatewayRuntime) {
  const outcome = await runtime.admit({
    requestId: 'req-1',
    headers: {},
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  return (await createRequestScope(new Context(), {
    requestId: 'req-1',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })).scope
}

/** A request the runtime can run. */
function request(content: string): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content }],
    stream: true,
    metadata: new Map(),
  }
}

describe('the shipped rule pack', () => {
  it('compiles to the rule set the code held before the move', () => {
    // Pinned from 893e298, before `rules.ts` became data. A changed digest is a
    // deliberate rule change, never an accident of the refactor.
    expect(defaultRules()).toHaveLength(19)
    expect(digestOfRules(defaultRules())).toBe('rules-v1:ae2d6e1daf86')
  })

  it('declares a positive and a negative example for every rule', () => {
    for (const rule of defaultRules()) {
      expect(rule.examples, rule.id).toBeDefined()
      expect(rule.examples!.matches.length, rule.id).toBeGreaterThan(0)
      expect(rule.examples!.ignores.length, rule.id).toBeGreaterThan(0)
    }
  })

  it('matches every positive example and no negative one', () => {
    for (const rule of defaultRules()) {
      for (const value of rule.examples!.matches) {
        const fired = scan(value).filter(match => match.ruleId === rule.id)
        expect(fired.length, `${rule.id} should match "${value}"`).toBeGreaterThan(0)
      }
      for (const value of rule.examples!.ignores) {
        const fired = scan(value).filter(match => match.ruleId === rule.id)
        expect(fired, `${rule.id} should ignore "${value}"`).toEqual([])
      }
    }
  })

  it('keeps the closed categories the shipped pack declares', () => {
    const categories = [...new Set(defaultRules().map(rule => rule.category))].sort()
    expect(categories).toEqual(['pii', 'secret'])
  })
})

describe('the rule compiler', () => {
  const base: RuleSpec = {
    id: 'pii.example',
    category: 'pii',
    description: 'An example.',
    pattern: '\\bEXAMPLE\\b',
  }

  it('refuses a duplicate id', () => {
    expect(() => compileRulePack([base, base])).toThrow(RulePackError)
    expect(() => compileRulePack([base, base])).toThrow(/declared twice/)
  })

  it('refuses an unnamespaced id and an unknown category shape', () => {
    expect(() => compileRulePack([{ ...base, id: 'example' }])).toThrow(/not namespaced/)
    expect(() => compileRulePack([{ ...base, category: 'PII' }])).toThrow(/not a detector family/)
  })

  it('refuses a check this build does not implement', () => {
    expect(() => compileRulePack([{ ...base, checks: ['mod97' as never] }])).toThrow(/not one this build implements/)
  })

  it('names the field and what it expected', () => {
    try {
      compileRulePack([{ ...base, checks: ['luhn', 'nope' as never] }])
      expect.unreachable('the pack should not compile')
    } catch (error) {
      const fault = error as RulePackError
      expect(fault.field).toBe('rules[0].checks[1]')
      expect(fault.expected).toContain('luhn')
      expect(fault.received).toBe('nope')
    }
  })

  it('refuses an unsafe pattern before it can reach a request', () => {
    expect(() => compileRulePack([{ ...base, pattern: '(a+)+$' }])).toThrow(/nests an unbounded quantifier/)
    expect(() => compileRulePack([{ ...base, pattern: '(a)\\1' }])).toThrow(/backreference/)
    expect(() => compileRulePack([{ ...base, pattern: '(?<=a)b' }])).toThrow(/lookbehind/)
    expect(() => compileRulePack([{ ...base, pattern: 'a{1,99999}' }])).toThrow(/repeats more than/)
  })

  it('accepts a bounded repeat over a quantified body', () => {
    // The shipped card rule is this shape; it is linear because the outer bound
    // caps the work.
    expect(patternRejection('\\b\\d(?:[ -]?\\d){12,18}\\b')).toBeUndefined()
    expect(patternRejection('\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b')).toBeUndefined()
  })

  it('moves the digest when a rule declares a data class', () => {
    const plain = compileRulePack([base])
    const declared = compileRulePack([{ ...base, dataClass: 'restricted' }])
    expect(digestOfRules(plain)).not.toBe(digestOfRules(declared))
  })

  it('accepts a rule file that adds a new detector family', () => {
    const rules = compileRulePack([
      ...DEFAULT_RULE_PACK,
      {
        id: 'credentials.employee-number',
        category: 'credentials',
        description: 'An internal employee number.',
        pattern: '\\bEMP-\\d{6}\\b',
        dataClass: 'restricted',
      },
    ])
    expect(rules.map(rule => rule.category)).toContain('credentials')
    expect(scan('badge EMP-123456', rules).map(match => match.ruleId)).toContain('credentials.employee-number')
  })
})

describe('open categories carry the declared data class', () => {
  it('classifies a new family from its rule, not from the category name', async () => {
    const rules = compileRulePack([
      {
        id: 'credentials.employee-number',
        category: 'credentials',
        description: 'An internal employee number.',
        pattern: '\\bEMP-\\d{6}\\b',
        dataClass: 'restricted',
      },
    ])
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor', rules })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('badge EMP-123456'), ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBe('restricted')
  })

  it('still treats a secret-category hit as restricted when no class is declared', async () => {
    const rules = compileRulePack([
      {
        id: 'secret.example',
        category: 'secret',
        description: 'An example secret.',
        pattern: '\\bSEKRIT-\\d{6}\\b',
      },
    ])
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor', rules })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('key SEKRIT-123456'), ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBe('restricted')
  })

  it('classifies an unknown-family hit as confidential by default', async () => {
    const rules = compileRulePack([
      {
        id: 'custom.internal-code',
        category: 'custom',
        description: 'An internal code.',
        pattern: '\\bCODE-\\d{6}\\b',
      },
    ])
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor', rules })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('ref CODE-123456'), ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBe('confidential')
  })
})
