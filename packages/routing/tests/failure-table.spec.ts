// SPDX-License-Identifier: Apache-2.0
/**
 * The failure table is the only place the next-hop policy is written.
 *
 * `routing.spec.ts` pins the action per class; `failover.spec.ts` pins the
 * executor's outcomes. This file is the table-coverage gate between them: every
 * row must be reachable through `classifyFailure`, its next hop must be
 * exercised, and the code→class fallback must stay exactly what it was before
 * the table was unified.
 */

import { describe, expect, it } from 'vitest'
import { ERROR_STATUS, GatewayError, injectCredential } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import { FAILURE_ROWS, upstreamError } from '@aifudogs/gateway-provider'
import type { UpstreamFailureClass } from '@aifudogs/gateway-provider'
import { classifyFailure, nextHop } from '../src/index.ts'
import type { FailureAction } from '../src/index.ts'

/** Every class the taxonomy defines, as today. */
const CLASSES: readonly UpstreamFailureClass[] = [
  'rate-limited',
  'auth',
  'invalid',
  'server',
  'config',
  'local-loading',
  'transport',
  'timeout',
  'cancelled',
]

/** The decision for one class, as the adapter reports it. */
function decisionFor(cls: UpstreamFailureClass) {
  return classifyFailure(new GatewayError(FAILURE_ROWS[cls].code, 'failed', { class: cls }))
}

/** The code→class fallback inherited from `classFromCode`, pinned as behaviour. */
const CODE_FALLBACK: Readonly<Record<GatewayErrorCode, UpstreamFailureClass>> = {
  rate_limited: 'rate-limited',
  local_model_loading: 'local-loading',
  upstream_error: 'server',
  invalid_request: 'invalid',
  unauthorized: 'invalid',
  forbidden: 'invalid',
  not_found: 'invalid',
  budget_exceeded: 'invalid',
  unavailable: 'invalid',
  plugin_failure: 'invalid',
  internal: 'invalid',
}

describe('every failure row is reachable through classification', () => {
  it.each(CLASSES)('classifies %s with the action its row declares', (cls) => {
    const decision = decisionFor(cls)
    const action: FailureAction = FAILURE_ROWS[cls].action
    expect(decision.failureClass).toBe(cls)
    expect(decision.action).toBe(action)
  })
})

describe('the code fallback is unchanged', () => {
  it.each(Object.keys(ERROR_STATUS) as GatewayErrorCode[])(
    'maps a %s error that carries no class to its inherited class',
    (code) => {
      const decision = classifyFailure(new GatewayError(code, 'boom'))
      expect(decision.failureClass).toBe(CODE_FALLBACK[code])
    },
  )

  it.each(CLASSES)('maps the code %s produced back to the inherited class', (cls) => {
    const code = upstreamError(cls, undefined, '').code
    expect(classifyFailure(new GatewayError(code, 'boom')).failureClass).toBe(CODE_FALLBACK[code])
  })
})

describe('nextHop reads the row, not a second copy of the matrix', () => {
  const FAILOVER_ROWS = CLASSES.filter(cls => FAILURE_ROWS[cls].action === 'failover')
  const GIVE_UP_ROWS = CLASSES.filter(cls => FAILURE_ROWS[cls].action === 'give-up')

  it('covers every action with at least one class', () => {
    expect(FAILOVER_ROWS.length).toBeGreaterThan(0)
    expect(GIVE_UP_ROWS.length).toBeGreaterThan(0)
    expect(CLASSES.filter(cls => FAILURE_ROWS[cls].action === 'retry').length).toBeGreaterThan(0)
  })

  it.each(CLASSES)('gives up on %s when no candidate is left', (cls) => {
    expect(nextHop(decisionFor(cls), 0, true)).toBe('give-up')
    expect(nextHop(decisionFor(cls), 0, false)).toBe('give-up')
  })

  it.each(FAILOVER_ROWS)('moves %s while a candidate is left', (cls) => {
    expect(nextHop(decisionFor(cls), 2, true)).toBe('failover')
    expect(nextHop(decisionFor(cls), 2, false)).toBe('failover')
  })

  it.each(GIVE_UP_ROWS)('refuses to move %s', (cls) => {
    expect(nextHop(decisionFor(cls), 2, true)).toBe('give-up')
    expect(nextHop(decisionFor(cls), 2, false)).toBe('give-up')
  })

  it('keeps a healthy alternative as the first move for a 429', () => {
    expect(nextHop(decisionFor('rate-limited'), 2, true)).toBe('retry')
  })

  it('moves a 429 only when every remaining candidate is unhealthy', () => {
    expect(nextHop(decisionFor('rate-limited'), 2, false)).toBe('failover')
  })

  it('keeps a local warm-up on the same candidate', () => {
    expect(nextHop(decisionFor('local-loading'), 2, true)).toBe('retry')
    expect(nextHop(decisionFor('local-loading'), 2, false)).toBe('retry')
  })

  it('moves a timeout once the retry layer has spent its budget', () => {
    expect(FAILURE_ROWS.timeout.whenExhausted).toBe('failover')
    expect(nextHop(decisionFor('timeout'), 2, true)).toBe('failover')
    expect(nextHop(decisionFor('timeout'), 2, false)).toBe('failover')
  })
})

describe('an unresolved credential fails closed', () => {
  it('classifies the missing-reference error as config and refuses to move', async () => {
    const thrown: unknown = await injectCredential(
      { credentialRef: 'MISSING_PROVIDER_KEY' },
      { resolve: async () => undefined },
    ).catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(GatewayError)
    expect((thrown as GatewayError).details).toMatchObject({
      credentialRef: 'MISSING_PROVIDER_KEY',
      class: 'config',
    })
    const decision = classifyFailure(thrown)
    expect(decision).toMatchObject({ failureClass: 'config', action: 'give-up' })
    // The doc's rule: a missing credential is an operator error, never a hop.
    expect(nextHop(decision, 2, true)).toBe('give-up')
    expect(nextHop(decision, 2, false)).toBe('give-up')
  })
})
