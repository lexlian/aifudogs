// SPDX-License-Identifier: Apache-2.0
/**
 * The i18n error catalogue is a view of the taxonomy spine.
 *
 * Every `error.*` key in the English bundle must correspond to exactly one
 * `GatewayErrorCode`, and every code must carry a status and a failure class in
 * the core spine. Before this gate the `unavailable` code existed in core but
 * had no message, so an AP8 failure rendered the raw `error.unavailable` key to
 * the client; that gap is now closed by the bundle entry this spec pins.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import { createTranslator } from '@aifudogs/gateway-i18n'
import en from '../src/locales/en.ts'

const spine = GatewayError.taxonomy
const codes = Object.keys(spine) as GatewayErrorCode[]

describe('the English error catalogue matches the taxonomy spine', () => {
  it('has exactly one error.* message per code, and no orphan key', () => {
    const bundleKeys = Object.keys(en).filter((key) => key.startsWith('error.')).sort()
    const spineKeys = codes.map((code) => spine[code].messageKey).sort()
    expect(bundleKeys).toEqual(spineKeys)
    expect(bundleKeys).toEqual(codes.map((code) => `error.${code}`).sort())
  })

  it.each(codes)('gives %s a status and a failure class in the spine', (code) => {
    expect(typeof spine[code].status, code).toBe('number')
    expect(typeof spine[code].failureClass, code).toBe('string')
    expect(spine[code].failureClass.length, code).toBeGreaterThan(0)
  })

  it.each(codes)('renders %s as a human message, never a raw key', async (code) => {
    const { t } = await createTranslator('en')
    const message = t(spine[code].messageKey)
    expect(message, code).not.toBe(spine[code].messageKey)
    expect(message.length, code).toBeGreaterThan(0)
  })
})
