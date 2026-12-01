// SPDX-License-Identifier: Apache-2.0
/**
 * The price card and the SKU→authority map, built once per snapshot.
 *
 * `rateFor(sku, at)` runs at the `complete` phase of every priced request. It
 * used to rebuild the whole registry card (`rateCardOf`, allocating one
 * `SkuRate` per served target plus the tier arrays) and rescan every model and
 * target to answer "which authority prices this SKU" — on every request, for
 * facts that change only when a registry generation or a catalog refresh
 * installs. Measured end to end at 1,000 models: +0.095 ms p50 per request of
 * pure allocation.
 *
 * The cache is keyed on the registry **generation id** (the string a committed
 * swap changes) and the catalog **object** (the reference a refresh swaps).
 * Effective-dated card *selection* stays in `rateFor`; only construction moved
 * here.
 */

import { skuId } from '@aifudogs/gateway-accounting'
import type { PriceCatalog, RateCard, SkuRate } from '@aifudogs/gateway-accounting'
import { priceAuthorityOf } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelPricing, PriceAuthority } from '@aifudogs/gateway-registry'
import type { CliConfig } from './config.ts'

/**
 * The registry's per-1K rate fields and the per-1M card field each becomes
 * (D69), in the order a card rate lists them.
 *
 * One key table: a tenth pricing class is one row here, not two near-identical
 * blocks (flat rate and tier) where a forgotten one is silently unpriced.
 */
const PRICE_CLASSES = [
  ['cacheReadPer1k', 'cacheReadPer1M'],
  ['cacheWritePer1k', 'cacheWritePer1M'],
  ['cacheWrite5mPer1k', 'cacheWrite5mPer1M'],
  ['cacheWrite30mPer1k', 'cacheWrite30mPer1M'],
  ['cacheWrite1hPer1k', 'cacheWrite1hPer1M'],
  ['cacheWrite12hPer1k', 'cacheWrite12hPer1M'],
  ['reasoningPer1k', 'reasoningPer1M'],
] as const

/** A per-1K rate field the card converts. */
type Per1kRate = (typeof PRICE_CLASSES)[number][0]

/** A per-1M rate field the conversion writes. */
type Per1mRate = (typeof PRICE_CLASSES)[number][1]

/** A block that actually states rates; a currency-only block is unpriced. */
type PricedRates = ModelPricing & {
  readonly inputPer1k: number
  readonly outputPer1k: number
}

/** Narrow an optional-rate block to one the card can price. */
function hasRates(pricing: ModelPricing): pricing is PricedRates {
  return pricing.inputPer1k !== undefined && pricing.outputPer1k !== undefined
}

/**
 * The optional per-1M rates stated by one price block, in table order.
 * @param pricing - the registry block, per 1K.
 * @returns only the classes the block states.
 */
function optionalPer1M(pricing: Partial<Record<Per1kRate, number>>): Partial<Record<Per1mRate, number>> {
  const rates: Partial<Record<Per1mRate, number>> = {}
  for (const [from, to] of PRICE_CLASSES) {
    const per1k = pricing[from]
    if (per1k !== undefined) rates[to] = per1k * 1000
  }
  return rates
}

/**
 * Convert one registry price block (per 1K) to a card rate (per 1M).
 * @param pricing - the flat rate or one long-context tier.
 * @returns the card rate.
 */
function toPer1M(pricing: PricedRates): SkuRate {
  return {
    // The registry states a per-1K cost; the rate card is per 1M.
    inputPer1M: pricing.inputPer1k * 1000,
    outputPer1M: pricing.outputPer1k * 1000,
    ...optionalPer1M(pricing),
  }
}

/**
 * Build the deployment's static price card (D69, D71).
 *
 * The rates travel with the models, so the card is built from the **registry
 * descriptors**, not the deployment config. A SKU is one target: the provider
 * plus the model id that provider serves, which is exactly what the pricing
 * plugin reads off the resolved route. Only a model with a pricing block is
 * priced. An unpriced model leaves its record without a cost rather than
 * inventing one, and the console shows it as unpriced — the same "no
 * fabricated number" rule as every other panel.
 * @param config - the deployment configuration (the card's validity window).
 * @param generation - the registry generation whose rates these are.
 * @param models - the registry descriptors.
 * @returns the card, or `undefined` when no model has rates.
 */
function rateCardOf(config: CliConfig, generation: string, models: readonly ModelDescriptor[]): RateCard | undefined {
  const skus: Record<string, SkuRate> = {}
  let priced = 0
  for (const model of models) {
    const pricing = model.pricing
    if (pricing === undefined || !hasRates(pricing)) continue
    for (const target of model.targets) {
      const sku = skuId({ provider: target.provider, model: target.model ?? model.id })
      // Two targets of one model on the same provider and model id are one
      // SKU; the second visit would write the same rate.
      if (skus[sku] !== undefined) continue
      skus[sku] = {
        ...toPer1M(pricing),
        ...(pricing.tiers !== undefined && pricing.tiers.length > 0
          ? {
            tiers: pricing.tiers.map(tier => ({
              fromInputTokens: tier.fromInputTokens,
              ...toPer1M(tier),
            })),
          }
          : {}),
      }
      priced += 1
    }
  }
  if (priced === 0) return undefined
  return {
    // The registry generation owns these rates: a committed registry swap
    // changes the generation, so the marker stamped on billed rows changes
    // exactly when prices do — not on an unrelated config or bundle revision.
    version: `registry@${generation}`,
    validFrom: config.pricing?.validFrom ?? '1970-01-01T00:00:00Z',
    skus,
  }
}

