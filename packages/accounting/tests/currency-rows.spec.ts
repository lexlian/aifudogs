// SPDX-License-Identifier: Apache-2.0
/**
 * A priced row carries its billing list's currency all the way to `costOf()`
 * while a historical row without a currency still reads as USD.
 */

import { describe, expect, it } from 'vitest'
import { costOf, priceClasses, skuId } from '@aifudogs/gateway-accounting'
import type { RateCard } from '@aifudogs/gateway-accounting'

const sku = skuId({ provider: 'p', model: 'm' })
const classes = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, reasoning: 0 }

function cardOf(currency: 'USD' | 'CNY' | undefined, version: string): RateCard {
  const rate = currency === 'CNY'
    ? { inputPer1M: 6.7, outputPer1M: 13.4 }
    : { inputPer1M: 1, outputPer1M: 2 }
  return {
    version,
    validFrom: '1970-01-01T00:00:00.000Z',
    skus: { [sku]: { ...(currency === undefined ? {} : { currency }), ...rate } },
  }
}

describe('the priced row currency (§6.3/§6.6)', () => {
  it('prices a CNY SKU in CNY micros, without an FX at request time', () => {
    const priced = priceClasses(classes, sku, cardOf('CNY', 'cny-v1'))
    expect(priced.currency).toBe('CNY')
    expect(priced.list).toEqual({ micros: 20_100_000, currency: 'CNY' })
    expect(priced.contract).toEqual({ micros: 20_100_000, currency: 'CNY' })
    // The ledger row the pricing fact writes: the triple's contract amount and
    // the SKU's currency, never a second arithmetic.
    expect(costOf({ costMicros: priced.contract.micros, currency: priced.currency }).contract)
      .toEqual({ micros: 20_100_000, currency: 'CNY' })
  })

  it('keeps the USD arithmetic and stamps USD when the card names no currency', () => {
    const priced = priceClasses(classes, sku, cardOf(undefined, 'usd-v1'))
    expect(priced.currency).toBe('USD')
    expect(priced.list).toEqual({ micros: 3_000_000, currency: 'USD' })
  })

  it('reads a row with no currency as USD', () => {
    expect(costOf({ costMicros: 1_000 })).toEqual({
      list: { micros: 1_000, currency: 'USD' },
      effective: { micros: 1_000, currency: 'USD' },
      contract: { micros: 1_000, currency: 'USD' },
    })
    expect(costOf({ currency: 'CNY', costMicros: 1_000 }).contract)
      .toEqual({ micros: 1_000, currency: 'CNY' })
  })
})
