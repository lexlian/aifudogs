// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { loadPriceCatalog, skuId } from '@aifudogs/gateway-accounting'
import type { PriceCatalog } from '@aifudogs/gateway-accounting'

/**
 * The catalog's untrusted-input refusals.
 *
 * Every malformed shape upstream can publish is refused by name: the model is
 * skipped with a reason that quotes the offending value, never coerced and
 * never priced as zero.
 */

/** A provider array in the upstream shape. */
function providers(models: unknown[]): unknown[] {
  return [{ id: 'test-provider', models }]
}

/** The skip reason per model id. */
function reasons(catalog: PriceCatalog): Map<string, string> {
  return new Map(catalog.skipped.map(skip => [skip.sku.split(':')[1]!, skip.reason]))
}

describe('the price entry guards', () => {
  it('refuses an entry that is not an object, has no prices, or has a non-object constraint', async () => {
    const catalog = await loadPriceCatalog(providers([
      { id: 'entry-not-object', prices: [5] },
      { id: 'entry-no-prices', prices: [{ constraint: { start_date: '2026-01-01' } }] },
      { id: 'constraint-not-object', prices: [{ constraint: 'whenever', prices: { input_mtok: 1, output_mtok: 2 } }] },
    ]))
    const reason = reasons(catalog)
    expect(reason.get('entry-not-object')).toMatch(/price entry must be an object/)
    expect(reason.get('entry-no-prices')).toMatch(/must carry a "prices" object/)
    expect(reason.get('constraint-not-object')).toMatch(/price constraint must be an object/)
  })

  it('refuses prices that are neither an object nor a non-empty array', async () => {
    const catalog = await loadPriceCatalog(providers([
      { id: 'scalar-prices', prices: 5 },
      { id: 'empty-prices', prices: [] },
      { id: 'missing-prices' },
    ]))
    const reason = reasons(catalog)
    expect(reason.get('scalar-prices')).toMatch(/must be an object or an array/)
    expect(reason.get('empty-prices')).toMatch(/no price entries/)
    expect(reason.get('missing-prices')).toMatch(/got undefined/)
  })

  it('refuses a start_date that is not a date string or predates the epoch', async () => {
    const catalog = await loadPriceCatalog(providers([
      { id: 'slash-date', prices: [{ constraint: { start_date: '2026/01/01' }, prices: { input_mtok: 1, output_mtok: 2 } }] },
      { id: 'null-date', prices: [{ constraint: { start_date: null }, prices: { input_mtok: 1, output_mtok: 2 } }] },
      { id: 'pre-epoch', prices: [{ constraint: { start_date: '1969-12-31' }, prices: { input_mtok: 1, output_mtok: 2 } }] },
    ]))
    const reason = reasons(catalog)
    expect(reason.get('slash-date')).toMatch(/must be a YYYY-MM-DD string/)
    expect(reason.get('null-date')).toMatch(/got null/)
    expect(reason.get('pre-epoch')).toMatch(/predates the epoch/)
  })

  it('refuses two unconstrained entries as ambiguous', async () => {
    const catalog = await loadPriceCatalog(providers([{
      id: 'two-baselines',
      prices: [
        { prices: { input_mtok: 1, output_mtok: 2 } },
        { prices: { input_mtok: 3, output_mtok: 4 } },
      ],
    }]))
    expect(reasons(catalog).get('two-baselines')).toMatch(/unconstrained price entries are ambiguous/)
  })
})

