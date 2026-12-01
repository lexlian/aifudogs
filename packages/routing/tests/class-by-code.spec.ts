// SPDX-License-Identifier: Apache-2.0
/**
 * `CLASS_BY_CODE` is derived from the core spine without moving a code.
 *
 * The map used to be built from the provider's `fallbackCodes`; it now reads the
 * single taxonomy spine in core. This spec pins the class every existing code
 * owned before the change, checks the spine agrees, and keeps the loud
 * unknown-code policy intact.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import type { UpstreamFailureClass } from '@aifudogs/gateway-provider'
import { classifyFailure } from '../src/index.ts'

/** The class each code owned before the taxonomy spine was introduced. */
const EXPECTED: Readonly<Record<GatewayErrorCode, UpstreamFailureClass>> = {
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

describe('CLASS_BY_CODE is derived from the spine without changing a mapping', () => {
  for (const code of Object.keys(EXPECTED) as GatewayErrorCode[]) {
    it(`keeps the ${code} fallback class`, () => {
      // A GatewayError with no `details.class` goes through `classFromCode`.
      expect(classifyFailure(new GatewayError(code, 'boom')).failureClass).toBe(EXPECTED[code])
      // And the class it lands on is the one declared in the core spine.
      expect(GatewayError.taxonomy[code].failureClass).toBe(EXPECTED[code])
    })
  }

  it('still fails loudly for a code with no owning class', () => {
    expect(() => classifyFailure(new GatewayError('not_in_taxonomy' as GatewayErrorCode, 'boom'))).toThrow(
      /no failure row owns the gateway error code/,
    )
  })
})
