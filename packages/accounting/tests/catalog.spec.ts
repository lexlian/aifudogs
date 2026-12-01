import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PRICE_CATALOG_SOURCE,
  asGatewayCurrency,
  calculatedList,
  formatMoney,
  loadPriceCatalog,
  loadRegistryPriceCatalog,
  priceClasses,
  priceTokens,
  roundRate,
  skuId,
} from '@aifudogs/gateway-accounting'
import type { PriceList } from '@aifudogs/gateway-accounting'
import type { PriceCatalog } from '@aifudogs/gateway-accounting'

/**
 * The `@pydantic/genai-prices` ingestion.
 *
 * The data the package bundles is pinned at 0.2.3, so these assertions are
 * deterministic. Nothing here touches the network, a clock, or a timer: every
 * instant is stated explicitly.
 */

/** The manifest, to prove the source constant and the dependency agree. */
const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { dependencies: Record<string, string> }

/** A provider array in the upstream shape, which `loadPriceCatalog` validates. */
function providers(models: unknown[]): unknown[] {
  return [{ id: 'test-provider', models }]
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the price catalog', () => {
  it('pins the ingestion source to the declared dependency', () => {
    expect(manifest.dependencies['@pydantic/genai-prices']).toBe('0.2.3')
    expect(PRICE_CATALOG_SOURCE).toBe('@pydantic/genai-prices@0.2.3')
  })

  it('loads the packaged data without a network call', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('the price catalog must not use the network')
    })
    const catalog = await loadPriceCatalog()
    // The bundled data covers the large majority of listed models; the rest
    // are refused, not defaulted (their reasons are in `skipped`).
    expect(catalog.models.length).toBeGreaterThan(1_000)
    expect(catalog.skus).toHaveLength(catalog.models.length)
    expect(catalog.skus).toEqual([...catalog.skus].sort())
    expect(catalog.source).toBe(PRICE_CATALOG_SOURCE)
  })

  it('maps a known model to the expected card', async () => {
    const catalog = await loadPriceCatalog()
    const sku = skuId({ provider: 'openai', model: 'gpt-4o-mini' })
    const model = catalog.find(sku)
    expect(model).toBeDefined()
    expect(model!.providerId).toBe('openai')
    expect(model!.modelId).toBe('gpt-4o-mini')
    expect(model!.cards).toHaveLength(1)

    const card = catalog.cardAt(sku, new Date('2026-11-11T00:00:00.000Z'))
    // The published OpenAI rate: $0.15 in, $0.60 out, $0.075 cached read.
    expect(card.skus[sku]).toEqual({
      inputPer1M: 0.15,
      outputPer1M: 0.6,
      cacheReadPer1M: 0.075,
    })
    expect(card.validTo).toBeUndefined()
    expect(card.version).toBe(`${PRICE_CATALOG_SOURCE}/openai/gpt-4o-mini@1970-01-01`)
  })

  it('dates a rate change and keeps the earlier rate in its own window', async () => {
    const catalog = await loadPriceCatalog()
    const sku = skuId({ provider: 'openai', model: 'o3' })
    const cards = catalog.find(sku)!.cards
    expect(cards).toHaveLength(2)
    expect(cards[0]!.validTo).toBe(cards[1]!.validFrom)
    expect(cards[0]!.version).not.toBe(cards[1]!.version)

    const before = catalog.cardAt(sku, new Date('2025-06-09T23:59:59.999Z'))
    const after = catalog.cardAt(sku, new Date('2025-06-10T00:00:00.000Z'))
    expect(before.skus[sku]!.inputPer1M).toBe(10)
    expect(before.skus[sku]!.outputPer1M).toBe(40)
    expect(after.skus[sku]!.inputPer1M).toBe(2)
    expect(after.skus[sku]!.outputPer1M).toBe(8)
    // A past record re-prices under the card it was priced with.
    expect(catalog.cardAt(sku, new Date('2025-06-09T00:00:00.000Z')).version).toBe(before.version)
  })

  it('refuses an unknown SKU instead of defaulting it', async () => {
    const catalog = await loadPriceCatalog()
    expect(catalog.find('openai:not-a-model:-:-:text')).toBeUndefined()
    expect(() => catalog.cardAt('openai:not-a-model:-:-:text', new Date('2026-11-11T00:00:00.000Z'))).toThrow(
      /does not price SKU/,
    )
    // A refused model is refused at lookup too — it is never priced as zero.
    expect(catalog.skipped.length).toBeGreaterThan(0)
    const refused = catalog.skipped[0]!
    expect(catalog.find(refused.sku)).toBeUndefined()
    expect(() => catalog.cardAt(refused.sku, new Date('2026-11-11T00:00:00.000Z'))).toThrow(/does not price SKU/)
  })

  it('refuses an invalid instant', async () => {
    const catalog = await loadPriceCatalog()
    const sku = skuId({ provider: 'openai', model: 'gpt-4o-mini' })
    expect(() => catalog.cardAt(sku, new Date(Number.NaN))).toThrow(/invalid instant/)
  })

  it('refuses malformed input at the structure level', async () => {
    await expect(loadPriceCatalog('not a provider array')).rejects.toThrow(/must be an array of providers/)
    await expect(loadPriceCatalog([{ id: 'test-provider' }])).rejects.toThrow(/no "models" array/)
    await expect(loadPriceCatalog([{ models: [] }])).rejects.toThrow(/must be a non-empty string/)
    await expect(loadPriceCatalog([{ id: 'test-provider', models: ['nope'] }])).rejects.toThrow(/not an object/)
  })

  it('maps a 1-hour cache-write rate to its own TTL rate (D-BILL-3)', async () => {
    const catalog = await loadPriceCatalog(providers([{
      id: 'ttl',
      prices: {
        input_mtok: 1,
        output_mtok: 2,
        cache_write_mtok: 1.25,
        cache_write_1h_mtok: 2,
      },
    }]))
    const sku = skuId({ provider: 'test-provider', model: 'ttl' })
    const rate = catalog.cardAt(sku, new Date('2026-01-01T00:00:00Z')).skus[sku]!
    expect(rate.cacheWritePer1M).toBe(1.25)
    expect(rate.cacheWrite1hPer1M).toBe(2)
  })

  it('skips a model whose price cannot be mapped faithfully', async () => {
    const catalog = await loadPriceCatalog(
      providers([
        // A string is not a price.
        { id: 'plain-string', prices: { input_mtok: '1', output_mtok: 2 } },
        // Tiers that do not line up across units cannot be represented.
        {
          id: 'mismatched-tiers',
          prices: {
            input_mtok: { base: 3, tiers: [{ start: 200_000, price: 6 }] },
            output_mtok: { base: 15, tiers: [{ start: 100_000, price: 30 }] },
          },
        },
        // A negative rate is not a price.
        { id: 'negative', prices: { input_mtok: -1, output_mtok: 2 } },
        // No output rate means the model cannot be billed.
        { id: 'half', prices: { input_mtok: 1 } },
        // Off-peak pricing is time-of-day, not effective-dated.
        {
          id: 'off-peak',
          prices: [
            { prices: { input_mtok: 1, output_mtok: 2 } },
            {
              constraint: { type: 'time_of_date', start_time: '00:30:00Z', end_time: '16:30:00Z' },
              prices: { input_mtok: 0.5, output_mtok: 1 },
            },
          ],
        },
        // A malformed start date is not a window.
        { id: 'bad-date', prices: [{ constraint: { start_date: '2026-13-01' }, prices: { input_mtok: 1, output_mtok: 2 } }] },
        // Two entries on the same date are ambiguous.
        {
          id: 'duplicate-date',
          prices: [
            { constraint: { start_date: '2026-01-01' }, prices: { input_mtok: 1, output_mtok: 2 } },
            { constraint: { start_date: '2026-01-01' }, prices: { input_mtok: 3, output_mtok: 4 } },
          ],
        },
        // One well-formed model survives alongside the refusals.
        { id: 'good', prices: { input_mtok: 1, output_mtok: 2 } },
      ]),
    )

    expect(catalog.skus).toEqual([skuId({ provider: 'test-provider', model: 'good' })])
    const refused = catalog.skipped.map(skip => skip.sku.split(':')[1])
    expect(refused).toEqual([
      'bad-date', 'duplicate-date', 'half', 'mismatched-tiers', 'negative', 'off-peak', 'plain-string',
    ])
    expect(catalog.skipped.find(skip => skip.sku.includes('mismatched-tiers'))!.reason)
      .toMatch(/tier boundaries differ across units/)
    expect(catalog.skipped.find(skip => skip.sku.includes('off-peak'))!.reason).toMatch(/not effective-dated/)
    expect(catalog.skipped.find(skip => skip.sku.includes('half'))!.reason).toMatch(/are required/)
  })

  it('maps a tiered unit onto SkuRate.tiers and prices both sides of the boundary (D33)', async () => {
    const catalog = await loadPriceCatalog(
      providers([{
        id: 'tiered-ok',
        prices: {
          input_mtok: { base: 3, tiers: [{ start: 200_000, price: 6 }] },
          output_mtok: { base: 15, tiers: [{ start: 200_000, price: 22.5 }] },
          cache_read_mtok: { base: 0.3, tiers: [{ start: 200_000, price: 0.6 }] },
        },
      }]),
    )
    const sku = skuId({ provider: 'test-provider', model: 'tiered-ok' })
    const card = catalog.cardAt(sku, new Date('2026-11-11T00:00:00.000Z'))
    expect(card.skus[sku]).toMatchObject({
      inputPer1M: 3,
      outputPer1M: 15,
      cacheReadPer1M: 0.3,
      tiers: [{ fromInputTokens: 200_000, inputPer1M: 6, outputPer1M: 22.5, cacheReadPer1M: 0.6 }],
    })
    expect(priceClasses(
      { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 1_000, reasoning: 0 }, sku, card,
    ).list.micros).toBe(300_000 + 15_000)
    expect(priceClasses(
      { input: 250_000, cacheRead: 0, cacheWrite: 0, output: 1_000, reasoning: 0 }, sku, card,
    ).list.micros).toBe(1_500_000 + 22_500)
  })

  it('prices a real long-context model from the packaged data', async () => {
    const catalog = await loadPriceCatalog()
    const sku = skuId({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
    const card = catalog.cardAt(sku, new Date('2026-11-11T00:00:00.000Z'))
    const rate = card.skus[sku]!
    expect(rate.tiers?.[0]).toMatchObject({ fromInputTokens: 200_000, inputPer1M: 6, outputPer1M: 22.5 })
    // The catalog no longer refuses the tiered models it can represent.
    expect(catalog.skipped.some(skip => skip.sku === sku)).toBe(false)
  })

  it('reads a start_date without a "type" discriminator', async () => {
    const catalog = await loadPriceCatalog(
      providers([
        {
          id: 'dated',
          prices: [
            { prices: { input_mtok: 1, output_mtok: 2 } },
            { constraint: { start_date: '2026-01-01' }, prices: { input_mtok: 3, output_mtok: 4 } },
          ],
        },
      ]),
    )
    const sku = skuId({ provider: 'test-provider', model: 'dated' })
    expect(catalog.cardAt(sku, new Date('2025-12-31T23:59:59.000Z')).skus[sku]!.inputPer1M).toBe(1)
    expect(catalog.cardAt(sku, new Date('2026-01-01T00:00:00.000Z')).skus[sku]!.inputPer1M).toBe(3)
  })

  it('maps to integer micros of the rate currency with no float drift', async () => {
    const catalog = await loadPriceCatalog()
    const sku = skuId({ provider: 'openai', model: 'gpt-4o-mini' })
    const card = catalog.cardAt(sku, new Date('2026-11-11T00:00:00.000Z'))
    const rate = card.skus[sku]!

    // $0.15 per million tokens is 150,000 USD micros, exactly.
    expect(priceTokens(1_000_000, rate.inputPer1M)).toEqual({ micros: 150_000, currency: 'USD' })
    expect(priceTokens(1_000_000, rate.cacheReadPer1M!)).toEqual({ micros: 75_000, currency: 'USD' })
    expect(priceTokens(1_000_000, rate.outputPer1M)).toEqual({ micros: 600_000, currency: 'USD' })

    const priced = priceClasses(
      { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 1_000_000, reasoning: 0 },
      sku,
      card,
    )
    expect(priced.list).toEqual({ micros: 150_000 + 75_000 + 600_000, currency: 'USD' })
    expect(formatMoney(priced.list)).toBe('$0.825000')
    for (const amount of [priced.list, priced.effective, priced.contract]) {
      expect(Number.isSafeInteger(amount.micros)).toBe(true)
    }
    // Every mapped rate survives the integer check `money()` enforces.
    for (const model of catalog.models) {
      for (const modelCard of model.cards) {
        const rate = modelCard.skus[model.sku]!
        for (const value of [
          rate.inputPer1M,
          rate.outputPer1M,
          rate.cacheReadPer1M ?? 0,
          rate.cacheWritePer1M ?? 0,
          rate.reasoningPer1M ?? 0,
        ]) {
          expect(Number.isSafeInteger(priceTokens(1_000_000, value).micros)).toBe(true)
        }
      }
    }
  })

  it('exposes the catalog type without leaking the upstream schema', async () => {
    const catalog: PriceCatalog = await loadPriceCatalog()
    expect(typeof catalog.find).toBe('function')
    expect(typeof catalog.cardAt).toBe('function')
  })
})

