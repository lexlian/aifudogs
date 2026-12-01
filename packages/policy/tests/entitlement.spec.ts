// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { evaluateEntitlement } from '@aifudogs/gateway-policy'
import type { EntitlementRequest, Operation } from '@aifudogs/gateway-policy'

/**
 * The entitlement truth table (virtual models v3 §4, contract §5).
 *
 * The order is the design's: pair, then operation, then capability. These cases
 * assert the reason, which the policy plugin maps to the contract's error code.
 */

/** A pair the key holds. */
const PAIR = { provider: 'p1', model: 'chat' }

/** A request with the common facts filled in. */
function request(overrides: Partial<EntitlementRequest> = {}): EntitlementRequest {
  return {
    pairs: [PAIR],
    operations: ['chat:complete'],
    capabilities: ['chat'],
    requested: { kind: 'provider', segment: 'p1', model: 'chat' },
    operation: 'chat:complete',
    ...overrides,
  }
}

describe('the entitlement truth table', () => {
  it('row 1: no pair → no_covering_grant, whatever the operation', () => {
    expect(evaluateEntitlement(request({ pairs: [] })))
      .toEqual({ allowed: false, reason: 'no_covering_grant' })
    // The pair check comes first: a missing operation does not change the
    // answer when the model itself is not held.
    expect(evaluateEntitlement(request({ pairs: [], operations: [] })))
      .toEqual({ allowed: false, reason: 'no_covering_grant' })
  })

  it('row 2: pair held, operation missing → role_lacks_permission', () => {
    expect(evaluateEntitlement(request({ operations: ['messages:complete'] })))
      .toEqual({ allowed: false, reason: 'role_lacks_permission' })
  })

  it('row 3: pair and operation held, capability missing → capability', () => {
    expect(evaluateEntitlement(request({ capabilities: ['embedding'] })))
      .toEqual({ allowed: false, reason: 'capability' })
  })

  it('row 4: pair, operation and capability → allow', () => {
    expect(evaluateEntitlement(request())).toEqual({ allowed: true })
  })
})

describe('pair scope', () => {
  it('matches the provider and the model exactly', () => {
    expect(evaluateEntitlement(request({
      pairs: [{ provider: 'p2', model: 'chat' }],
    }))).toEqual({ allowed: false, reason: 'no_covering_grant' })
    expect(evaluateEntitlement(request({
      pairs: [{ provider: 'p1', model: 'other' }],
    }))).toEqual({ allowed: false, reason: 'no_covering_grant' })
  })

  it('accepts a virtual-model address when the caller has already filtered its pairs', () => {
    expect(evaluateEntitlement(request({
      requested: { kind: 'virtual_model', segment: 'v_chat' },
    }))).toEqual({ allowed: true })
  })

  it('accepts a virtual-model address over several models, because the ref is the grant', () => {
    // The caller has checked `virtualModels[]` and intersected the VM's ring
    // with the key's `M`; any non-empty remainder is the grant, whatever the
    // models are. A direct pair is never a substitute — that check is the
    // caller's, before this function runs.
    expect(evaluateEntitlement(request({
      requested: { kind: 'virtual_model', segment: 'v_chat' },
      pairs: [
        { provider: 'p1', model: 'chat' },
        { provider: 'p2', model: 'embed' },
      ],
      capabilities: ['chat', 'embedding'],
    }))).toEqual({ allowed: true })
  })

  it('refuses a virtual-model address whose filtered pairs are empty', () => {
    expect(evaluateEntitlement(request({
      requested: { kind: 'virtual_model', segment: 'v_chat' },
      pairs: [],
    }))).toEqual({ allowed: false, reason: 'no_covering_grant' })
  })

  it('skips the pair check for a key-scoped operation', () => {
    expect(evaluateEntitlement(request({
      pairs: [],
      operations: ['files:write'],
      operation: 'files:write',
      capabilities: [],
    }))).toEqual({ allowed: true })
    expect(evaluateEntitlement(request({
      pairs: [],
      operations: [],
      operation: 'batches:create',
      capabilities: [],
    }))).toEqual({ allowed: false, reason: 'role_lacks_permission' })
  })

  it('requires the pair for fine_tuning, which names a model (Q28)', () => {
    expect(evaluateEntitlement(request({
      pairs: [],
      operations: ['fine_tuning:create'],
      operation: 'fine_tuning:create',
    }))).toEqual({ allowed: false, reason: 'no_covering_grant' })
    expect(evaluateEntitlement(request({
      operations: ['fine_tuning:create'],
      operation: 'fine_tuning:create',
      capabilities: [],
    }))).toEqual({ allowed: true })
  })

  it('skips the capability check when the operation requires none', () => {
    expect(evaluateEntitlement(request({
      operations: ['tokenize:count'],
      operation: 'tokenize:count',
      capabilities: [],
    }))).toEqual({ allowed: true })
  })
})

describe('the All grant', () => {
  it('grants a pair-scoped operation but not a gateway one', () => {
    expect(evaluateEntitlement(request({ operations: ['All'] }))).toEqual({ allowed: true })
    expect(evaluateEntitlement(request({
      operations: ['All'],
      operation: 'files:write',
      pairs: [],
      capabilities: [],
    }))).toEqual({ allowed: false, reason: 'role_lacks_permission' })
  })

  it('grants discovery, because an OpenAI-compatible client asks for it first', () => {
    expect(evaluateEntitlement(request({
      operations: ['All'],
      operation: 'models:list',
      pairs: [],
    }))).toEqual({ allowed: true })
    // A narrow key still needs it named: discovery is not implied by a model
    // operation.
    expect(evaluateEntitlement(request({
      operations: ['chat:complete'],
      operation: 'models:list',
      pairs: [],
    }))).toEqual({ allowed: false, reason: 'role_lacks_permission' })
  })

  it('honours an explicit gateway operation', () => {
    expect(evaluateEntitlement(request({
      operations: ['files:read'],
      operation: 'files:read',
      pairs: [],
      capabilities: [],
    }))).toEqual({ allowed: true })
  })
})

describe('operation coverage', () => {
  it('is case-exact at evaluation time: normalisation is a storage rule', () => {
    // The plugin normalises before it calls this function; a raw uppercase
    // grant is not silently accepted here.
    expect(evaluateEntitlement(request({
      operations: ['CHAT:COMPLETE' as Operation],
    }))).toEqual({ allowed: false, reason: 'role_lacks_permission' })
  })
})
