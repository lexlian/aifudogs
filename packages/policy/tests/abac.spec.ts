import { describe, expect, it } from 'vitest'
import { DATA_CLASS_ORDER, evaluateAbac, localTime } from '@aifudogs/gateway-policy'
import type {
  AbacPolicy,
  AbacRule,
  AuthorizationRequest,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'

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

describe('the ABAC rule set', () => {
  it('leaves an action no rule names alone', () => {
    const decision = evaluateAbac(request({ action: 'key:issue' }), policy([
      rule({ id: 'chat-only', actions: ['chat:complete'] }),
    ]))
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('abac_not_governed')
  })

  it('denies an exclusive-permit action with no matching permit', () => {
    const decision = evaluateAbac(request(), policy([
      rule({ id: 'eng-only', exclusive: true, when: { department: { in: ['eng'] } } }),
    ]))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('abac_no_permit')
  })

  it('permits an exclusive-permit action with a matching permit', () => {
    const decision = evaluateAbac(
      request({ subject: subject({ scope: scope({ departmentId: 'eng' }) }) }),
      policy([rule({ id: 'eng-only', exclusive: true, when: { department: { in: ['eng'] } } })]),
    )
    expect(decision.allowed).toBe(true)
    expect(decision.rule).toBe('eng-only')
  })

  it('does not let a non-exclusive permit restrict anything', () => {
    const decision = evaluateAbac(request(), policy([
      rule({ id: 'eng-only', when: { department: { in: ['eng'] } } }),
    ]))
    expect(decision.allowed).toBe(true)
  })

  it('lets a forbid override a permit', () => {
    const decision = evaluateAbac(
      request({
        subject: subject({ scope: scope({ departmentId: 'legal' }) }),
        context: { at: new Date('2026-06-01T12:00:00.000Z'), model: 'legal-image-v2' },
      }),
      policy([
        rule({ id: 'any-chat', when: {} }),
        rule({ id: 'no-images', effect: 'forbid', when: { model: { prefix: 'legal-image' } } }),
      ]),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.rule).toBe('no-images')
  })

  it('applies a forbid rule that names no action to every action', () => {
    const decision = evaluateAbac(
      request({
        action: 'key:issue',
        context: { at: new Date('2026-06-01T12:00:00.000Z'), model: 'legal-image-v2' },
      }),
      policy([rule({ id: 'global-stop', effect: 'forbid', when: { model: { prefix: 'legal-image' } }, actions: undefined })]),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.rule).toBe('global-stop')
  })

  it('reads the model from the request context', () => {
    const decision = evaluateAbac(
      request({ context: { at: new Date('2026-06-01T12:00:00.000Z'), model: 'legal-image-v2' } }),
      policy([rule({ id: 'no-images', effect: 'forbid', when: { model: { prefix: 'legal-image' } } })]),
    )
    expect(decision.allowed).toBe(false)
  })

  it('falls back to the resource scope for the department attribute', () => {
    const decision = evaluateAbac(
      request({ resource: { kind: 'model', id: 'x', scope: scope({ departmentId: 'eng' }), attributes: {} } }),
      policy([rule({ id: 'eng-only', exclusive: true, when: { department: { in: ['eng'] } } })]),
    )
    expect(decision.allowed).toBe(true)
  })

  it('honours a business-hours rule', () => {
    const business = policy([rule({
      id: 'business-hours',
      exclusive: true,
      when: { time: { hours: [[9, 17]], days: [1, 2, 3, 4, 5], timezone: 'UTC' } },
    })])
    const inside = evaluateAbac(request({ context: { at: new Date('2026-06-01T12:00:00.000Z') } }), business)
    const outside = evaluateAbac(request({ context: { at: new Date('2026-06-01T22:00:00.000Z') } }), business)
    const weekend = evaluateAbac(request({ context: { at: new Date('2026-06-06T12:00:00.000Z') } }), business)
    expect(inside.allowed).toBe(true)
    expect(outside.allowed).toBe(false)
    expect(weekend.allowed).toBe(false)
  })

  it('honours a wrapping business-hours range', () => {
    const night = policy([rule({ id: 'night', exclusive: true, when: { time: { hours: [[22, 6]], timezone: 'UTC' } } })])
    expect(evaluateAbac(request({ context: { at: new Date('2026-06-01T23:00:00.000Z') } }), night).allowed).toBe(true)
    expect(evaluateAbac(request({ context: { at: new Date('2026-06-01T12:00:00.000Z') } }), night).allowed).toBe(false)
  })

  it('orders the data classes', () => {
    const confidential = policy([rule({
      id: 'at-most-internal',
      exclusive: true,
      when: { dataClass: { max: 'internal' } },
    })])
    const inside = evaluateAbac(request({ context: { at: new Date(), dataClass: 'internal' } }), confidential)
    const outside = evaluateAbac(request({ context: { at: new Date(), dataClass: 'restricted' } }), confidential)
    expect(inside.allowed).toBe(true)
    expect(outside.allowed).toBe(false)
    expect(DATA_CLASS_ORDER.indexOf('confidential')).toBeGreaterThan(DATA_CLASS_ORDER.indexOf('internal'))
  })

  it('applies an application rule', () => {
    const ruleSet = policy([rule({ id: 'app-a-only', exclusive: true, when: { application: { in: ['app-a'] } } })])
    const decision = evaluateAbac(
      request({ subject: subject({ scope: scope({ applicationId: 'app-a' }) }) }),
      ruleSet,
    )
    expect(decision.allowed).toBe(true)
    const other = evaluateAbac(
      request({ subject: subject({ scope: scope({ applicationId: 'app-b' }) }) }),
      ruleSet,
    )
    expect(other.allowed).toBe(false)
  })

  it('excludes a value named by notIn', () => {
    const ruleSet = policy([rule({ id: 'not-legal', exclusive: true, when: { department: { notIn: ['legal'] } } })])
    expect(evaluateAbac(request({ subject: subject({ scope: scope({ departmentId: 'eng' }) }) }), ruleSet).allowed).toBe(true)
    expect(evaluateAbac(request({ subject: subject({ scope: scope({ departmentId: 'legal' }) }) }), ruleSet).allowed).toBe(false)
  })

  it('establishes nothing for an absent attribute', () => {
    const ruleSet = policy([rule({ id: 'not-legal', exclusive: true, when: { department: { notIn: ['legal'] } } })])
    expect(evaluateAbac(request(), ruleSet).allowed).toBe(false)
  })

  it('reads the local time in the rule timezone', () => {
    const { hour, weekday } = localTime(new Date('2026-06-01T23:30:00.000Z'), 'Asia/Tokyo')
    expect(hour).toBe(8)
    expect(weekday).toBe(2)
  })

  it('falls back to UTC for an unknown timezone', () => {
    const { hour } = localTime(new Date('2026-06-01T23:30:00.000Z'), 'Not/AZone')
    expect(hour).toBe(23)
  })

  it('follows the deny-by-default table over every rule combination (property)', () => {
    // Every subset of four rules is exercised. The invariant is the one that
    // matters for the layer: a matching forbid always denies, and an
    // exclusive permit that does not match denies as well.
    const rules: AbacRule[] = [
      rule({ id: 'a', exclusive: true, when: { department: { in: ['eng'] } } }),
      rule({ id: 'b', exclusive: true, when: { model: { in: ['gpt-5'] } } }),
      rule({ id: 'c', effect: 'forbid', when: { dataClass: { in: ['restricted'] } } }),
      rule({ id: 'd', effect: 'forbid', when: { department: { in: ['legal'] } } }),
    ]
    const attributes = { department: 'eng', model: 'gpt-5', dataClass: 'restricted' }
    /** A local reference matcher, independent of the implementation. */
    const matches = (entry: AbacRule): boolean => {
      const when = entry.when
      if (when.department !== undefined) {
        const value = attributes.department
        if (value === undefined) return false
        if (when.department.in !== undefined && !when.department.in.includes(value)) return false
        if (when.department.notIn !== undefined && when.department.notIn.includes(value)) return false
      }
      if (when.model !== undefined) {
        const value = attributes.model
        if (value === undefined) return false
        if (when.model.in !== undefined && !when.model.in.includes(value)) return false
      }
      if (when.dataClass !== undefined) {
        const value = attributes.dataClass
        if (value === undefined) return false
        if (when.dataClass.in !== undefined && !when.dataClass.in.includes(value)) return false
      }
      return true
    }
    for (let mask = 0; mask < 1 << rules.length; mask++) {
      const subset = rules.filter((_entry, index) => (mask & (1 << index)) !== 0)
      const decision = evaluateAbac(request({
        subject: subject({ scope: scope({ departmentId: 'eng' }) }),
        context: { at: new Date('2026-06-01T12:00:00.000Z'), model: 'gpt-5', dataClass: 'restricted' },
      }), policy(subset))
      const matched = subset.filter(matches)
      const hasForbid = matched.some(entry => entry.effect === 'forbid')
      const exclusive = subset.filter(entry => entry.effect === 'permit' && entry.exclusive === true)
      const hasPermit = exclusive.some(entry => matches(entry))
      if (hasForbid) {
        expect(decision.allowed, `mask=${mask}`).toBe(false)
      } else if (exclusive.length > 0) {
        expect(decision.allowed, `mask=${mask}`).toBe(hasPermit)
      } else {
        expect(decision.allowed, `mask=${mask}`).toBe(true)
      }
    }
  })
})