describe('the tier guards', () => {
  it('refuses an empty tier list, a non-object tier, and a boundary below one', async () => {
    const catalog = await loadPriceCatalog(providers([
      { id: 'empty-tiers', prices: { input_mtok: { base: 1, tiers: [] }, output_mtok: 2 } },
      { id: 'tiers-not-array', prices: { input_mtok: { base: 1, tiers: {} }, output_mtok: 2 } },
      { id: 'tier-not-object', prices: { input_mtok: { base: 1, tiers: [5] }, output_mtok: 2 } },
      { id: 'zero-start', prices: { input_mtok: { base: 1, tiers: [{ start: 0, price: 1 }] }, output_mtok: 2 } },
      { id: 'fractional-start', prices: { input_mtok: { base: 1, tiers: [{ start: 1.5, price: 1 }] }, output_mtok: 2 } },
    ]))
    const reason = reasons(catalog)
    expect(reason.get('empty-tiers')).toMatch(/non-empty array/)
    expect(reason.get('tiers-not-array')).toMatch(/non-empty array/)
    expect(reason.get('tier-not-object')).toMatch(/must be an object/)
    expect(reason.get('zero-start')).toMatch(/positive integer/)
    expect(reason.get('fractional-start')).toMatch(/positive integer/)
  })

  it('refuses two tiers that start at the same token count', async () => {
    const catalog = await loadPriceCatalog(providers([{
      id: 'duplicate-tier-start',
      prices: {
        input_mtok: { base: 1, tiers: [{ start: 100, price: 2 }, { start: 100, price: 3 }] },
        output_mtok: 2,
      },
    }]))
    expect(reasons(catalog).get('duplicate-tier-start')).toMatch(/two tiers starting at 100/)
  })

  it('maps every tiered unit onto the tier, including cache-write TTLs and reasoning', async () => {
    const catalog = await loadPriceCatalog(providers([{
      id: 'all-tiered',
      prices: {
        input_mtok: { base: 1, tiers: [{ start: 1_000, price: 2 }] },
        output_mtok: { base: 3, tiers: [{ start: 1_000, price: 4 }] },
        cache_read_mtok: { base: 0.1, tiers: [{ start: 1_000, price: 0.2 }] },
        cache_write_mtok: { base: 0.5, tiers: [{ start: 1_000, price: 0.6 }] },
        cache_write_5m_mtok: { base: 0.7, tiers: [{ start: 1_000, price: 0.8 }] },
        cache_write_1h_mtok: { base: 0.9, tiers: [{ start: 1_000, price: 1 }] },
        output_reasoning_mtok: { base: 3, tiers: [{ start: 1_000, price: 4 }] },
      },
    }]))
    const sku = skuId({ provider: 'test-provider', model: 'all-tiered' })
    const rate = catalog.cardAt(sku, new Date('2026-01-01T00:00:00Z')).skus[sku]!
    expect(rate).toMatchObject({
      inputPer1M: 1,
      outputPer1M: 3,
      cacheReadPer1M: 0.1,
      cacheWritePer1M: 0.5,
      cacheWrite5mPer1M: 0.7,
      cacheWrite1hPer1M: 0.9,
      reasoningPer1M: 3,
    })
    expect(rate.tiers).toEqual([{
      fromInputTokens: 1_000,
      inputPer1M: 2,
      outputPer1M: 4,
      cacheReadPer1M: 0.2,
      cacheWritePer1M: 0.6,
      cacheWrite5mPer1M: 0.8,
      cacheWrite1hPer1M: 1,
      reasoningPer1M: 4,
    }])
  })
})