describe('authored list currency and conversion', () => {
  it('stamps the source default currency, and a per-model row overrides it', async () => {
    const data = providers([
      { id: 'p', prices: { input_mtok: 1, output_mtok: 2 } },
      { id: 'm', currency: 'CNY', prices: { input_mtok: 6.7, output_mtok: 13.4 } },
    ])
    const catalog = await loadPriceCatalog(data, { defaultCurrency: 'CNY' })
    const base = catalog.cardAt(skuId({ provider: 'test-provider', model: 'p' }), new Date()).skus
    const overridden = catalog.cardAt(skuId({ provider: 'test-provider', model: 'm' }), new Date()).skus
    expect(base[skuId({ provider: 'test-provider', model: 'p' })]!.currency).toBe('CNY')
    expect(overridden[skuId({ provider: 'test-provider', model: 'm' })]!.currency).toBe('CNY')
  })

  it('leaves legacy rates unstamped when no default is supplied', async () => {
    const catalog = await loadPriceCatalog(providers([{ id: 'x', prices: { input_mtok: 1, output_mtok: 2 } }]))
    const rate = catalog.cardAt(skuId({ provider: 'test-provider', model: 'x' }), new Date()).skus
    expect(rate[skuId({ provider: 'test-provider', model: 'x' })]!.currency).toBeUndefined()
  })

  it('refuses an unknown per-model currency rather than defaulting', async () => {
    const data = providers([{ id: 'bad', currency: 'EUR', prices: { input_mtok: 1, output_mtok: 2 } }])
    const catalog = await loadPriceCatalog(data, { defaultCurrency: 'CNY' })
    expect(catalog.find(skuId({ provider: 'test-provider', model: 'bad' }))).toBeUndefined()
    expect(catalog.skipped[0]!.reason).toMatch(/currency/)
  })

  it('validates currency codes at the boundary', () => {
    expect(asGatewayCurrency('USD')).toBe('USD')
    expect(asGatewayCurrency('CNY')).toBe('CNY')
    expect(asGatewayCurrency('EUR')).toBeUndefined()
    expect(asGatewayCurrency(42)).toBeUndefined()
  })

  it('rounds converted list rates half-up at the fourth decimal', () => {
    expect(roundRate(0.15 * 6.7)).toBe(1.005)
    expect(roundRate(1.23445)).toBe(1.2345)
    expect(roundRate(1.23444)).toBe(1.2344)
  })

  it('materializes a calculated list and freezes its rate and date', () => {
    const usd: PriceList = {
      currency: 'USD',
      rates: { input: 0.15, output: 0.6 },
      origin: 'website',
      sourceId: 'upstream',
      digest: 'sha256:abc',
      authored: { unit: 'per1m', currency: 'USD', input: 0.15, output: 0.6 },
    }
    const cny = calculatedList(usd, 'CNY', { rate: 6.7, asOf: '2026-11-27' })
    expect(cny.origin).toBe('calculated')
    expect(cny.currency).toBe('CNY')
    expect(cny.rates).toEqual({ input: 1.005, output: 4.02 })
    expect(cny.calculatedFrom).toEqual({
      sourceId: 'upstream', currency: 'USD', rate: 6.7, asOf: '2026-11-27', digest: 'sha256:abc',
    })
    // The id names the source list's currency; the quote is provenance only.
    expect(cny.sourceId).toBe('upstream@USD')
    expect(cny.authored).toEqual({ unit: 'per1m', currency: 'USD', input: 0.15, output: 0.6 })
    // The original is untouched.
    expect(usd.rates).toEqual({ input: 0.15, output: 0.6 })
  })
})

