// SPDX-License-Identifier: Apache-2.0
/**
 * T-CORE-03 — the error taxonomy contract.
 *
 * Every failure that reaches a client is one of a closed set of codes, with a
 * stable HTTP status and a structured body. The value of the test is the
 * **completeness** check: a new code added to the union without a status, or a
 * status that drifts, fails here rather than in a client's error handler.
 */

import { describe, expect, it } from 'vitest'
import { ERROR_STATUS, GatewayError, toErrorBody } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'

/** The closed set, listed independently of the implementation. */
const CODES: readonly GatewayErrorCode[] = [
  'invalid_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'rate_limited',
  'budget_exceeded',
  'upstream_error',
  'local_model_loading',
  'unavailable',
  'plugin_failure',
  'internal',
]

/** The documented status for each code. */
const EXPECTED: Record<GatewayErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  rate_limited: 429,
  budget_exceeded: 402,
  upstream_error: 502,
  local_model_loading: 503,
  unavailable: 503,
  plugin_failure: 500,
  internal: 500,
}

describe('the error taxonomy contract', () => {
  it('declares exactly the closed set of codes, with no orphan status', () => {
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...CODES].sort())
  })

  it('maps every code to its documented status', () => {
    for (const code of CODES) {
      expect(ERROR_STATUS[code], code).toBe(EXPECTED[code])
      const error = new GatewayError(code, 'message')
      expect(error.status, code).toBe(EXPECTED[code])
      expect(error.code, code).toBe(code)
    }
  })

  it('keeps client faults 4xx and server faults 5xx', () => {
    const client: GatewayErrorCode[] = ['invalid_request', 'unauthorized', 'forbidden', 'not_found', 'rate_limited', 'budget_exceeded']
    const server: GatewayErrorCode[] = ['upstream_error', 'local_model_loading', 'unavailable', 'plugin_failure', 'internal']
    for (const code of client) expect(ERROR_STATUS[code], code).toBeGreaterThanOrEqual(400)
    for (const code of client) expect(ERROR_STATUS[code], code).toBeLessThan(500)
    for (const code of server) expect(ERROR_STATUS[code], code).toBeGreaterThanOrEqual(500)
    for (const code of server) expect(ERROR_STATUS[code], code).toBeLessThan(600)
  })

  it('renders a structured body for every code and never a stack', () => {
    for (const code of CODES) {
      const body = toErrorBody(new GatewayError(code, `${code} happened`, { requestId: 'r-1' }))
      expect(body.error.code).toBe(code)
      expect(body.error.message).toBe(`${code} happened`)
      expect(body.error.details).toEqual({ requestId: 'r-1' })
      expect(JSON.stringify(body)).not.toContain('stack')
      expect(JSON.stringify(body)).not.toContain('.ts:')
    }
  })

  it('treats a non-GatewayError as internal and drops its structured detail', () => {
    expect(toErrorBody(new Error('boom'))).toEqual({
      error: { code: 'internal', message: 'boom', details: {} },
    })
    expect(toErrorBody('a string')).toEqual({
      error: { code: 'internal', message: 'a string', details: {} },
    })
    expect(toErrorBody(undefined)).toEqual({
      error: { code: 'internal', message: 'undefined', details: {} },
    })
  })

  it('does not let a caller smuggle a different code through details', () => {
    const error = new GatewayError('forbidden', 'nope', { code: 'internal', status: 200 })
    const body = toErrorBody(error)
    expect(body.error.code).toBe('forbidden')
    // Details may carry context, but the envelope's code is authoritative.
    expect(body.error).not.toHaveProperty('status')
  })
})
