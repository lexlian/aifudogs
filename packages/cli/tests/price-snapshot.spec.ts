// SPDX-License-Identifier: Apache-2.0
/**
 * The price card is built once per snapshot.
 *
 * `rateFor` runs at the `complete` phase of every priced request, and it used to
 * rebuild the registry's card and rescan every model and target to answer
 * "which authority prices this SKU" on each call. Measured end to end at 1,000
 * models: +0.095 ms p50 per request of pure allocation. The cache is keyed on
 * the registry generation and the catalog object, so the count below is the
 * property — not a timing threshold.
 */

import { describe, expect, it } from 'vitest'
import type { PriceCatalog, RateCard } from '@aifudogs/gateway-accounting'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { buildPriceSnapshot, PriceSnapshotCache, resolveEffectivePrice } from '../src/price-snapshot.ts'
import type { CliConfig } from '../src/config.ts'

const config: CliConfig = {
  host: '127.0.0.1',
  port: 0,
  pricing: { validFrom: '2026-01-01T00:00:00Z' },
}
const generation = 'gen-test'

/** A registry descriptor. */
function model(overrides: Partial<ModelDescriptor> & Pick<ModelDescriptor, 'id'>): ModelDescriptor {
  return {
    capabilities: ['chat'],
    targets: [{ provider: 'mock', weight: 1 }],
    ...overrides,
  } as ModelDescriptor
}

describe('buildPriceSnapshot', () => {
  it('maps every served target to the authority its descriptor declares', () => {
    const snapshot = buildPriceSnapshot(config, generation, [
      // No pricing block, no source: the catalog is the default authority.
      model({ id: 'catalog-only' }),
      model({
        id: 'registry-priced',
        priceSource: 'registry',
        pricing: { inputPer1k: 0.001, outputPer1k: 0.002 },
      }),
      // A manual price without an explicit source is `auto` (catalog first).
      model({ id: 'auto-priced', pricing: { inputPer1k: 0.003, outputPer1k: 0.004 } }),
    ])
    expect([...snapshot.authorities]).toEqual([
      ['mock:catalog-only:-:-:text', 'catalog'],
      ['mock:registry-priced:-:-:text', 'registry'],
      ['mock:auto-priced:-:-:text', 'auto'],
    ])
  })

  it('names a target model by the id the provider serves, not the alias', () => {
    const snapshot = buildPriceSnapshot(config, generation, [
      model({ id: 'alias', targets: [{ provider: 'openai', model: 'gpt-4o-mini', weight: 1 }] }),
    ])
    expect([...snapshot.authorities.keys()]).toEqual(['openai:gpt-4o-mini:-:-:text'])
  })

  it('prices only a model that states rates, and converts per-1K to per-1M', () => {
    const snapshot = buildPriceSnapshot(config, generation, [
      model({ id: 'unpriced' }),
      model({
        id: 'priced',
        priceSource: 'registry',
        pricing: {
          inputPer1k: 0.001,
          outputPer1k: 0.002,
          cacheReadPer1k: 0.0001,
          tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.002, outputPer1k: 0.004 }],
        },
      }),
    ])
    expect(snapshot.registryCard?.version).toBe('registry@gen-test')
    expect(snapshot.registryCard?.skus['mock:priced:-:-:text']).toEqual({
      inputPer1M: 1,
      outputPer1M: 2,
      cacheReadPer1M: 0.1,
      tiers: [{ fromInputTokens: 200_000, inputPer1M: 2, outputPer1M: 4 }],
    })
    expect(snapshot.registryCard?.skus['mock:unpriced:-:-:text']).toBeUndefined()
  })

  it('stamps the registry generation, not a config field, as the card version', () => {
    const models = [model({
      id: 'priced',
      priceSource: 'registry',
      pricing: { inputPer1k: 1, outputPer1k: 2 },
    })]
    expect(buildPriceSnapshot(config, 'gen-1', models).registryCard?.version).toBe('registry@gen-1')
    expect(buildPriceSnapshot(config, 'gen-2', models).registryCard?.version).toBe('registry@gen-2')
  })

  it('collapses two targets of one model on one provider and model id', () => {
    const snapshot = buildPriceSnapshot(config, generation, [
      model({
        id: 'twice',
        priceSource: 'registry',
        pricing: { inputPer1k: 1, outputPer1k: 2 },
        targets: [
          { provider: 'mock', weight: 1 },
          { provider: 'mock', weight: 2 },
        ],
      }),
    ])
    expect(Object.keys(snapshot.registryCard?.skus ?? {})).toEqual(['mock:twice:-:-:text'])
  })

  it('has no card when nothing is priced', () => {
    expect(buildPriceSnapshot(config, generation, [model({ id: 'unpriced' })]).registryCard).toBeUndefined()
  })

  it('leaves a currency-only pricing block unpriced', () => {
    const snapshot = buildPriceSnapshot(config, generation, [
      model({ id: 'currency-only', pricing: { currency: 'CNY', billingCurrency: 'USD' } }),
    ])
    // No rate means no card and no registry price to fall back to: the
    // catalog stays the effective authority, exactly as with no block.
    expect(snapshot.registryCard).toBeUndefined()
    expect([...snapshot.authorities]).toEqual([['mock:currency-only:-:-:text', 'auto']])
  })
})

