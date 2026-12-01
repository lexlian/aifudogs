// SPDX-License-Identifier: Apache-2.0
/**
 * One rendering of money.
 *
 * `formatMoney` was the component's declared formatter and nothing on the
 * request path called it: FOCUS truncated its own copy, the CLI divided by a
 * million with `toFixed`, the console divided again with `toLocaleString`, and
 * two sinks divided for a float. The reconciliation target is 0.5 %, so a
 * truncating renderer and a rounding renderer two files apart is a defect
 * waiting for a refund.
 */

import { describe, expect, it } from 'vitest'
import { microsToUsdFloat } from '@aifudogs/gateway-core'
import { CURRENCY_SYMBOLS, formatMoney, money } from '../src/index.ts'
import { focusMoney } from '@aifudogs/gateway-chargeback'

describe('formatMoney', () => {
  it('keeps its six-place dollar output by default', () => {
    expect(formatMoney(money(1_500_000))).toBe('$1.500000')
    expect(formatMoney(money(15_000_000))).toBe('$15.000000')
    expect(formatMoney(money(0))).toBe('$0.000000')
  })

  it('renders a negative amount with the sign before the symbol', () => {
    // The format the component always used (`${sign}$${whole}`), kept: a
    // negative saving reads `-$0.500000`, not `$-0.500000`.
    expect(formatMoney(money(-500_000))).toBe('-$0.500000')
  })

  it('renders without a symbol, for the FOCUS column', () => {
    expect(formatMoney(money(3_000), { symbol: '' })).toBe('0.003000')
    expect(formatMoney(money(0), { symbol: '' })).toBe('0.000000')
  })

  it('truncates to the requested precision, never rounds up', () => {
    expect(formatMoney(money(1_239_999), { places: 2 })).toBe('$1.23')
    expect(formatMoney(money(999_999), { places: 2 })).toBe('$0.99')
    expect(formatMoney(money(1_500_000), { places: 0 })).toBe('$1')
  })

  it('refuses more precision than the micro unit carries', () => {
    expect(() => formatMoney(money(1), { places: 7 })).toThrow(/six decimal places/)
    expect(() => formatMoney(money(1), { places: -1 })).toThrow(/six decimal places/)
  })
})

describe('gateway currency', () => {
  it('maps each ISO code to its display symbol', () => {
    expect(CURRENCY_SYMBOLS).toEqual({ USD: '$', CNY: '¥' })
  })

  it('uses the currency symbol when no explicit symbol is given', () => {
    expect(formatMoney(money(1_500_000), { currency: 'USD' })).toBe('$1.500000')
    expect(formatMoney(money(1_500_000), { currency: 'CNY' })).toBe('¥1.500000')
    expect(formatMoney(money(-500_000), { currency: 'CNY' })).toBe('-¥0.500000')
  })

  it('lets the explicit symbol override the currency, as FOCUS needs', () => {
    expect(formatMoney(money(3_000), { currency: 'CNY', symbol: '' })).toBe('0.003000')
  })
})

describe('focusMoney delegates to the one formatter', () => {
  it('produces the same bytes as formatMoney without a symbol', () => {
    for (const micros of [0, 1, 999, 1_000, 1_234_567, 999_999_999]) {
      expect(focusMoney(micros)).toBe(formatMoney({ micros }, { symbol: '', places: 6 }))
    }
  })

  it('still refuses a negative amount', () => {
    expect(() => focusMoney(-1)).toThrow(/non-negative/)
  })
})

describe('microsToUsdFloat', () => {
  it('is the labelled float conversion the sinks use', () => {
    expect(microsToUsdFloat(1_500_000)).toBe(1.5)
    expect(microsToUsdFloat(0)).toBe(0)
  })
})