describe('the registry price catalog', () => {
  const AT = new Date('2026-11-27T09:00:00.000Z')

  /** Read one SKU's rate at a fixed instant. */
  function rateOf(catalog: PriceCatalog, sku: string) {
    return catalog.cardAt(sku, AT).skus[sku]!
  }

  /** One well-formed registry row. */
  function row(id: string, pricing: Record<string, unknown> = { inputPer1k: 1, outputPer1k: 2 }) {
    return { id, pricing }
  }

  it('accepts a bare array and a { models: [...] } document identically', async () => {
    const data = row('mock-chat', { inputPer1k: 0.00015, outputPer1k: 0.0006 })
    const bare = await loadRegistryPriceCatalog([data])
    const wrapped = await loadRegistryPriceCatalog({ version: 'gen-1', models: [data] })
    const sku = skuId({ provider: 'local', model: 'mock-chat' })

    expect(bare.models).toEqual(wrapped.models)
    expect(bare.skus).toEqual([sku])
    expect(bare.source).toBe('registry@unknown')
    expect(wrapped.source).toBe('registry@unknown')
    expect(bare.find(sku)).toEqual(wrapped.find(sku))
    expect(wrapped.cardAt(sku, AT).version).toBe('registry@unknown')
  })

  it('names the SKU from the provider and model, defaulting to local and id', async () => {
    const catalog = await loadRegistryPriceCatalog([
      row('local-row'),
      { id: 'canonical-id', provider: 'openai', model: 'gpt-4o', pricing: { inputPer1k: 1, outputPer1k: 2 } },
    ])
    expect(catalog.skus).toEqual([
      skuId({ provider: 'local', model: 'local-row' }),
      skuId({ provider: 'openai', model: 'gpt-4o' }),
    ].sort())
    expect(catalog.find(skuId({ provider: 'openai', model: 'gpt-4o' }))).toMatchObject({
      providerId: 'openai', modelId: 'gpt-4o',
    })
  })

  it('converts every per-1K rate to per-1M', async () => {
    const catalog = await loadRegistryPriceCatalog([row('all-rates', {
      inputPer1k: 0.00015,
      outputPer1k: 0.0006,
      cacheReadPer1k: 0.000075,
      cacheWritePer1k: 0.0001,
      cacheWrite5mPer1k: 0.0002,
      cacheWrite30mPer1k: 0.0003,
      cacheWrite1hPer1k: 0.0004,
      cacheWrite12hPer1k: 0.0005,
      reasoningPer1k: 0.00025,
    })])
    const rate = rateOf(catalog, skuId({ provider: 'local', model: 'all-rates' }))
    expect(rate.inputPer1M).toBeCloseTo(0.15)
    expect(rate.outputPer1M).toBeCloseTo(0.6)
    expect(rate.cacheReadPer1M).toBeCloseTo(0.075)
    expect(rate.cacheWritePer1M).toBeCloseTo(0.1)
    expect(rate.cacheWrite5mPer1M).toBeCloseTo(0.2)
    expect(rate.cacheWrite30mPer1M).toBeCloseTo(0.3)
    expect(rate.cacheWrite1hPer1M).toBeCloseTo(0.4)
    expect(rate.cacheWrite12hPer1M).toBeCloseTo(0.5)
    expect(rate.reasoningPer1M).toBeCloseTo(0.25)
  })

  it('converts tier rates and orders their boundaries', async () => {
    const catalog = await loadRegistryPriceCatalog([row('tiered', {
      inputPer1k: 0.001,
      outputPer1k: 0.002,
      tiers: [
        { fromInputTokens: 200_000, inputPer1k: 0.003, outputPer1k: 0.004, cacheReadPer1k: 0.0005 },
        { fromInputTokens: 100_000, outputPer1k: 0.006 },
      ],
    })])
    const rate = rateOf(catalog, skuId({ provider: 'local', model: 'tiered' }))
    expect(rate.inputPer1M).toBeCloseTo(1)
    expect(rate.outputPer1M).toBeCloseTo(2)
    expect(rate.tiers).toEqual([
      { fromInputTokens: 100_000, outputPer1M: 6 },
      { fromInputTokens: 200_000, inputPer1M: 3, outputPer1M: 4, cacheReadPer1M: 0.5 },
    ])
  })

  it('stamps declared currencies and applies the default to undeclared rows', async () => {
    const catalog = await loadRegistryPriceCatalog([
      { id: 'row-currency', currency: 'CNY', pricing: { inputPer1k: 1, outputPer1k: 2 } },
      row('pricing-currency', { inputPer1k: 1, outputPer1k: 2, currency: 'USD' }),
      row('billing-currency', { inputPer1k: 1, outputPer1k: 2, billingCurrency: 'CNY' }),
      row('defaulted'),
      { id: 'bad-row', currency: 'EUR', pricing: { inputPer1k: 1, outputPer1k: 2 } },
      row('bad-pricing', { inputPer1k: 1, outputPer1k: 2, currency: 'EUR' }),
      row('bad-billing', { inputPer1k: 1, outputPer1k: 2, billingCurrency: 'EUR' }),
    ], { defaultCurrency: 'CNY' })

    expect(catalog.skus.map(sku => sku.split(':')[1]).sort()).toEqual([
      'billing-currency', 'defaulted', 'pricing-currency', 'row-currency',
    ])
    expect(rateOf(catalog, skuId({ provider: 'local', model: 'row-currency' })).currency).toBe('CNY')
    expect(rateOf(catalog, skuId({ provider: 'local', model: 'pricing-currency' })).currency).toBe('USD')
    expect(rateOf(catalog, skuId({ provider: 'local', model: 'billing-currency' })).currency).toBe('CNY')
    expect(rateOf(catalog, skuId({ provider: 'local', model: 'defaulted' })).currency).toBe('CNY')
    expect(catalog.skipped).toHaveLength(3)
    for (const skip of catalog.skipped) expect(skip.reason).toMatch(/[Cc]urrency/)
  })

  it('leaves rates unstamped when no currency is declared or defaulted', async () => {
    const catalog = await loadRegistryPriceCatalog([row('unstamped')])
    expect(rateOf(catalog, skuId({ provider: 'local', model: 'unstamped' })).currency).toBeUndefined()
  })

  it('skips models with no rates instead of pricing them as zero', async () => {
    const catalog = await loadRegistryPriceCatalog([
      { id: 'currency-only', currency: 'USD' },
      { id: 'empty-pricing', pricing: {} },
      { id: 'no-pricing' },
      row('good'),
    ])
    expect(catalog.skus).toEqual([skuId({ provider: 'local', model: 'good' })])
    expect(catalog.skipped.map(skip => skip.sku.split(':')[1])).toEqual([
      'currency-only', 'empty-pricing', 'no-pricing',
    ])
    for (const skip of catalog.skipped) expect(skip.reason).toMatch(/unpriced|priced as zero/)
  })

  it('refuses a duplicate SKU rather than overwriting the earlier card', async () => {
    const catalog = await loadRegistryPriceCatalog([
      row('dup', { inputPer1k: 1, outputPer1k: 2 }),
      row('dup', { inputPer1k: 3, outputPer1k: 4 }),
      { id: 'other-id', provider: 'local', model: 'dup', pricing: { inputPer1k: 5, outputPer1k: 6 } },
    ])
    expect(catalog.skus).toEqual([skuId({ provider: 'local', model: 'dup' })])
    expect(catalog.skipped).toHaveLength(2)
    for (const skip of catalog.skipped) expect(skip.reason).toMatch(/duplicate SKU/)
    expect(rateOf(catalog, skuId({ provider: 'local', model: 'dup' })).inputPer1M).toBe(1_000)
  })

  it('skips malformed rows instead of throwing', async () => {
    const catalog = await loadRegistryPriceCatalog([
      'not a row',
      { pricing: { inputPer1k: 1, outputPer1k: 2 } },
      row('string-rate', { inputPer1k: '1', outputPer1k: 2 }),
      row('negative', { inputPer1k: -1, outputPer1k: 2 }),
      row('half', { inputPer1k: 1 }),
      row('bad-tier', { inputPer1k: 1, outputPer1k: 2, tiers: [{ fromInputTokens: 0, inputPer1k: 2 }] }),
      row('duplicate-tier', {
        inputPer1k: 1, outputPer1k: 2,
        tiers: [{ fromInputTokens: 100, inputPer1k: 2 }, { fromInputTokens: 100, inputPer1k: 3 }],
      }),
      { id: 'not-object-pricing', pricing: 3 },
      row('good'),
    ])
    expect(catalog.skus).toEqual([skuId({ provider: 'local', model: 'good' })])
    expect(catalog.skipped).toHaveLength(8)
    expect(catalog.skipped.find(skip => skip.sku.includes('string-rate'))!.reason).toMatch(/finite non-negative/)
    expect(catalog.skipped.find(skip => skip.sku.includes('half'))!.reason).toMatch(/are required/)
    expect(catalog.skipped.find(skip => skip.sku.includes('bad-tier'))!.reason).toMatch(/positive integer/)
    expect(catalog.skipped.find(skip => skip.sku.includes('duplicate-tier'))!.reason).toMatch(/two tiers start/)
  })

  it('throws only for a wrong top-level shape', async () => {
    await expect(loadRegistryPriceCatalog('not a document')).rejects.toThrow(/must be an array of models/)
    await expect(loadRegistryPriceCatalog(null)).rejects.toThrow(/must be an array of models/)
    await expect(loadRegistryPriceCatalog({ models: {} })).rejects.toThrow(/must be an array of models/)
  })

  it('dates the single card from the options and freezes the catalog', async () => {
    const sku = skuId({ provider: 'local', model: 'dated' })
    const catalog = await loadRegistryPriceCatalog([row('dated')], {
      version: 'gen-9',
      validFrom: '2026-01-01T00:00:00.000Z',
    })
    const card = catalog.find(sku)!.cards[0]!
    expect(card.version).toBe('registry@gen-9')
    expect(card.validFrom).toBe('2026-01-01T00:00:00.000Z')
    expect(card.validTo).toBeUndefined()
    expect(Object.isFrozen(catalog)).toBe(true)
    expect(Object.isFrozen(catalog.models)).toBe(true)
    expect(Object.isFrozen(catalog.skipped)).toBe(true)
    expect(() => catalog.cardAt(sku, new Date('2025-12-31T00:00:00.000Z'))).toThrow(/no rate card covers/)
    expect(catalog.cardAt(sku, AT).version).toBe('registry@gen-9')
  })
})
