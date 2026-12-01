// SPDX-License-Identifier: Apache-2.0
/**
 * Failure classification when the adapter did not declare a class.
 *
 * The routing table is keyed by class, so a `GatewayError` that arrives without
 * `details.class` (an older producer, or a plugin-raised error) must still land
 * on exactly one row. A thrown non-`GatewayError` is classified by name, and an
 * unknown name is a transport fault rather than a silent give-up.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import { classifyFailure } from '../src/index.ts'

describe('failure classification from the error code', () => {
  it.each([
    ['upstream_error', new GatewayError('upstream_error', 'boom'), 'server', 'failover'],
    ['local_model_loading', new GatewayError('local_model_loading', 'warming'), 'local-loading', 'retry'],
    ['invalid_request', new GatewayError('invalid_request', 'bad body'), 'invalid', 'give-up'],
    ['forbidden', new GatewayError('forbidden', 'nope'), 'invalid', 'give-up'],
  ] as const)('maps a %s error to %s and %s', (_name, error, failureClass, action) => {
    const decision = classifyFailure(error)
    expect(decision).toMatchObject({ failureClass, action })
  })

  it('ignores a declared class the table does not know', () => {
    const decision = classifyFailure(new GatewayError('upstream_error', 'boom', { class: 'meteor-strike' }))
    expect(decision.failureClass).toBe('server')
    expect(decision.action).toBe('failover')
  })
})

describe('failure classification of a thrown value', () => {
  it('classifies a TimeoutError and an AbortError by name', () => {
    expect(classifyFailure(new DOMException('timed out', 'TimeoutError'))).toMatchObject({
      failureClass: 'timeout',
      action: 'retry',
    })
    expect(classifyFailure(new DOMException('gone', 'AbortError'))).toMatchObject({
      failureClass: 'cancelled',
      action: 'give-up',
    })
  })

  it('treats a throw that is not an Error as a transport fault', () => {
    expect(classifyFailure('socket closed')).toMatchObject({
      failureClass: 'transport',
      action: 'failover',
    })
  })
})
