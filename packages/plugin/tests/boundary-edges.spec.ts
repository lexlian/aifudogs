// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  assertPhaseDeclaration,
  BOUNDARY_MAX_BYTES,
  BOUNDARY_PROTOCOL,
  BOUNDARY_VERSION,
  canonicalJson,
  createAdmissionScope,
  decodeEnvelope,
  DATA_CLASS_KEY,
  DEFAULT_FAILURE_POLICY,
  encodeRequestView,
  isFailurePolicy,
  parseDecision,
  resolvePolicy,
} from '@aifudogs/gateway-plugin'
import type { Phase, Tier2RequestView } from '@aifudogs/gateway-plugin'

/**
 * The edges of the A1/A2/A6/A8 boundaries.
 *
 * Each case is a refusal or a default the shipped path relies on: a signed
 * payload that is edited must not verify, a decision that is missing a field
 * must not become an `allow`, and an admission that already authenticated must
 * not authenticate twice.
 */

describe('the config-bundle boundary', () => {
  it('canonicalizes arrays and scalars without reordering them', () => {
    expect(canonicalJson([{ b: 1, a: 2 }, null])).toBe('[{"a":2,"b":1},null]')
    expect(canonicalJson(42)).toBe('42')
  })
})

describe('the tier 2 decision boundary', () => {
  it('refuses a request view over the byte budget', () => {
    const view: Tier2RequestView = {
      requestId: 'req-1',
      tenant: 'acme',
      model: 'mock-chat',
      phase: 'route',
      body: { filler: 'x'.repeat(BOUNDARY_MAX_BYTES) },
    }

    expect(() => encodeRequestView(view)).toThrow(/exceeds the 65536-byte boundary/)
  })

  it('refuses an oversized byte envelope without decoding it', () => {
    expect(decodeEnvelope(new Uint8Array(BOUNDARY_MAX_BYTES + 1))).toBeNull()
  })

  it('decodes a valid byte envelope', () => {
    const raw = new TextEncoder().encode(JSON.stringify({
      protocol: BOUNDARY_PROTOCOL,
      version: BOUNDARY_VERSION,
      payload: { action: 'allow' },
    }))

    expect(decodeEnvelope(raw)?.payload).toEqual({ action: 'allow' })
  })

  it('treats a block without a reason as a malformed decision', () => {
    const envelope = { protocol: BOUNDARY_PROTOCOL, version: BOUNDARY_VERSION, payload: { action: 'block' } }

    expect(parseDecision(JSON.stringify(envelope))).toEqual({
      action: 'error',
      code: 'malformed_decision',
      message: 'a block decision needs a string reason',
    })
  })

  it('treats a redact with non-string fields as a malformed decision', () => {
    const envelope = {
      protocol: BOUNDARY_PROTOCOL,
      version: BOUNDARY_VERSION,
      payload: { action: 'redact', field: 1, value: '***' },
    }

    expect(parseDecision(JSON.stringify(envelope))).toEqual({
      action: 'error',
      code: 'malformed_decision',
      message: 'a redact decision needs string field and value',
    })
  })

  it('fills in unspecified fields of an error decision', () => {
    const envelope = { protocol: BOUNDARY_PROTOCOL, version: BOUNDARY_VERSION, payload: { action: 'error' } }

    expect(parseDecision(JSON.stringify(envelope))).toEqual({
      action: 'error',
      code: 'unspecified',
      message: 'unspecified plugin error',
    })
  })
})

describe('the phase declaration', () => {
  it('rejects a plugin that declares no phase', () => {
    expect(() => assertPhaseDeclaration('empty', [])).toThrow(/at least one phase/)
  })

  it('rejects a phase declared twice', () => {
    expect(() => assertPhaseDeclaration('twice', ['route', 'route'])).toThrow(/"route" is declared twice/)
  })

  it('rejects a name that is not a phase', () => {
    expect(() => assertPhaseDeclaration('bogus', ['nope' as Phase])).toThrow(/is not a phase/)
  })
})

describe('the admission view', () => {
  const input = {
    requestId: 'req-1',
    headers: {},
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data' as const,
  }

  it('refuses a second principal on one request', () => {
    const admission = createAdmissionScope(input)
    admission.scope.assign({ tenant: 'acme', principalId: 'first' })

    expect(() => admission.scope.assign({ tenant: 'beta', principalId: 'second' }))
      .toThrow(/already authenticated as "first"/)
    // A principal without an id is named by its tenant in the refusal.
    const anonymousId = createAdmissionScope(input)
    anonymousId.scope.assign({ tenant: 'acme' })
    expect(() => anonymousId.scope.assign({ tenant: 'beta' }))
      .toThrow(/already authenticated as "acme"/)
  })

  it('refuses a principal with no tenant', () => {
    const admission = createAdmissionScope(input)

    expect(() => admission.scope.assign({ tenant: '' })).toThrow(/must name a tenant/)
  })

  it('disables a plugin once and records the degradation', () => {
    const admission = createAdmissionScope(input)

    admission.scope.disable('guard', 'first reason')
    admission.scope.disable('guard', 'second reason')

    const state = admission.state()
    expect(admission.scope.isDisabled('guard')).toBe(true)
    expect(state.disabled.size).toBe(1)
    expect(state.degradations.map(entry => entry.reason)).toEqual(['first reason', 'second reason'])
  })

  it('carries per-request scratch data', () => {
    const admission = createAdmissionScope(input)

    // Use the real canonical key, not the stale `policy.dataClass` literal:
    // this round-trip must fail if the key the product reads ever moves.
    admission.scope.setData(DATA_CLASS_KEY, 'confidential')

    expect(admission.scope.getData(DATA_CLASS_KEY)).toBe('confidential')
    expect(admission.scope.getData('absent')).toBeUndefined()
  })
})

describe('the failure policy', () => {
  it('recognizes only a policy name', () => {
    expect(isFailurePolicy('fail-open')).toBe(true)
    expect(isFailurePolicy('fail-closed')).toBe(true)
    expect(isFailurePolicy('skip')).toBe(true)
    expect(isFailurePolicy('explode')).toBe(false)
    expect(isFailurePolicy(42)).toBe(false)
  })

  it('resolves a declaration, a per-phase map, and the default', () => {
    expect(resolvePolicy(undefined, 'route')).toBe(DEFAULT_FAILURE_POLICY)
    expect(resolvePolicy('skip', 'route')).toBe('skip')
    expect(resolvePolicy({ route: 'fail-open' }, 'route')).toBe('fail-open')
    expect(resolvePolicy({}, 'route')).toBe(DEFAULT_FAILURE_POLICY)
  })
})
