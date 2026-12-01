// SPDX-License-Identifier: Apache-2.0
/**
 * One currency contract. `CURRENCY_SYMBOLS` is the single serializable
 * map; the control plane copies its value into the console's `currencySymbol`.
 * The console has no dependency on accounting (browser boundary), so this
 * node-side spec is the bridge that proves the two ends agree for every code.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { CURRENCY_SYMBOLS, currencySymbolOf } from '../src/money.ts'
import type { GatewayCurrency } from '../src/money.ts'
import { configureLocale, currencySymbol, resetLocale } from '../../console-app/src/lib/format.ts'

const currencies = Object.keys(CURRENCY_SYMBOLS) as GatewayCurrency[]

afterEach(() => {
  resetLocale()
})

describe('the one currency contract', () => {
  it('exposes every canonical symbol through one typed accessor', () => {
    expect(currencies).toEqual(['USD', 'CNY'])
    for (const currency of currencies) {
      expect(currencySymbolOf(currency)).toBe(CURRENCY_SYMBOLS[currency])
    }
  })

  it('makes the console resolve the canonical symbol once settings load', () => {
    for (const currency of currencies) {
      // This is what resolveLocale sends: currencySymbol = CURRENCY_SYMBOLS[currency].
      configureLocale({ currency, currencySymbol: currencySymbolOf(currency) })
      expect(currencySymbol()).toBe(CURRENCY_SYMBOLS[currency])
    }
  })

  it('falls back to the currency code, never a guessed glyph, before settings load', () => {
    for (const currency of currencies) {
      configureLocale({ currency })
      expect(currencySymbol()).toBe(currency)
      expect(currencySymbol()).not.toBe('$')
      expect(currencySymbol()).not.toBe('¥')
    }
    resetLocale()
    // No locale at all still shows a code (the documented default currency).
    expect(currencySymbol()).toBe('USD')
  })
})
