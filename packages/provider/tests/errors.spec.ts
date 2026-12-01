// SPDX-License-Identifier: Apache-2.0
/**
 * Upstream failure classification and its HTTP status mapping (D75).
 *
 * The class decides the routing action; the code decides what the caller sees.
 * These tests pin both for every status the adapter can receive, so a client
 * error can never regress into a 502 gateway fault.
 */

import { describe, expect, it } from 'vitest'
import { ERROR_STATUS, GatewayError } from '@aifudogs/gateway-core'
import {
  classifyTransportError,
  classifyUpstreamStatus,
  parseRetryAfter,
  upstreamError,
} from '@aifudogs/gateway-provider'

const CONTEXT_LENGTH_DETAIL = '{"error":{"message":"maximum context length is 8192 tokens","param":"messages"}}'

describe('classifyUpstreamStatus', () => {
  it.each([
    [400, 'invalid'],
    [404, 'invalid'],
    [422, 'invalid'],
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate-limited'],
    [500, 'server'],
    [502, 'server'],
    [503, 'server'],
  ] as const)('classifies %i as %s', (status, expected) => {
    expect(classifyUpstreamStatus(status)).toBe(expected)
  })

  it('keeps a local warm-up distinct from a provider fault', () => {
    expect(classifyUpstreamStatus(503, '{"error":"model is loading"}')).toBe('local-loading')
  })

  it('classifies a transport failure without a status', () => {
    expect(classifyTransportError(new TypeError('fetch failed'))).toBe('transport')
    expect(classifyTransportError(new DOMException('aborted', 'AbortError'))).toBe('timeout')
    expect(classifyTransportError(new DOMException('aborted', 'AbortError'), true)).toBe('cancelled')
  })
})

describe('upstreamError status mapping (D75)', () => {
  it.each([
    [400, 'invalid'],
    [404, 'invalid'],
    [422, 'invalid'],
  ] as const)('reports a provider %i as a gateway 400 with the provider detail preserved', (status, cls) => {
    const error = upstreamError(cls, status, CONTEXT_LENGTH_DETAIL, 'req-1')
    expect(error).toBeInstanceOf(GatewayError)
    expect(error.code).toBe('invalid_request')
    expect(error.status).toBe(400)
    expect(error.status).toBe(ERROR_STATUS.invalid_request)
    expect(error.details).toMatchObject({
      class: 'invalid',
      requestId: 'req-1',
      status,
      providerStatus: status,
      detail: CONTEXT_LENGTH_DETAIL,
      providerDetail: CONTEXT_LENGTH_DETAIL,
    })
    expect(error.message).toContain(String(status))
  })

  it('keeps a context-length failure give-up-able and reported as a client error', () => {
    const error = upstreamError('invalid', 400, CONTEXT_LENGTH_DETAIL)
    expect(error.code).toBe('invalid_request')
    expect(error.details.class).toBe('invalid')
  })

  it('still reports an auth failure as a 502 upstream fault', () => {
    const error = upstreamError('auth', 401, '{"error":"invalid api key"}', 'req-2')
    expect(error.code).toBe('upstream_error')
    expect(error.status).toBe(502)
    expect(error.details).toMatchObject({ class: 'auth', status: 401, providerStatus: 401 })
  })

  it.each([500, 502, 503])('still reports a provider %i as a 502', (status) => {
    const error = upstreamError('server', status, 'upstream exploded')
    expect(error.code).toBe('upstream_error')
    expect(error.status).toBe(502)
    expect(error.details).toMatchObject({ class: 'server', providerStatus: status })
  })

  it('reports a transport failure as a 502 with no provider status', () => {
    const error = upstreamError('transport', undefined, 'fetch failed', 'req-3')
    expect(error.code).toBe('upstream_error')
    expect(error.status).toBe(502)
    expect(error.details).toMatchObject({ class: 'transport', requestId: 'req-3' })
    expect(error.details.providerStatus).toBeUndefined()
  })

  it('keeps the rate limit and local warm-up codes', () => {
    const limited = upstreamError('rate-limited', 429, 'slow down', 'req-4', 7_000)
    expect(limited.code).toBe('rate_limited')
    expect(limited.status).toBe(429)
    expect(limited.details).toMatchObject({ class: 'rate-limited', retryAfterMs: 7_000 })

    const loading = upstreamError('local-loading', 503, 'model is loading')
    expect(loading.code).toBe('local_model_loading')
    expect(loading.status).toBe(503)
  })

  it('bounds the provider detail it echoes', () => {
    const error = upstreamError('invalid', 400, 'x'.repeat(2_000))
    expect((error.details.providerDetail as string).length).toBe(512)
  })
})

describe('parseRetryAfter', () => {
  it('accepts delta-seconds and an HTTP date', () => {
    expect(parseRetryAfter('2')).toBe(2_000)
    const now = Date.parse('2026-11-12T00:00:00Z')
    expect(parseRetryAfter('Thu, 12 Nov 2026 00:00:05 GMT', now)).toBe(5_000)
    expect(parseRetryAfter('nonsense')).toBeUndefined()
    expect(parseRetryAfter(null)).toBeUndefined()
  })
})
