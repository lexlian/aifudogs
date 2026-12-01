// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { FEDERATED_RULE_FIELDS } from '../src/entitlement.ts'
import type {
  EveryFederatedRuleFieldIsListed,
  FederatedEntitlementRule,
} from '../src/entitlement.ts'

/**
 * The field tuple is the compile-time seam shared with the CLI's strict config
 * validator. `FederatedRuleFieldsAreComplete` makes a newly added rule field a
 * build error until it is listed here; this test pins the tuple's runtime
 * contents and the `keyof` coverage so the assertion cannot rot unnoticed.
 */

describe('FEDERATED_RULE_FIELDS', () => {
  it('lists every field of the rule shape', () => {
    // Compile-time assertion: a missing key makes this `false`, failing assignment.
    const complete: EveryFederatedRuleFieldIsListed = true
    expect(complete).toBe(true)
    expect([...FEDERATED_RULE_FIELDS]).toEqual([
      'claim', 'values', 'models', 'virtualModels', 'groups', 'operations',
    ])
  })

  it('matches the keys of a rule carrying every declared field', () => {
    const rule: FederatedEntitlementRule = {
      claim: 'groups',
      values: ['llm-users'],
      models: ['openai/gpt-4o'],
      virtualModels: ['v_chat'],
      groups: ['v_chat'],
      operations: ['chat:complete'],
    }
    expect([...Object.keys(rule)].sort()).toEqual([...FEDERATED_RULE_FIELDS].sort())
  })
})
