// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import {
  DEFAULT_ROLES,
  PolicyEvaluator,
  compilePolicyBundle,
} from '@aifudogs/gateway-policy'
import type { AuthorizationRequest, PolicyDocument, Scope, Subject } from '@aifudogs/gateway-policy'

/**
 * The evaluator's lifecycle: the two ways a bundle is refused, the bundle it
 * reports as active, the RBAC engine it can be built over, and the deepest
 * granted scope the control plane resolves a delegated admin against.
 */

const signer = createHmacSigner('test-secret')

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

/** The authoring document: one grant per depth for `user-1`. */
function document(overrides: Partial<PolicyDocument> = {}): PolicyDocument {
  return {
    // Model groups v2: no default role grants a data-plane operation. These
    // cases test the evaluator, so the suite declares its own model role.
    roles: Object.values({
      ...DEFAULT_ROLES,
      agent: { name: 'agent', actions: ['chat:complete'], resources: ['*'] },
    }).map(role => ({
      name: role.name,
      actions: role.actions,
      resources: role.resources,
    })),
    grants: [
      { principalId: 'user-1', role: 'agent', scope: 'acme' },
      { principalId: 'user-1', role: 'viewer', scope: 'acme/eng' },
      { principalId: 'user-1', role: 'admin', scope: 'acme/eng/platform' },
      { principalId: 'user-2', role: 'admin', scope: 'other' },
    ],
    denies: [],
    abac: [],
    ...overrides,
  }
}

describe('building the data-plane evaluator', () => {
  it('accepts a bundle without verifying it when no signer is configured', async () => {
    const bundle = compilePolicyBundle(1, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    const evaluator = await PolicyEvaluator.create(bundle)
    expect(evaluator.authorize(request()).allowed).toBe(true)
  })

  it('refuses a bundle that carries no compiled policy', async () => {
    const bundle = {
      version: 1,
      generation: 'gen_1_none',
      config: { keys: [] },
      compiledAt: '2026-06-01T00:00:00.000Z',
      signature: 'unsigned',
    }
    await expect(PolicyEvaluator.create(bundle)).rejects.toThrow(/carries no compiled policy/)
  })

  it('reports the bundle it enforces as the active bundle', async () => {
    const bundle = compilePolicyBundle(2, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    expect(evaluator.activeBundle).toBe(bundle)
    expect(evaluator.generation).toBe(bundle.generation)
  })

  it('can be built over the Casbin engine', async () => {
    const bundle = compilePolicyBundle(1, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    const evaluator = await PolicyEvaluator.create(bundle, { signer, engine: 'casbin' })
    const decision = evaluator.authorize(request())
    expect(evaluator.name).toBe('casbin')
    expect(decision.allowed).toBe(true)
    expect(decision.engine).toBe('casbin')
  })
})

describe('the effective scope of a delegated admin', () => {
  it('resolves the deepest grant in the organization', async () => {
    const evaluator = await PolicyEvaluator.create(
      compilePolicyBundle(1, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' }),
      { signer },
    )
    expect(evaluator.effectiveScope('user-1', 'acme')).toEqual({
      orgId: 'acme',
      orgUnitId: 'platform',
      path: 'acme/eng/platform',
    })
    // The deepest grant in a different organization is not mixed in.
    expect(evaluator.effectiveScope('user-2', 'acme')).toBeUndefined()
    expect(evaluator.effectiveScope('user-2', 'other')).toEqual({
      orgId: 'other',
      orgUnitId: 'other',
      path: 'other',
    })
  })

  it('returns nothing for a principal with no grant in the organization', async () => {
    const evaluator = await PolicyEvaluator.create(
      compilePolicyBundle(1, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' }),
      { signer },
    )
    expect(evaluator.effectiveScope('stranger', 'acme')).toBeUndefined()
  })

  it('keeps a single grant when the principal holds only one', async () => {
    const evaluator = await PolicyEvaluator.create(
      compilePolicyBundle(1, document({
        grants: [{ principalId: 'user-1', role: 'agent', scope: 'acme/sales' }],
      }), signer, { compiledAt: '2026-06-01T00:00:00.000Z' }),
      { signer },
    )
    expect(evaluator.effectiveScope('user-1', 'acme')).toEqual({
      orgId: 'acme',
      orgUnitId: 'sales',
      path: 'acme/sales',
    })
  })
})