describe('the effective-dating guards', () => {
  it('orders dated-only entries oldest first and back-fills the earliest before it starts', async () => {
    const catalog = await loadPriceCatalog(providers([{
      id: 'dated-only',
      prices: [
        { constraint: { start_date: '2026-06-01' }, prices: { input_mtok: 6, output_mtok: 6 } },
        { constraint: { start_date: '2026-01-01' }, prices: { input_mtok: 1, output_mtok: 1 } },
      ],
    }]))
    const sku = skuId({ provider: 'test-provider', model: 'dated-only' })
    const cards = catalog.find(sku)!.cards
    expect(cards).toHaveLength(2)
    expect(cards[0]!.validFrom).toBe('1970-01-01T00:00:00.000Z')
    expect(cards[1]!.validFrom).toBe('2026-06-01T00:00:00.000Z')
    expect(catalog.cardAt(sku, new Date('2025-12-31T23:59:59.000Z')).skus[sku]!.inputPer1M).toBe(1)
    expect(catalog.cardAt(sku, new Date('2026-06-01T00:00:00.000Z')).skus[sku]!.inputPer1M).toBe(6)
  })

  // Without an unconstrained baseline the earliest dated entry
  // must govern from the epoch until the *next* entry starts, so no instant
  // between the two entries is left unpriced.
  it('covers the window opened by the earliest date-only entry', async () => {
    const catalog = await loadPriceCatalog(providers([{
      id: 'dated-only-gap',
      prices: [
        { constraint: { start_date: '2026-06-01' }, prices: { input_mtok: 6, output_mtok: 6 } },
        { constraint: { start_date: '2026-01-01' }, prices: { input_mtok: 1, output_mtok: 1 } },
      ],
    }]))
    const sku = skuId({ provider: 'test-provider', model: 'dated-only-gap' })
    const cards = catalog.find(sku)!.cards
    expect(cards).toHaveLength(2)
    expect(cards[0]!.validFrom).toBe('1970-01-01T00:00:00.000Z')
    expect(cards[0]!.validTo).toBe('2026-06-01T00:00:00.000Z')
    expect(cards[1]!.validFrom).toBe('2026-06-01T00:00:00.000Z')
    expect(cards[1]!.validTo).toBeUndefined()
    // The gap between the two cards is priced by the earlier one, not refused.
    expect(catalog.cardAt(sku, new Date('2026-03-01T00:00:00.000Z')).skus[sku]!.inputPer1M).toBe(1)
    // Both boundaries: the day before the next card still bills the old rate,
    // and the next card's first instant bills the new one.
    expect(catalog.cardAt(sku, new Date('2026-05-31T23:59:59.999Z')).skus[sku]!.inputPer1M).toBe(1)
    expect(catalog.cardAt(sku, new Date('2026-06-01T00:00:00.000Z')).skus[sku]!.inputPer1M).toBe(6)
  })
})

describe('the structural guards', () => {
  it('refuses a provider that is not an object', async () => {
    await expect(loadPriceCatalog([42])).rejects.toThrow(/a provider must be an object/)
  })

  it('refuses a duplicate SKU and keeps exactly one priced model', async () => {
    const catalog = await loadPriceCatalog([{
      id: 'dup',
      models: [
        { id: 'm', prices: { input_mtok: 1, output_mtok: 2 } },
        { id: 'm', prices: { input_mtok: 3, output_mtok: 4 } },
      ],
    }])
    expect(catalog.skus).toEqual([skuId({ provider: 'dup', model: 'm' })])
    expect(catalog.skipped).toHaveLength(1)
    expect(catalog.skipped[0]!.reason).toMatch(/duplicate SKU/)
  })

  it('names the refused value in the skip reason', async () => {
    const catalog = await loadPriceCatalog(providers([
      { id: 'array-rate', prices: { input_mtok: [], output_mtok: 2 } },
      { id: 'object-rate', prices: { input_mtok: { base: {} }, output_mtok: 2 } },
      { id: 'string-rate', prices: { input_mtok: '1', output_mtok: 2 } },
      { id: 'boolean-rate', prices: { input_mtok: true, output_mtok: 2 } },
      { id: 'undefined-rate', prices: { input_mtok: {}, output_mtok: 2 } },
    ]))
    const reason = reasons(catalog)
    expect(reason.get('array-rate')).toMatch(/got an array/)
    expect(reason.get('object-rate')).toMatch(/got an object/)
    expect(reason.get('string-rate')).toMatch(/got "1"/)
    expect(reason.get('boolean-rate')).toMatch(/got true/)
    expect(reason.get('undefined-rate')).toMatch(/got undefined/)
  })
})
