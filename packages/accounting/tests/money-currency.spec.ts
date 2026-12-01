// SPDX-License-Identifier: Apache-2.0
/**
 * A currency-tagged amount.
 *
 * `convert()` is the only FX operation and `sumIn()` is the only aggregator:
 * group by currency, sum each group exactly, convert each group **once**, then
 * add the converted totals. A row with no currency is an historical USD row.
 */

import { describe, expect, it } from 'vitest'
import {
  addMoney,
  convert,
  money,
  multiplyMoney,
  priceTokens,
  sumIn,
  zero,
  ZERO_USD,
} from '../src/index.ts'

const FX = 6.7

describe('currency-tagged money (§6.3)', () => {
  it('defaults to USD so an existing call site keeps its meaning', () => {
    expect(money(1_000)).toEqual({ micros: 1_000, currency: 'USD' })
    expect(zero()).toEqual(ZERO_USD)
    expect(zero('CNY')).toEqual({ micros: 0, currency: 'CNY' })
    expect(priceTokens(1_000, 2_500_000)).toEqual({ micros: 2_500_000_000, currency: 'USD' })
    expect(priceTokens(1_000, 16_750_000, 'CNY')).toEqual({ micros: 16_750_000_000, currency: 'CNY' })
  })

  it('refuses to add two different currencies', () => {
    expect(() => addMoney(money(1, 'USD'), money(1, 'CNY'))).toThrow(/cannot add CNY money to USD money/)
    expect(() => addMoney(money(1, 'CNY'), money(1, 'USD'))).toThrow(/cannot add USD money to CNY money/)
    expect(addMoney(money(1, 'CNY'), money(2, 'CNY'))).toEqual({ micros: 3, currency: 'CNY' })
  })

  it('carries the currency through multiplication — it is not FX', () => {
    expect(multiplyMoney(money(100, 'CNY'), 0.5)).toEqual({ micros: 50, currency: 'CNY' })
  })
})

describe('convert (§6.4/§6.6)', () => {
  it('is an exact identity for a same-currency conversion', () => {
    expect(convert(money(1_234_567, 'CNY'), 'CNY', 0)).toEqual({ micros: 1_234_567, currency: 'CNY' })
    expect(convert(money(1_234_567, 'USD'), 'USD', 0)).toEqual({ micros: 1_234_567, currency: 'USD' })
  })

  it('treats the rate as quote units per 1 USD in both directions', () => {
    expect(convert(money(1_000_000, 'USD'), 'CNY', FX)).toEqual({ micros: 6_700_000, currency: 'CNY' })
    expect(convert(money(6_700_000, 'CNY'), 'USD', FX)).toEqual({ micros: 1_000_000, currency: 'USD' })
  })

  it('rounds half away from zero at the micro', () => {
    // 5 CNY micros is 0.746... USD micros → 1; the negative rounds to -1.
    expect(convert(money(5, 'CNY'), 'USD', FX)).toEqual({ micros: 1, currency: 'USD' })
    expect(convert(money(-5, 'CNY'), 'USD', FX)).toEqual({ micros: -1, currency: 'USD' })
  })

  it('refuses a missing or non-positive rate for a cross-currency conversion', () => {
    expect(() => convert(money(1, 'USD'), 'CNY', 0)).toThrow(/positive rate/)
    expect(() => convert(money(1, 'CNY'), 'USD', Number.NaN)).toThrow(/positive rate/)
  })
})

describe('sumIn (§6.3/§6.6)', () => {
  it('groups by currency, converts each group total once, and matches the hand calculation', () => {
    const rows = [
      { micros: 1_000_000, currency: 'USD' as const },
      { micros: 500_000, currency: 'USD' as const },
      { micros: 6_700_000, currency: 'CNY' as const },
      { micros: 670_000, currency: 'CNY' as const },
    ]
    // USD group 1,500,000 + CNY group 7,370,000 / 6.7 = 1,100,000 → 2,600,000.
    expect(sumIn(rows, 'USD', FX)).toEqual({ micros: 2_600_000, currency: 'USD' })
    // The same rows reported in CNY: 1,500,000 × 6.7 + 7,370,000 = 17,420,000.
    expect(sumIn(rows, 'CNY', FX)).toEqual({ micros: 17_420_000, currency: 'CNY' })
  })

  it('reads a row without a currency as USD', () => {
    expect(sumIn([{ micros: 1_000_000 }, { micros: 500_000, currency: 'USD' }], 'USD', FX))
      .toEqual({ micros: 1_500_000, currency: 'USD' })
    expect(sumIn([{ micros: 1_000_000 }, { micros: 6_700_000, currency: 'CNY' }], 'USD', FX))
      .toEqual({ micros: 2_000_000, currency: 'USD' })
  })

  it('rounds once per group, not once per row', () => {
    // Two 5-micro CNY rows sum to 10 before converting (→ 1 USD micro).
    // Converting each row first would round twice and give 2.
    expect(sumIn([{ micros: 5, currency: 'CNY' }, { micros: 5, currency: 'CNY' }], 'USD', FX))
      .toEqual({ micros: 1, currency: 'USD' })
  })
})
