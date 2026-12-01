// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  priceClasses,
  selectRateCard,
  selectSkuTier,
  skuId,
} from '@aifudogs/gateway-accounting'
import type { RateCard, SkuRate } from '@aifudogs/gateway-accounting'

/**
 * Rate-card selection and multiplier edges (D-BILL-3, D33).
 *
 * A card is chosen by instant, a tier by the request's total input, and each
 * cache-write TTL by its own rate; every fallback is the documented one and no
 * class is charged twice.
 */

const sku = skuId({ provider: 'p', model: 'm' })
const classes = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }

/** A card with one SKU rate. */
function cardOf(rate: SkuRate, version = 'v1'): RateCard {
  return { version, validFrom: '1970-01-01T00:00:00.000Z', skus: { [sku]: rate } }
}

describe('the pricing guards', () => {
  it('refuses a discount outside zero to one', () => {
    const card = cardOf({ inputPer1M: 1, outputPer1M: 2 })
    expect(() => priceClasses(classes, sku, card, { contractDiscount: 1.5 }))
      .toThrow(/between 0 and 1/)
    expect(() => priceClasses(classes, sku, card, { tenantDiscount: -0.1 }))
      .toThrow(/between 0 and 1/)
    expect(() => priceClasses(classes, sku, card, { contractDiscount: Number.NaN }))
      .toThrow(/between 0 and 1/)
  })

  it('refuses a SKU the card does not price', () => {
    const card = cardOf({ inputPer1M: 1, outputPer1M: 2 })
    expect(() => priceClasses(classes, 'other:model:-:-:text', card))
      .toThrow(/does not price SKU "other:model:-:-:text"/)
  })
})

describe('the rate-card selection', () => {
  it('selects the latest eligible card regardless of input order', () => {
    const january: RateCard = { version: 'jan', validFrom: '2026-01-01T00:00:00.000Z', skus: {} }
    const june: RateCard = {
      version: 'jun',
      validFrom: '2026-06-01T00:00:00.000Z',
      validTo: '2026-12-01T00:00:00.000Z',
      skus: {},
    }
    const at = new Date('2026-07-01T00:00:00.000Z')
    expect(selectRateCard([january, june], at).version).toBe('jun')
    expect(selectRateCard([june, january], at).version).toBe('jun')
  })
})

describe('the tier selection', () => {
  it('ignores an invalid boundary and picks the highest valid one below the input', () => {
    const rate: SkuRate = {
      inputPer1M: 1,
      outputPer1M: 2,
      tiers: [
        { fromInputTokens: Number.NaN, inputPer1M: 9, outputPer1M: 9 },
        { fromInputTokens: 200_000, inputPer1M: 6, outputPer1M: 8 },
        { fromInputTokens: 100_000, inputPer1M: 3, outputPer1M: 4 },
      ],
    }
    expect(selectSkuTier(rate, 250_000)?.fromInputTokens).toBe(200_000)
    expect(selectSkuTier(rate, 150_000)?.fromInputTokens).toBe(100_000)
    expect(selectSkuTier(rate, 50_000)).toBeUndefined()
    expect(selectSkuTier({ inputPer1M: 1, outputPer1M: 2, tiers: [] }, 250_000)).toBeUndefined()
  })
})