describe('resolveEffectivePrice', () => {
  const sku = 'mock:priced:-:-:text'
  const at = new Date('2026-11-30T00:00:00Z')
  const registryCard: RateCard = {
    version: 'registry@gen-test',
    validFrom: '2026-01-01T00:00:00Z',
    skus: { [sku]: { inputPer1M: 1, outputPer1M: 2 } },
  }
  const catalogCard: RateCard = {
    version: 'catalog@v1',
    validFrom: '2026-01-01T00:00:00Z',
    skus: { [sku]: { inputPer1M: 3, outputPer1M: 4 } },
  }
  const snapshot = (authority: 'registry' | 'catalog' | 'auto') => ({
    authorities: new Map([[sku, authority]]),
    registryCard,
  })
  const catalog = (card: RateCard | undefined): PriceCatalog => ({
    source: 'upstream',
    models: [],
    skus: card === undefined ? [] : [sku],
    skipped: [],
    find: () => undefined,
    cardAt: () => {
      if (card === undefined) throw new Error(`the price catalog does not price SKU "${sku}"`)
      return card
    },
  })

  it('returns the registry card and its declared source for registry authority', () => {
    expect(resolveEffectivePrice(sku, at, snapshot('registry'), catalog(catalogCard), 'catalog-source', 'local-dev')).toEqual({
      card: registryCard,
      sourceId: 'local-dev',
    })
  })

  it('returns the catalog card and its declared source for catalog authority', () => {
    expect(resolveEffectivePrice(sku, at, snapshot('catalog'), catalog(catalogCard), 'upstream', 'local-dev')).toEqual({
      card: catalogCard,
      sourceId: 'upstream',
    })
  })

  it('uses catalog first for auto authority and reports the catalog owner', () => {
    expect(resolveEffectivePrice(sku, at, snapshot('auto'), catalog(catalogCard), 'upstream', 'local-dev')).toEqual({
      card: catalogCard,
      sourceId: 'upstream',
    })
  })

  it('falls back to the registry owner when auto authority has no catalog rate', () => {
    expect(resolveEffectivePrice(sku, at, snapshot('auto'), catalog(undefined), 'upstream', 'local-dev')).toEqual({
      card: registryCard,
      sourceId: 'local-dev',
    })
  })

  it('never borrows a selected source id for a card that has no declared owner', () => {
    expect(resolveEffectivePrice(sku, at, snapshot('registry'), catalog(catalogCard), 'selected-catalog', undefined)).toEqual({
      card: registryCard,
      sourceId: undefined,
    })
    expect(resolveEffectivePrice(sku, at, snapshot('catalog'), catalog(catalogCard), undefined, 'selected-registry')).toEqual({
      card: catalogCard,
      sourceId: undefined,
    })
  })

  it('reports neither a card nor an owner when the authority cannot price the SKU', () => {
    expect(resolveEffectivePrice(sku, at, { authorities: new Map([[sku, 'registry']]), registryCard: undefined }, catalog(undefined), 'upstream', 'local-dev')).toEqual({
      card: undefined,
      sourceId: undefined,
    })
  })
})

describe('PriceSnapshotCache', () => {
  it('builds once for a registry generation and a catalog object', () => {
    let builds = 0
    const cache = new PriceSnapshotCache((inner, gen, models) => {
      builds++
      return buildPriceSnapshot(inner, gen, models)
    })
    const models = [model({ id: 'm' })]
    const catalog = { source: 'bundle' }
    const first = cache.for('gen-1', catalog, config, models)
    for (let index = 0; index < 50; index++) {
      expect(cache.for('gen-1', catalog, config, models)).toBe(first)
    }
    expect(builds).toBe(1)
  })

  it('rebuilds when the generation or the catalog changes', () => {
    let builds = 0
    const cache = new PriceSnapshotCache((inner, gen, models) => {
      builds++
      return buildPriceSnapshot(inner, gen, models)
    })
    const models = [model({ id: 'm' })]
    const catalog = {}
    cache.for('gen-1', undefined, config, models)
    // A committed registry swap.
    cache.for('gen-2', undefined, config, models)
    // A catalog refresh swaps the object without changing the generation.
    cache.for('gen-2', catalog, config, models)
    expect(builds).toBe(3)
  })
})
