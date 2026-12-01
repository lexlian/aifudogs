// SPDX-License-Identifier: Apache-2.0
/**
 * The single failure-taxonomy spine.
 *
 * The spine in `errors.ts` is the one place a code's status, i18n key and
 * upstream failure class are declared. This spec pins its completeness and
 * confirms the old public surface (`ERROR_STATUS`, `GatewayError`) is a view of
 * it rather than a second copy that can drift.
 */

import { describe, expect, it } from 'vitest'
import { ERROR_STATUS, ERROR_TAXONOMY, GatewayError, toErrorBody } from '../src/errors.ts'
import type { GatewayErrorCode } from '../src/errors.ts'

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

/** The documented status for each code — unchanged by the refactor. */
const STATUS: Readonly<Record<GatewayErrorCode, number>> = {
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

describe('the failure taxonomy spine', () => {
  it('declares exactly the closed set of codes', () => {
    expect(Object.keys(ERROR_TAXONOMY).sort()).toEqual([...CODES].sort())
  })

  it.each(CODES)('gives %s a status, an i18n key and a failure class', (code) => {
    const entry = ERROR_TAXONOMY[code]
    expect(entry.status, code).toBe(STATUS[code])
    expect(entry.messageKey, code).toBe(`error.${code}`)
    expect(typeof entry.failureClass, code).toBe('string')
    expect(entry.failureClass.length, code).toBeGreaterThan(0)
  })

  it('derives every code from its status view, not a second table', () => {
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...CODES].sort())
    for (const code of CODES) {
      expect(ERROR_STATUS[code], code).toBe(ERROR_TAXONOMY[code].status)
      expect(new GatewayError(code, 'message').status, code).toBe(ERROR_TAXONOMY[code].status)
    }
  })

  it('exposes the same spine through the existing public error class', () => {
    expect(GatewayError.taxonomy).toBe(ERROR_TAXONOMY)
  })

})