describe('the cache-write TTL rates', () => {
  it('prices each TTL at its own rate and falls back for the unclassified write', () => {
    const card = cardOf({
      inputPer1M: 1,
      outputPer1M: 2,
      cacheWritePer1M: 10,
      cacheWrite5mPer1M: 20,
      cacheWrite30mPer1M: 30,
      cacheWrite1hPer1M: 40,
      cacheWrite12hPer1M: 50,
    })
    const priced = priceClasses({
      ...classes,
      cacheWrite: 400,
      cacheWriteTtls: [
        { ttl: '5m', tokens: 100 },
        { ttl: '30m', tokens: 100 },
        { ttl: '1h', tokens: 100 },
        { ttl: '12h', tokens: 100 },
      ],
    }, sku, card)
    expect(priced.list.micros).toBe(100 * (20 + 30 + 40 + 50))

    const unclassified = priceClasses({
      ...classes,
      cacheWrite: 100,
      cacheWriteTtls: [{ ttl: 'none', tokens: 100 }],
    }, sku, card)
    expect(unclassified.list.micros).toBe(1_000)
  })

  it('prices a tier\'s TTL overrides and falls back to the tier write rate', () => {
    const card = cardOf({
      inputPer1M: 1,
      outputPer1M: 2,
      cacheWritePer1M: 10,
      tiers: [{
        fromInputTokens: 1_000,
        inputPer1M: 3,
        outputPer1M: 4,
        cacheWrite5mPer1M: 5,
        cacheWrite30mPer1M: 6,
        cacheWrite1hPer1M: 7,
        cacheWrite12hPer1M: 8,
      }],
    })
    const priced = priceClasses({
      ...classes,
      input: 1_000,
      cacheWrite: 500,
      cacheWriteTtls: [
        { ttl: '5m', tokens: 100 },
        { ttl: '30m', tokens: 100 },
        { ttl: '1h', tokens: 100 },
        { ttl: '12h', tokens: 100 },
        { ttl: 'none', tokens: 100 },
      ],
    }, sku, card)
    // 1,000 input at the tier's 3, then 100 × (5 + 6 + 7 + 8) and the
    // unclassified write at the tier's write rate (its input rate).
    expect(priced.tierFromInputTokens).toBe(1_000)
    expect(priced.list.micros).toBe(3_000 + 2_600 + 300)
  })
})

describe('the tier fallbacks', () => {
  it('falls back to the tier input and output rates when it names no cache or reasoning rate', () => {
    const card = cardOf({
      inputPer1M: 1,
      outputPer1M: 2,
      tiers: [{ fromInputTokens: 1_000, inputPer1M: 3, outputPer1M: 4 }],
    })
    const priced = priceClasses({
      input: 1_000,
      cacheRead: 100,
      cacheWrite: 100,
      output: 100,
      reasoning: 100,
    }, sku, card)
    // Cache read/write at the tier's input rate; all output at the output rate
    // because the tier names no reasoning rate (so none is charged twice).
    expect(priced.list.micros).toBe(3_000 + 300 + 300 + 400)
  })

  it('prices reasoning at the tier rate and leaves it out of ordinary output', () => {
    const card = cardOf({
      inputPer1M: 1,
      outputPer1M: 2,
      tiers: [{
        fromInputTokens: 1_000,
        inputPer1M: 3,
        outputPer1M: 4,
        cacheReadPer1M: 0.5,
        cacheWritePer1M: 0.6,
        reasoningPer1M: 5,
      }],
    })
    const priced = priceClasses({
      input: 1_000,
      cacheRead: 100,
      cacheWrite: 100,
      output: 100,
      reasoning: 100,
    }, sku, card)
    expect(priced.list.micros).toBe(3_000 + 50 + 60 + 500)
  })

  it('never prices a negative ordinary-output remainder', () => {
    const card = cardOf({ inputPer1M: 1, outputPer1M: 100, reasoningPer1M: 5 })
    const priced = priceClasses({ ...classes, output: 5, reasoning: 10 }, sku, card)
    expect(priced.list.micros).toBe(50)
  })
})

describe('the multiplier composition', () => {
  it('uses a card-declared batch multiplier instead of the default half', () => {
    const card = cardOf({ inputPer1M: 10, outputPer1M: 0, batchMultiplier: 0.25 })
    const priced = priceClasses({ ...classes, input: 1_000_000 }, sku, card, { serviceTier: 'batch' })
    expect(priced.list.micros).toBe(10_000_000)
    expect(priced.effective.micros).toBe(2_500_000)
  })
})
