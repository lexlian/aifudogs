// SPDX-License-Identifier: Apache-2.0
/**
 * The failure table is one row per class.
 *
 * `errors.spec.ts` and `errors-taxonomy.spec.ts` pin what a client sees for the
 * statuses the adapter normally receives. This file pins the table itself: every
 * class has a row, each row's code/message/retry/fallback data is complete, and
 * the code→class fallback is exactly the mapping the refactor inherited.
 */

import { describe, expect, it } from 'vitest'
import { ERROR_STATUS } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import { FAILURE_ROWS, upstreamError } from '@aifudogs/gateway-provider'
import type { UpstreamFailureClass } from '@aifudogs/gateway-provider'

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

/**
 * The code→class fallback inherited from `classFromCode`, pinned so the table
 * cannot silently re-map a code that reaches routing without a class.
 */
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

/** The message each row renders, with and without a provider status. */
const MESSAGES: ReadonlyArray<readonly [UpstreamFailureClass, number | undefined, string]> = [
  ['rate-limited', 429, 'the upstream returned 429'],
  ['rate-limited', undefined, 'the upstream failed'],
  ['auth', 401, 'the upstream returned 401'],
  ['auth', undefined, 'the upstream failed'],
  ['invalid', 400, 'the upstream rejected the request (400)'],
  ['invalid', undefined, 'the upstream rejected the request'],
  ['server', 502, 'the upstream returned 502'],
  ['server', undefined, 'the upstream failed'],
  ['config', 502, 'the gateway configuration is incomplete'],
  ['config', undefined, 'the gateway configuration is incomplete'],
  ['local-loading', 503, 'the local model server is loading or swapping'],
  ['local-loading', undefined, 'the local model server is loading or swapping'],
  ['transport', undefined, 'the upstream is unreachable'],
  ['timeout', undefined, 'the upstream timed out'],
  ['cancelled', 499, 'the upstream returned 499'],
  ['cancelled', undefined, 'the upstream failed'],
]

describe('the failure table covers every class', () => {
  it('has exactly one row per class', () => {
    expect(Object.keys(FAILURE_ROWS).sort()).toEqual([...CLASSES].sort())
    for (const cls of CLASSES) expect(FAILURE_ROWS[cls]).toBeDefined()
  })

  it('gives a retry row a policy and every other row none', () => {
    for (const cls of CLASSES) {
      const row = FAILURE_ROWS[cls]
      if (row.action === 'retry') {
        expect(row.retry, `${cls} must carry a retry policy`).toBeDefined()
        expect(row.retry?.mode).toBe('normal')
        expect(row.retry?.retryableCodes.length).toBeGreaterThan(0)
      } else {
        expect(row.retry, `${cls} must not carry a retry policy`).toBeUndefined()
      }
    }
  })

  it('only marks the timeout row as moving on once its retry budget is spent', () => {
    const exhausted = CLASSES.filter(cls => FAILURE_ROWS[cls].whenExhausted === 'failover')
    expect(exhausted).toEqual(['timeout'])
  })

  it('names only codes the taxonomy defines', () => {
    for (const cls of CLASSES) {
      expect(ERROR_STATUS[FAILURE_ROWS[cls].code], `${cls} declares an unknown code`).toBeTypeOf('number')
    }
  })

  it('assigns every error code to exactly one row, matching the inherited fallback', () => {
    const owner = new Map<GatewayErrorCode, UpstreamFailureClass>()
    for (const cls of CLASSES) {
      for (const code of FAILURE_ROWS[cls].fallbackCodes) {
        expect(owner.has(code), `${code} is claimed by more than one row`).toBe(false)
        owner.set(code, cls)
      }
    }
    for (const code of Object.keys(ERROR_STATUS) as GatewayErrorCode[]) {
      expect(owner.get(code), `${code} has no owning row`).toBe(CODE_FALLBACK[code])
    }
  })
})

describe('the failure table renders the inherited message', () => {
  it.each(MESSAGES)('renders the %s message for %s', (cls, status, expected) => {
    expect(FAILURE_ROWS[cls].message(status)).toBe(expected)
  })

  it.each(MESSAGES)('builds the %s error for status %s from its row', (cls, status, expected) => {
    const error = upstreamError(cls, status, '')
    expect(error.code).toBe(FAILURE_ROWS[cls].code)
    expect(error.message).toBe(expected)
    expect(error.details.class).toBe(cls)
  })

  it('keeps the client-visible detail keys unchanged', () => {
    const error = upstreamError('server', 503, 'boom', 'req-9', 1_500)
    expect(error.details).toEqual({
      requestId: 'req-9',
      class: 'server',
      status: 503,
      providerStatus: 503,
      detail: 'boom',
      providerDetail: 'boom',
      retryAfterMs: 1_500,
    })
  })
})