/** Everything a request-time price lookup needs, built from one snapshot. */
export interface PriceSnapshot {
  /** The authority of every served SKU, keyed by SKU id. */
  readonly authorities: ReadonlyMap<string, PriceAuthority>
  /** The card the registry states, when any served model carries a price. */
  readonly registryCard: RateCard | undefined
}

/** The card that actually bills and the declared source id that owns it. */
export interface EffectivePrice {
  readonly card: RateCard | undefined
  readonly sourceId: string | undefined
}

/**
 * Resolve a SKU through the same authority/fallback path used for billing.
 * Source ids are supplied only for real, selected declarations; an unnamed
 * bundle or an unselected registry never borrows another source's identity.
 */
export function resolveEffectivePrice(
  sku: string,
  at: Date,
  snapshot: PriceSnapshot,
  catalog: PriceCatalog | undefined,
  catalogSourceId: string | undefined,
  registrySourceId: string | undefined,
): EffectivePrice {
  const authority = snapshot.authorities.get(sku) ?? 'catalog'
  const fromRegistry = (): RateCard | undefined =>
    snapshot.registryCard?.skus[sku] === undefined ? undefined : snapshot.registryCard
  const fromCatalog = (): RateCard | undefined => {
    try {
      return catalog?.cardAt(sku, at)
    } catch {
      return undefined
    }
  }
  if (authority === 'registry') {
    const card = fromRegistry()
    return { card, sourceId: card === undefined ? undefined : registrySourceId }
  }
  if (authority === 'catalog') {
    const card = fromCatalog()
    return { card, sourceId: card === undefined ? undefined : catalogSourceId }
  }
  const catalogCard = fromCatalog()
  if (catalogCard !== undefined) return { card: catalogCard, sourceId: catalogSourceId }
  const card = fromRegistry()
  return { card, sourceId: card === undefined ? undefined : registrySourceId }
}

/**
 * Build the price snapshot for one registry generation.
 * @param config - the deployment configuration (the card's validity window).
 * @param generation - the registry generation that owns these rates.
 * @param models - the registry descriptors.
 * @returns the authority map and the registry card.
 */
export function buildPriceSnapshot(
  config: CliConfig,
  generation: string,
  models: readonly ModelDescriptor[],
): PriceSnapshot {
  const authorities = new Map<string, PriceAuthority>()
  for (const model of models) {
    const authority = priceAuthorityOf(model)
    for (const target of model.targets) {
      authorities.set(skuId({ provider: target.provider, model: target.model ?? model.id }), authority)
    }
  }
  return { authorities, registryCard: rateCardOf(config, generation, models) }
}

/** One cached snapshot and the facts that identify it. */
interface Cached {
  readonly generation: string
  readonly catalog: unknown
  readonly value: PriceSnapshot
}

/**
 * The price snapshot, rebuilt only when its inputs change.
 *
 * The registry's generation id strings change on every committed swap and a
 * catalog refresh replaces the object, so the pair is the snapshot identity: no
 * invalidation hook, no timer, and no chance of pricing from a generation the
 * registry no longer serves.
 */
export class PriceSnapshotCache {
  private readonly build: (config: CliConfig, generation: string, models: readonly ModelDescriptor[]) => PriceSnapshot
  private cached: Cached | undefined

  /**
   * @param build - the builder; defaults to {@link buildPriceSnapshot}. A test
   *   passes a counting wrapper to prove the build-once property, which is the
   *   gate for this finding. Declared as a field rather than a parameter
   *   property, because the CLI runs these sources under Node's type stripping.
   */
  constructor(
    build: (config: CliConfig, generation: string, models: readonly ModelDescriptor[]) => PriceSnapshot = buildPriceSnapshot,
  ) {
    this.build = build
  }

  /**
   * The snapshot for a generation, building it once per pair.
   * @param generation - the registry's committed generation id.
   * @param catalog - the active catalog object, or `undefined`.
   * @param config - the deployment configuration (read only when building).
   * @param models - the registry's descriptors (read only when building).
   * @returns the snapshot.
   */
  for(
    generation: string,
    catalog: unknown,
    config: CliConfig,
    models: readonly ModelDescriptor[],
  ): PriceSnapshot {
    const cached = this.cached
    if (cached !== undefined && cached.generation === generation && cached.catalog === catalog) {
      return cached.value
    }
    const value = this.build(config, generation, models)
    this.cached = { generation, catalog, value }
    return value
  }
}
