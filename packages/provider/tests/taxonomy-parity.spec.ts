// SPDX-License-Identifier: Apache-2.0
/**
 * taxonomy parity — one code → failure-class lookup.
 *
 * `classifyErrorCode` in the provider is the single reverse lookup built from
 * `FAILURE_ROWS`. The routing layer wraps it in a loud throw and the streaming
 * adapter uses the raw form; this spec pins that both agree for every code in
 * the core taxonomy, and that the unknown-code policies deliberately differ.
 *
 * `classifyErrorCode` is imported from its module because the provider barrel
 * export is an outside-ownership edit reported with this finding.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import { classifyFailure } from '@aifudogs/gateway-routing'
import { ERROR_TAXONOMY } from '../../core/src/errors.ts'
import { classifyErrorCode } from '../src/errors.ts'

const CODES = Object.keys(ERROR_TAXONOMY) as GatewayErrorCode[]

describe('code → failure-class parity', () => {
  it('covers the closed core taxonomy', () => {
    expect(CODES).toHaveLength(11)
  })

  it('agrees for every core code across provider, routing and the spine', () => {
    for (const code of CODES) {
      const providerClass = classifyErrorCode(code)
      const routingClass = classifyFailure(new GatewayError(code, 'x')).failureClass
      const spineClass = ERROR_TAXONOMY[code].failureClass
      expect(providerClass, `provider lookup for ${code}`).toBe(routingClass)
      expect(spineClass, `taxonomy spine for ${code}`).toBe(routingClass)
    }
  })

  it('pins the unknown-code difference: raw undefined vs a loud throw', () => {
    const unknown = 'not_a_code' as GatewayErrorCode
    expect(classifyErrorCode(unknown)).toBeUndefined()
    expect(() => classifyFailure(new GatewayError(unknown, 'x')))
      .toThrow(/no failure row owns the gateway error code "not_a_code"/)
  })
})
