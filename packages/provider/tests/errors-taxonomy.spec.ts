// SPDX-License-Identifier: Apache-2.0
/**
 * The remaining outcomes of the failure taxonomy.
 *
 * `errors.spec.ts` pins the statuses a provider normally sends; this file pins
 * the edges: the timeout statuses, a transport throw that is not an `Error`, a
 * class that arrived without a status, and the message a caller reads for each.
 */

import { describe, expect, it } from 'vitest'
import {
  classifyTransportError,
  classifyUpstreamStatus,
  upstreamError,
} from '@aifudogs/gateway-provider'

describe('upstream status classification at the edges', () => {
  it.each([
    [408, 'timeout'],
    [504, 'timeout'],
    [200, 'invalid'],
    [503, 'server'],
  ] as const)('classifies %i as %s', (status, expected) => {
    expect(classifyUpstreamStatus(status, '{"error":"no such route"}')).toBe(expected)
  })

  it('classifies a transport throw that is not an Error as transport', () => {
    expect(classifyTransportError('socket closed')).toBe('transport')
    expect(classifyTransportError(undefined)).toBe('transport')
    expect(classifyTransportError(new Error('ECONNRESET'))).toBe('transport')
    expect(classifyTransportError(new DOMException('timed out', 'TimeoutError'))).toBe('timeout')
  })
})

describe('the upstream error message per class', () => {
  it('names a timeout and a bare server failure without inventing a status', () => {
    const timedOut = upstreamError('timeout', undefined, '')
    expect(timedOut.message).toBe('the upstream timed out')
    expect(timedOut.details.status).toBeUndefined()
    expect(timedOut.details.detail).toBeUndefined()

    const failed = upstreamError('server', undefined, 'boom')
    expect(failed.message).toBe('the upstream failed')
    expect(failed.details).toMatchObject({ class: 'server', detail: 'boom' })
  })

  it('names a rejected request that arrived without a status', () => {
    const error = upstreamError('invalid', undefined, '')
    expect(error.code).toBe('invalid_request')
    expect(error.message).toBe('the upstream rejected the request')
    expect(error.details.providerStatus).toBeUndefined()
  })

  it('reports the status for a non-invalid class that carried one', () => {
    const error = upstreamError('cancelled', 499, 'client closed request')
    expect(error.code).toBe('upstream_error')
    expect(error.status).toBe(502)
    expect(error.message).toBe('the upstream returned 499')
    expect(error.details).toMatchObject({ class: 'cancelled', status: 499, providerStatus: 499 })
  })
})
