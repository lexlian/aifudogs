// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  abacAttributes,
  conditionsMatch,
  evaluateAbac,
  scopePath,
} from '@aifudogs/gateway-policy'
import type {
  AbacPolicy,
  AbacRule,
  AuthorizationRequest,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'

/**
 * The condition predicates and the two neutral outcomes of the ABAC layer:
 * a model condition without a prefix, a data class that is absent or unknown,
 * a time rule that names only days, and a non-exclusive permit that reports
 * the rule it matched without restricting anything.
 */

/** A scope. */
function scope(overrides: Partial<Scope> = {}): Scope {
  return { orgId: 'acme', ...overrides }
}

/** A subject. */
function subject(overrides: Partial<Subject> = {}): Subject {
  return {
    principalId: 'user-1',
    principalType: 'user',
    scope: scope(),
    roles: [],
    attributes: {},
    ...overrides,
  }
}

/** A request. */
function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    subject: subject(),
    action: 'chat:complete',
    resource: { kind: 'model', id: 'gpt-5', scope: scope(), attributes: {} },
    context: { at: new Date('2026-06-01T12:00:00.000Z') },
    ...overrides,
  }
}

/** A rule. */
function rule(overrides: Partial<AbacRule> = {}): AbacRule {
  return { id: 'r1', effect: 'permit', when: {}, actions: ['chat:complete'], ...overrides }
}

/** A policy over a set of rules. */
function policy(rules: readonly AbacRule[]): AbacPolicy {
  return { rules }
}

describe('the ABAC condition predicates', () => {
  it('matches a model condition that names only a set', () => {
    expect(conditionsMatch({ model: { in: ['gpt-5'] } }, { model: 'gpt-5' })).toBe(true)
    expect(conditionsMatch({ model: { in: ['gpt-5'] } }, { model: 'gpt-4' })).toBe(false)
    expect(conditionsMatch({ model: { prefix: 'gpt-5' } }, { model: 'gpt-4' })).toBe(false)
  })

  it('establishes nothing for an absent data class', () => {
    expect(conditionsMatch({ dataClass: { in: ['public'] } }, {})).toBe(false)
    expect(conditionsMatch({ dataClass: { in: ['public'] } }, { dataClass: 'public' })).toBe(true)
  })

  it('refuses a data class outside the canonical order', () => {
    expect(conditionsMatch({ dataClass: { max: 'bogus' } }, { dataClass: 'public' })).toBe(false)
    expect(conditionsMatch({ dataClass: { max: 'restricted' } }, { dataClass: 'bogus' })).toBe(false)
    expect(conditionsMatch({ dataClass: { max: 'restricted' } }, { dataClass: 'internal' })).toBe(true)
  })

  it('evaluates a day-only time condition without an hour', () => {
    expect(conditionsMatch({ time: { days: [1] } }, { weekday: 1 })).toBe(true)
    expect(conditionsMatch({ time: { days: [1] } }, { weekday: 2 })).toBe(false)
    expect(conditionsMatch({ time: { days: [1] } }, {})).toBe(false)
  })

  it('refuses an hour condition when no hour is produced', () => {
    expect(conditionsMatch({ time: { hours: [[9, 17]] } }, {})).toBe(false)
    expect(conditionsMatch({ time: { hours: [[9, 17]] } }, { hour: 17 })).toBe(false)
    expect(conditionsMatch({ time: { hours: [[9, 17]] } }, { hour: 9 })).toBe(true)
  })

  it('reads the model and data class from the resource attributes', () => {
    const attributes = abacAttributes(request({
      resource: {
        kind: 'model',
        id: 'gpt-5',
        scope: scope({ applicationId: 'app-a' }),
        attributes: { model: 'gpt-5-mini', data_class: 'internal' },
      },
    }))
    expect(attributes.model).toBe('gpt-5-mini')
    expect(attributes.dataClass).toBe('internal')
    // The application falls back to the resource scope when the subject has none.
    expect(attributes.application).toBe('app-a')
  })

  it("prefers the subject's department over the resource's", () => {
    const attributes = abacAttributes(request({
      subject: subject({ scope: scope({ departmentId: 'eng' }) }),
      resource: { kind: 'model', id: 'x', scope: scope({ departmentId: 'legal' }), attributes: {} },
    }))
    expect(attributes.department).toBe('eng')
  })
})

describe('the ABAC layer outcomes', () => {
  it('reports the non-exclusive permit that matched', () => {
    const decision = evaluateAbac(request(), policy([rule({ id: 'chat-grant' })]))
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('abac_permitted')
    expect(decision.rule).toBe('chat-grant')
  })

  it('stays neutral when the policy carries no rule list', () => {
    const decision = evaluateAbac(request(), { rules: undefined } as unknown as AbacPolicy)
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('abac_not_governed')
  })

  it('renders the resource scope path for an audit record', () => {
    expect(scopePath(request({
      resource: { kind: 'model', id: 'x', scope: scope({ departmentId: 'eng' }), attributes: {} },
    }).resource.scope)).toBe('acme/eng')
  })
})
