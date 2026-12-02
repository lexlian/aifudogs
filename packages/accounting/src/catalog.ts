// SPDX-License-Identifier: Apache-2.0
/**
 * The price catalog ingested from `@pydantic/genai-prices`.
 *
 * The npm package is the ingestion **source**, not the pricing engine: the
 * gateway keeps its own `RateCard`/`SkuRate` shape so a historical statement
 * re-derives under a version it can name. This module is the only place that
 * knows the upstream schema.
 *
 * Three properties matter more than the mapping itself:
 *
 * 1. **No network.** The package bundles its data in `dist/index.js`; the only
 *    remote path is the opt-in `updatePrices()` the gateway never calls.
 *    `waitForUpdate()` therefore resolves the packaged array.
 * 2. **The data is untrusted input.** Every field this module reads is
 *    validated before it becomes money. A price that is not a finite
 *    non-negative number (a tier object, a string, a negative) excludes the
 *    model — it is never coerced and never silently defaulted to zero.
 * 3. **An unknown SKU is refused.** `cardAt()` throws instead of returning an
 *    empty card, because billing nothing is the one failure a reconciliation
 *    target cannot tolerate.
 *
 * Units. The upstream rates are USD per million tokens, which is exactly
 * micro-dollars per token, so a mapped `SkuRate` is consumed by
 * `priceClasses()` without a floating-point conversion. Units that are not
 * per-token (web searches, audio seconds, storage, image and video tokens) are
 * outside `SkuRate`'s vocabulary and are not represented here; billing them
 * needs a rate shape the cost engine does not have yet (D33 records them as
 * out of scope for v1).
 *
 * Tiers. Upstream expresses a long-context tier per unit as
 * `{ base, tiers: [{ start, price }] }`. The gateway maps that onto one
 * `SkuRate.tiers` array, because every tiered model in the pinned data uses
 * the same boundaries for every unit. A model whose units disagree is refused
 * rather than guessed.
 *
 * Effective dating. A `start_date` constraint becomes a card boundary: the
 * card in force starts there and the previous card's `validTo` is that
 * instant. An unconstrained price is in force from the epoch, which is how the
 * upstream library treats it (it back-fills the earliest entry to dates before
 * its first constraint).
 */

import { waitForUpdate } from '@pydantic/genai-prices'
import type { GatewayCurrency } from './money.ts'
import { selectRateCard, skuId } from './rate-card.ts'
import type { RateCard, SkuRate, SkuTier } from './rate-card.ts'

/** The ingestion source. The version is part of every card version. */
export const PRICE_CATALOG_SOURCE = '@pydantic/genai-prices@0.2.5'

/** The instant an unconstrained price is treated as having applied since. */
const EPOCH = '1970-01-01T00:00:00.000Z'

/** The upstream date form; anything else is not effective-dated. */
const START_DATE = /^\d{4}-\d{2}-\d{2}$/

/** The upstream unit keys this module maps onto `SkuRate`. */
const UNITS = {
  input: 'input_mtok',
  output: 'output_mtok',
  cacheRead: 'cache_read_mtok',
  cacheWrite: 'cache_write_mtok',
  cacheWrite5m: 'cache_write_5m_mtok',
  cacheWrite1h: 'cache_write_1h_mtok',
  reasoning: 'output_reasoning_mtok',
} as const

/** One catalogued model and its effective-dated cards. */
export interface CatalogModel {
  /** The SKU the cards price (see `skuId()`). */
  readonly sku: string
  /** The upstream provider id. */
  readonly providerId: string
  /** The upstream model id. */
  readonly modelId: string
  /** The cards, oldest first; the windows are contiguous and non-overlapping. */
  readonly cards: readonly RateCard[]
}

/** A model the catalog could not price, and why. */
export interface CatalogSkip {
  /** The SKU that was refused. */
  readonly sku: string
  /** The reason, quoted from the validation failure. */
  readonly reason: string
}

/** The per-1M rate fields an authored list can carry. */
export type PriceRateField =
  | 'input'
  | 'output'
  | 'cacheRead'
  | 'cacheWrite'
  | 'cacheWrite5m'
  | 'cacheWrite1h'
  | 'reasoning'

/** The rates of one list, per one million tokens, with four decimals. */
export type PriceRates = Partial<Record<PriceRateField, number>>

/**
 * One `(SKU, currency)` authored or calculated price list.
 *
 * A list names its author, so there is never an item-level authority that can
 * disagree with it. A `calculated` list freezes the rate and date it used; a
 * later exchange-rate change must not rewrite it.
 */
export interface PriceList {
  /** The currency the numbers are denominated in. */
  readonly currency: GatewayCurrency
  /** Per-1M rates, rounded half-up at the fourth decimal. */
  readonly rates: PriceRates
  /** Who authored the numbers. */
  readonly origin: 'website' | 'file' | 'registry' | 'manual' | 'calculated'
  /** `upstream`, `contract-2026`, `registry`, `console:<actor>`, `seed` or `<id>@<quote>`. */
  readonly sourceId: string
  /** The document version or registry generation the numbers came from. */
  readonly version?: string
  /** The digested bytes the numbers came from. */
  readonly digest?: string
  /** When the source document was fetched. */
  readonly fetchedAt?: string
  /** Present exactly when `origin === 'calculated'`. */
  readonly calculatedFrom?: {
    readonly sourceId: string
    readonly currency: GatewayCurrency
    /** Quote units per one unit of `baseCurrency`, e.g. 1 USD = 6.7 CNY. */
    readonly rate: number
    /** ISO date of the rate. */
    readonly asOf: string
    readonly digest?: string
  }
  /** A manual or pulled list is a pin; a safe sync skips it. */
  readonly pinned?: boolean
  /** The operator or job that authored the list. */
  readonly actor?: string
  /** The operator's reason, required for a manual edit. */
  readonly reason?: string
  /** What the source or operator actually stated, before normalization. */
  readonly authored?: {
    readonly unit: 'per1k' | 'per1m'
    readonly currency: GatewayCurrency
    readonly input?: number
    readonly output?: number
    readonly cacheRead?: number
    readonly cacheWrite?: number
  }
}

/** One registry-scoped catalog item: a set of lists and one billing pointer. */
export interface PriceCatalogItem {
  /** The join key to the registry model. */
  readonly sku: string
  /** The console's model name. */
  readonly modelId: string
  /** At most one list per configured currency. */
  readonly lists: Partial<Record<GatewayCurrency, PriceList>>
  /** The only currency that bills; a missing list for it means `unpriced`. */
  readonly billingCurrency: GatewayCurrency
}

/** Options accepted by {@link loadPriceCatalog} and {@link loadRegistryPriceCatalog}. */
export interface LoadPriceCatalogOptions {
  /** The currency to stamp on every row that does not state one. Defaults to USD. */
  readonly defaultCurrency?: GatewayCurrency
  /**
   * The unprefixed version stamped on registry cards (`registry@<version>`).
   * Defaults to `unknown`; `loadPriceCatalog()` ignores it.
   */
  readonly version?: string
  /**
   * The instant a registry card applies from. Defaults to the epoch;
   * `loadPriceCatalog()` ignores it.
   */
  readonly validFrom?: string
}

/** The validated currency codes (the type in {@link money.ts} is a union; this is the runtime check). */
const GATEWAY_CURRENCIES: readonly GatewayCurrency[] = ['USD', 'CNY']

/**
 * Whether an untrusted string names a gateway currency.
 * @param value - the candidate.
 * @returns the narrowed code, or `undefined`.
 */
export function asGatewayCurrency(value: unknown): GatewayCurrency | undefined {
  return typeof value === 'string' && GATEWAY_CURRENCIES.includes(value as GatewayCurrency)
    ? value as GatewayCurrency
    : undefined
}

/**
 * Round a per-1M rate half-up at the fourth decimal.
 * This is the only precision a stored *list* rate has; cost arithmetic stays
 * in integer micros elsewhere.
 * @param value - the rate to round.
 * @param decimals - the number of decimals; defaults to four.
 * @returns the rounded rate.
 * @throws {Error} when the value is not finite and non-negative.
 */
export function roundRate(value: number, decimals = 4): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`a rate must be a finite non-negative number, got ${value}`)
  }
  const factor = 10 ** decimals
  return Math.floor(value * factor + 0.5) / factor
}

/**
 * Convert one list's rates into another currency and freeze the rate it used.
 * The source list is never mutated and the result is a *new* `calculated`
 * list: a later rate change cannot rewrite it.
 * @param list - the authored list to convert.
 * @param to - the target currency.
 * @param options - the quote, its date, and the author to stamp.
 * @returns the calculated list.
 */
export function calculatedList(
  list: PriceList,
  to: GatewayCurrency,
  options: { readonly rate: number; readonly asOf: string; readonly sourceId?: string; readonly digest?: string },
): PriceList {
  if (!Number.isFinite(options.rate) || options.rate <= 0) {
    throw new Error(`a calculated list needs a positive rate, got ${options.rate}`)
  }
  if (list.currency === to) return list
  const rates: PriceRates = {}
  for (const field of Object.keys(list.rates) as PriceRateField[]) {
    const value = list.rates[field]
    if (value !== undefined) rates[field] = roundRate(value * options.rate)
  }
  return {
    currency: to,
    rates,
    origin: 'calculated',
    // The suffix names the currency of the source list this was derived from
    // (`genai-prices@USD`), not the resulting currency or the moving quote.
    // The quote stays in `calculatedFrom`.
    sourceId: `${options.sourceId ?? list.sourceId}@${list.currency}`,
    ...(list.version === undefined ? {} : { version: list.version }),
    ...(options.digest === undefined ? {} : { digest: options.digest }),
    calculatedFrom: {
      sourceId: list.sourceId,
      currency: list.currency,
      rate: options.rate,
      asOf: options.asOf,
      ...(list.digest === undefined ? {} : { digest: list.digest }),
    },
    ...(list.authored === undefined
      ? {}
      : { authored: { ...list.authored, currency: list.currency } }),
  }
}

/** The catalog: SKU → effective-dated cards. */
export interface PriceCatalog {
  /** The pinned ingestion source, including its version. */
  readonly source: string
  /** Every catalogued model, ordered by SKU. */
  readonly models: readonly CatalogModel[]
  /** Every priced SKU, ordered. */
  readonly skus: readonly string[]
  /** The models that were refused, with the reason each was refused. */
  readonly skipped: readonly CatalogSkip[]
  /**
   * Look a model up by SKU.
   * @param sku - the SKU id.
   * @returns the model, or `undefined` when the catalog does not price it.
   */
  find(sku: string): CatalogModel | undefined
  /**
   * Select the card in force for a SKU at an instant.
   * @param sku - the SKU id.
   * @param at - the instant.
   * @returns the card in force.
   * @throws {Error} when the SKU is unknown, the instant is invalid, or no card covers it.
   */
  cardAt(sku: string, at: Date): RateCard
}

/** One price entry, normalised: an optional effective instant and the prices. */
interface Entry {
  /** The first instant the entry applies, or `undefined` when unconstrained. */
  readonly start: string | undefined
  /** The raw price record. */
  readonly prices: Readonly<Record<string, unknown>>
}

/** One card's worth of prices. */
interface Segment {
  /** The first instant the segment applies. */
  readonly from: string
  /** The instant it stops applying, exclusive. */
  readonly to: string | undefined
  /** The raw price record. */
  readonly prices: Readonly<Record<string, unknown>>
}

/** Whether a value is a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is an array. */
function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

/** Render a value for an error message. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return String(value)
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

/** Render an error for the skip list. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read a required string field. */
function requiredString(record: Readonly<Record<string, unknown>>, field: string, where: string): string {
  const value = record[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${where}: "${field}" must be a non-empty string, got ${describe(value)}`)
  }
  return value
}

/** One unit's base rate and optional tiers. */
interface UnitRates {
  readonly base: number
  readonly tiers?: readonly { readonly start: number; readonly price: number }[]
}

/** Read a non-negative rate, if the unit is present at all. */
function readRate(value: unknown, unit: string, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${where}: "${unit}" must be a finite non-negative number, got ${describe(value)}`)
  }
  return value
}

/**
 * Read one unit, which upstream may express as a number or as
 * `{ base, tiers }`.
 */
function readUnit(
  prices: Readonly<Record<string, unknown>>,
  unit: string,
  where: string,
): UnitRates | undefined {
  const value = prices[unit]
  if (value === undefined) return undefined
  if (typeof value === 'number') return { base: readRate(value, unit, where) }
  if (!isRecord(value)) {
    throw new Error(`${where}: "${unit}" must be a number or a tiered rate, got ${describe(value)}`)
  }
  const base = readRate(value['base'], unit, where)
  const rawTiers = value['tiers']
  if (rawTiers === undefined) return { base }
  if (!isArray(rawTiers) || rawTiers.length === 0) {
    throw new Error(`${where}: "${unit}.tiers" must be a non-empty array, got ${describe(rawTiers)}`)
  }
  const tiers = rawTiers.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`${where}: "${unit}.tiers[${index}]" must be an object, got ${describe(entry)}`)
    }
    const start = entry['start']
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start <= 0) {
      throw new Error(`${where}: "${unit}.tiers[${index}].start" must be a positive integer, got ${describe(start)}`)
    }
    const price = readRate(entry['price'], `${unit}.tiers[${index}].price`, where)
    return { start, price }
  }).sort((left, right) => left.start - right.start)
  for (let index = 1; index < tiers.length; index++) {
    if (tiers[index]!.start === tiers[index - 1]!.start) {
      throw new Error(`${where}: "${unit}" has two tiers starting at ${tiers[index]!.start}`)
    }
  }
  return { base, tiers: Object.freeze(tiers) }
}

/**
 * The rate one unit charges at a tier boundary.
 *
 * A unit without tiers charges its base rate at every boundary; a tiered unit
 * charges the last tier at or below the boundary.
 */
function rateAt(unit: UnitRates, start: number): number {
  if (unit.tiers === undefined) return unit.base
  let rate = unit.base
  for (const tier of unit.tiers) {
    if (tier.start <= start) rate = tier.price
    else break
  }
  return rate
}

/**
 * Map one upstream price record onto a `SkuRate`.
 *
 * The input and output rates are required; the cached and reasoning rates are
 * optional and fall back the way `priceClasses()` expects (cache to input,
 * reasoning to output).
 * @param prices - the raw price record.
 * @param where - the diagnostic prefix.
 * @param currency - the currency to stamp on the rate, when one was declared.
 * @returns the SKU rate, per million tokens in `currency` (USD when absent).
 * @throws {Error} when a required rate is absent or any rate is malformed.
 */
function skuRate(prices: Readonly<Record<string, unknown>>, where: string, currency?: GatewayCurrency): SkuRate {
  const input = readUnit(prices, UNITS.input, where)
  const output = readUnit(prices, UNITS.output, where)
  if (input === undefined || output === undefined) {
    throw new Error(`${where}: an "${UNITS.input}" and an "${UNITS.output}" rate are required`)
  }
  const cacheRead = readUnit(prices, UNITS.cacheRead, where)
  const cacheWrite = readUnit(prices, UNITS.cacheWrite, where)
  const cacheWrite5m = readUnit(prices, UNITS.cacheWrite5m, where)
  const cacheWrite1h = readUnit(prices, UNITS.cacheWrite1h, where)
  const reasoning = readUnit(prices, UNITS.reasoning, where)

  // Every tiered unit must publish the same boundaries. The pinned data does;
  // a model that does not is refused rather than flattened onto one unit's
  // boundaries.
  const units = [input, output, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h, reasoning]
  const boundaries = new Set<number>()
  for (const unit of units) {
    if (unit?.tiers === undefined) continue
    for (const tier of unit.tiers) boundaries.add(tier.start)
  }
  const starts = [...boundaries].sort((left, right) => left - right)
  const tiers: SkuTier[] = []
  if (starts.length > 0) {
    const tieredUnits = units.filter((unit): unit is UnitRates => unit?.tiers !== undefined)
    for (const unit of tieredUnits) {
      const startsOfUnit = unit.tiers!.map(tier => tier.start)
      if (startsOfUnit.length !== starts.length || startsOfUnit.some((start, index) => start !== starts[index])) {
        throw new Error(`${where}: tier boundaries differ across units and cannot be represented faithfully`)
      }
    }
    for (const start of starts) {
      tiers.push({
        fromInputTokens: start,
        inputPer1M: rateAt(input, start),
        outputPer1M: rateAt(output, start),
        ...(cacheRead === undefined ? {} : { cacheReadPer1M: rateAt(cacheRead, start) }),
        ...(cacheWrite === undefined ? {} : { cacheWritePer1M: rateAt(cacheWrite, start) }),
        ...(cacheWrite5m === undefined ? {} : { cacheWrite5mPer1M: rateAt(cacheWrite5m, start) }),
        ...(cacheWrite1h === undefined ? {} : { cacheWrite1hPer1M: rateAt(cacheWrite1h, start) }),
        ...(reasoning === undefined ? {} : { reasoningPer1M: rateAt(reasoning, start) }),
      })
    }
  }

  return {
    ...(currency === undefined ? {} : { currency }),
    inputPer1M: input.base,
    outputPer1M: output.base,
    ...(cacheRead === undefined ? {} : { cacheReadPer1M: cacheRead.base }),
    ...(cacheWrite === undefined ? {} : { cacheWritePer1M: cacheWrite.base }),
    ...(cacheWrite5m === undefined ? {} : { cacheWrite5mPer1M: cacheWrite5m.base }),
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1hPer1M: cacheWrite1h.base }),
    ...(reasoning === undefined ? {} : { reasoningPer1M: reasoning.base }),
    ...(tiers.length > 0 ? { tiers } : {}),
  }
}

/**
 * Validate one price entry.
 * @param value - the untrusted entry.
 * @param where - the diagnostic prefix.
 * @returns the entry, with a normalised effective instant.
 * @throws {Error} when the entry is malformed or not effective-dated.
 */
function entryOf(value: unknown, where: string): Entry {
  if (!isRecord(value)) throw new Error(`${where}: a price entry must be an object, got ${describe(value)}`)
  const prices = value['prices']
  if (!isRecord(prices)) throw new Error(`${where}: a price entry must carry a "prices" object`)
  const constraint = value['constraint']
  if (constraint === undefined) return { start: undefined, prices }
  if (!isRecord(constraint)) throw new Error(`${where}: a price constraint must be an object`)
  const type = constraint['type'] ?? 'start_date'
  if (type !== 'start_date') {
    throw new Error(`${where}: the constraint "${describe(type)}" is not effective-dated and cannot be a rate card`)
  }
  const startDate = constraint['start_date']
  if (typeof startDate !== 'string' || !START_DATE.test(startDate)) {
    throw new Error(`${where}: "start_date" must be a YYYY-MM-DD string, got ${describe(startDate)}`)
  }
  const instant = new Date(`${startDate}T00:00:00.000Z`)
  if (Number.isNaN(instant.getTime())) throw new Error(`${where}: "${startDate}" is not a calendar date`)
  if (instant.toISOString() < EPOCH) throw new Error(`${where}: "${startDate}" predates the epoch`)
  return { start: instant.toISOString(), prices }
}

/**
 * Normalise a model's `prices` field into entries.
 * @param prices - the untrusted `prices` value.
 * @param where - the diagnostic prefix.
 * @returns the entries, in source order.
 * @throws {Error} when the value is neither an object nor a non-empty array.
 */
function entriesOf(prices: unknown, where: string): Entry[] {
  if (isRecord(prices)) return [{ start: undefined, prices }]
  if (!isArray(prices)) throw new Error(`${where}: "prices" must be an object or an array, got ${describe(prices)}`)
  if (prices.length === 0) throw new Error(`${where}: the model has no price entries`)
  return prices.map((value, index) => entryOf(value, `${where} price ${index}`))
}

/**
 * Group the entries into contiguous segments.
 *
 * An unconstrained entry covers the epoch; each `start_date` entry opens a
 * window that the next one closes. Two entries on the same date are ambiguous
 * and refused.
 * @param entries - the validated entries.
 * @param where - the diagnostic prefix.
 * @returns the segments, oldest first.
 * @throws {Error} when the entries are ambiguous.
 */
function segmentsOf(entries: readonly Entry[], where: string): Segment[] {
  const base = entries.filter(entry => entry.start === undefined)
  const dated = entries
    .filter((entry): entry is Entry & { start: string } => entry.start !== undefined)
    .sort((left, right) => (left.start < right.start ? -1 : left.start > right.start ? 1 : 0))
  if (base.length > 1) throw new Error(`${where}: ${base.length} unconstrained price entries are ambiguous`)
  const baseline = base[0]
  if (baseline === undefined && dated.length === 0) throw new Error(`${where}: the model has no prices`)
  for (let index = 1; index < dated.length; index++) {
    if (dated[index]!.start === dated[index - 1]!.start) {
      throw new Error(`${where}: two price entries start on ${dated[index]!.start}`)
    }
  }
  const first = baseline?.prices ?? dated[0]!.prices
  // Without a baseline nothing prices the epoch, so the earliest
  // dated card is back-filled over it — it governs from the epoch until the
  // *next* card's start, not only until its own start. Using its own start as
  // the opening `to` would leave `dated[0].start .. dated[1].start` unpriced.
  const openingTo = baseline === undefined ? dated[1]?.start : dated[0]?.start
  const segments: Segment[] = [{ from: EPOCH, to: openingTo, prices: first }]
  const rest = baseline === undefined ? dated.slice(1) : dated
  rest.forEach((entry, index) => {
    segments.push({ from: entry.start, to: rest[index + 1]?.start, prices: entry.prices })
  })
  return segments
}

/**
 * Build a model's cards from its price entries.
 * @param sku - the SKU the cards price.
 * @param providerId - the upstream provider id.
 * @param modelId - the upstream model id.
 * @param prices - the untrusted `prices` value.
 * @param currency - the currency to stamp on the rate, when one was declared.
 * @returns the cards, oldest first.
 * @throws {Error} when the model cannot be priced faithfully.
 */
function cardsOf(sku: string, providerId: string, modelId: string, prices: unknown, currency?: GatewayCurrency): RateCard[] {
  const where = `${providerId}/${modelId}`
  return segmentsOf(entriesOf(prices, where), where).map((segment) => {
    const rate = skuRate(segment.prices, where, currency)
    const version = `${PRICE_CATALOG_SOURCE}/${providerId}/${modelId}@${segment.from.slice(0, 10)}`
    return segment.to === undefined
      ? { version, validFrom: segment.from, skus: { [sku]: rate } }
      : { version, validFrom: segment.from, validTo: segment.to, skus: { [sku]: rate } }
  })
}

/**
 * Read the data the package bundles.
 *
 * `waitForUpdate()` resolves the active provider array, which is the bundled
 * one unless a caller wired a remote source through `updatePrices()`. The
 * gateway never does, so this is a packaged read with no request.
 * @returns the untrusted provider array.
 * @throws {Error} when the package reports no data.
 */
async function packagedData(): Promise<unknown> {
  const data: unknown = await waitForUpdate()
  if (data === null) throw new Error(`${PRICE_CATALOG_SOURCE}: the package reports no price data`)
  return data
}

/**
 * Build a catalog from the package's data, or from supplied data.
 * @param data - the untrusted data; omit to read the packaged copy.
 * @param options - the default currency to stamp on each row; a model row may
 *   override it with its own `currency` field (the seam exists; the bundled
 *   genai-prices document states none today).
 * @returns the catalog, with the refused models recorded in `skipped`.
 * @throws {Error} when the data is not the expected provider array.
 */
export async function loadPriceCatalog(data?: unknown, options?: LoadPriceCatalogOptions): Promise<PriceCatalog> {
  const input: unknown = data === undefined ? await packagedData() : data
  if (!isArray(input)) throw new Error(`${PRICE_CATALOG_SOURCE}: the price data must be an array of providers`)

  const found: CatalogModel[] = []
  const skipped: CatalogSkip[] = []
  const seen = new Set<string>()

  for (const provider of input) {
    if (!isRecord(provider)) throw new Error(`${PRICE_CATALOG_SOURCE}: a provider must be an object, got ${describe(provider)}`)
    const providerId = requiredString(provider, 'id', 'a provider')
    const models = provider['models']
    if (!isArray(models)) throw new Error(`the provider "${providerId}" has no "models" array`)
    for (const model of models) {
      if (!isRecord(model)) throw new Error(`the provider "${providerId}" has a model that is not an object`)
      const modelId = requiredString(model, 'id', `a model of "${providerId}"`)
      const sku = skuId({ provider: providerId, model: modelId })
      if (seen.has(sku)) {
        skipped.push({ sku, reason: 'a duplicate SKU: the data lists the model twice' })
        continue
      }
      seen.add(sku)
      try {
        // A per-model `currency` overrides the source default. An unrecognised
        // value is a config error, not a silent USD fall-back.
        const declared = asGatewayCurrency(model['currency'])
        if (declared === undefined && model['currency'] !== undefined) {
          throw new Error(`"currency" must be one of ${GATEWAY_CURRENCIES.join(', ')}, got ${describe(model['currency'])}`)
        }
        const currency = declared ?? options?.defaultCurrency
        found.push({ sku, providerId, modelId, cards: cardsOf(sku, providerId, modelId, model['prices'], currency) })
      } catch (error) {
        seen.delete(sku)
        skipped.push({ sku, reason: reasonOf(error) })
      }
    }
  }

  found.sort((left, right) => (left.sku < right.sku ? -1 : left.sku > right.sku ? 1 : 0))
  skipped.sort((left, right) => (left.sku < right.sku ? -1 : left.sku > right.sku ? 1 : 0))
  const bySku = new Map(found.map(model => [model.sku, model]))

  return Object.freeze({
    source: PRICE_CATALOG_SOURCE,
    models: Object.freeze(found),
    skus: Object.freeze([...bySku.keys()]),
    skipped: Object.freeze(skipped),
    find(sku: string): CatalogModel | undefined {
      return bySku.get(sku)
    },
    cardAt(sku: string, at: Date): RateCard {
      const model = bySku.get(sku)
      if (model === undefined) throw new Error(`the price catalog does not price SKU "${sku}"`)
      if (Number.isNaN(at.getTime())) throw new Error('the rate card cannot be selected for an invalid instant')
      return selectRateCard(model.cards, at)
    },
  })
}

// ---------------------------------------------------------------------------
// The registry document: the pricing that ships with the
// model registry, authored per 1K tokens. It is untrusted input just like the
// upstream array, so it is validated here and mapped onto the very same
// `PriceCatalog`. The two differences are the unit (per 1K, multiplied by
// 1,000) and effective dating: a registry row has at most one card, stamped
// with the document version and the instant the document was read.
// ---------------------------------------------------------------------------

/** The source name stamped into every registry card version. */
const REGISTRY_SOURCE = 'registry'

/** The provider a registry row owns when it does not declare one. */
const DEFAULT_REGISTRY_PROVIDER = 'local'

/** The registry authors rates per 1K tokens; the catalog carries them per 1M. */
const PER_1K_TO_PER_1M = 1_000

/** A registry per-1K field and the per-1M field it becomes. */
const REGISTRY_RATES = {
  inputPer1k: 'inputPer1M',
  outputPer1k: 'outputPer1M',
  cacheReadPer1k: 'cacheReadPer1M',
  cacheWritePer1k: 'cacheWritePer1M',
  cacheWrite5mPer1k: 'cacheWrite5mPer1M',
  cacheWrite30mPer1k: 'cacheWrite30mPer1M',
  cacheWrite1hPer1k: 'cacheWrite1hPer1M',
  cacheWrite12hPer1k: 'cacheWrite12hPer1M',
  reasoningPer1k: 'reasoningPer1M',
} as const

/**
 * Normalise an ISO instant used as a card boundary.
 * @param value - the candidate instant.
 * @param where - the diagnostic prefix.
 * @returns the instant in ISO form.
 * @throws {Error} when the instant is not a date.
 */
function registryInstant(value: string, where: string): string {
  const instant = new Date(value)
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`${where}: "validFrom" must be an ISO 8601 instant, got ${describe(value)}`)
  }
  return instant.toISOString()
}

/**
 * Validate a declared currency. An unrecognised code is a config error, not a
 * silent USD fall-back; the caller turns it into a skipped row.
 * @param value - the untrusted field value.
 * @param field - the field name for diagnostics.
 * @param where - the diagnostic prefix.
 * @returns the narrowed currency, or `undefined` when the field is absent.
 * @throws {Error} when the field is present but not a gateway currency.
 */
function declaredCurrency(value: unknown, field: string, where: string): GatewayCurrency | undefined {
  if (value === undefined) return undefined
  const currency = asGatewayCurrency(value)
  if (currency === undefined) {
    throw new Error(`${where}: "${field}" must be one of ${GATEWAY_CURRENCIES.join(', ')}, got ${describe(value)}`)
  }
  return currency
}

/**
 * Read and convert every per-1K rate a registry object declares.
 * @param source - the pricing object or one tier row.
 * @param where - the diagnostic prefix.
 * @param prefix - the tier path, when reading a tier.
 * @returns the declared rates, per million tokens.
 * @throws {Error} when a declared rate is not finite and non-negative.
 */
function registryRates(
  source: Readonly<Record<string, unknown>>,
  where: string,
  prefix = '',
): Record<string, number> {
  const rates: Record<string, number> = {}
  for (const [field, target] of Object.entries(REGISTRY_RATES)) {
    const value = source[field]
    if (value === undefined) continue
    const label = prefix === '' ? field : `${prefix}.${field}`
    rates[target] = readRate(value, label, where) * PER_1K_TO_PER_1M
  }
  return rates
}

/**
 * Map one registry `pricing` block onto a `SkuRate`.
 * @param pricing - the untrusted pricing block.
 * @param where - the diagnostic prefix.
 * @param currency - the currency to stamp, when one was declared or defaulted.
 * @returns the SKU rate, per million tokens.
 * @throws {Error} when there are no rates, a rate is malformed, or a tier is ambiguous.
 */
function registrySkuRate(
  pricing: Readonly<Record<string, unknown>>,
  where: string,
  currency?: GatewayCurrency,
): SkuRate {
  const rates = registryRates(pricing, where)
  if (Object.keys(rates).length === 0) {
    throw new Error(`${where}: no pricing rates: a model with no rates is unpriced, not free`)
  }
  if (rates['inputPer1M'] === undefined || rates['outputPer1M'] === undefined) {
    throw new Error(`${where}: an "inputPer1k" and an "outputPer1k" rate are required`)
  }
  const rawTiers = pricing['tiers']
  let tiers: readonly SkuTier[] | undefined
  if (rawTiers !== undefined) {
    if (!isArray(rawTiers) || rawTiers.length === 0) {
      throw new Error(`${where}: "tiers" must be a non-empty array, got ${describe(rawTiers)}`)
    }
    const built = rawTiers.map((value, index) => {
      const at = `tiers[${index}]`
      if (!isRecord(value)) {
        throw new Error(`${where}: "${at}" must be an object, got ${describe(value)}`)
      }
      const from = value['fromInputTokens']
      if (typeof from !== 'number' || !Number.isSafeInteger(from) || from <= 0) {
        throw new Error(`${where}: "${at}.fromInputTokens" must be a positive integer, got ${describe(from)}`)
      }
      const tierRates = registryRates(value, where, at)
      if (Object.keys(tierRates).length === 0) {
        throw new Error(`${where}: "${at}" declares no rates`)
      }
      return { fromInputTokens: from, ...tierRates } as SkuTier
    }).sort((left, right) => left.fromInputTokens - right.fromInputTokens)
    for (let index = 1; index < built.length; index++) {
      if (built[index]!.fromInputTokens === built[index - 1]!.fromInputTokens) {
        throw new Error(`${where}: two tiers start at ${built[index]!.fromInputTokens}`)
      }
    }
    tiers = Object.freeze(built)
  }
  return {
    ...(currency === undefined ? {} : { currency }),
    ...rates,
    ...(tiers === undefined ? {} : { tiers }),
  } as SkuRate
}

/**
 * Build a catalog from a registry-shaped document: either a bare array of
 * model rows or `{ models: [...] }`. Every row is validated the same way as an
 * upstream model; a refusal becomes a `skipped` entry, never a zero price.
 *
 * A row's `provider` (default `local`) and `model` (default `id`) name its SKU.
 * All per-1K rates, including tier rates, are multiplied by 1,000. One
 * effective-dated card is produced per row, named `registry@<version>` and
 * starting at `validFrom` (the epoch by default).
 * @param data - the untrusted registry document.
 * @param options - the default currency, the document version and its date.
 * @returns the frozen catalog, with refused rows recorded in `skipped`.
 * @throws {Error} when the top-level shape is not an array or `{ models: [...] }`.
 */
export async function loadRegistryPriceCatalog(
  data: unknown,
  options?: LoadPriceCatalogOptions,
): Promise<PriceCatalog> {
  const rows: unknown = isArray(data) ? data : isRecord(data) ? data['models'] : undefined
  if (!isArray(rows)) {
    throw new Error(`${REGISTRY_SOURCE}: price data must be an array of models or a { models: [...] } document`)
  }
  const version = typeof options?.version === 'string' && options.version.length > 0 ? options.version : 'unknown'
  const source = `${REGISTRY_SOURCE}@${version}`
  const validFrom = registryInstant(options?.validFrom ?? EPOCH, source)
  const found: CatalogModel[] = []
  const skipped: CatalogSkip[] = []
  const seen = new Set<string>()

  for (const [index, row] of rows.entries()) {
    let sku = skuId({ provider: DEFAULT_REGISTRY_PROVIDER, model: `row-${index}` })
    try {
      if (!isRecord(row)) {
        throw new Error(`a registry model at index ${index} must be an object, got ${describe(row)}`)
      }
      const where = `the registry model "${typeof row['id'] === 'string' ? row['id'] : `at index ${index}`}"`
      const provider = row['provider'] === undefined ? DEFAULT_REGISTRY_PROVIDER : requiredString(row, 'provider', where)
      const modelId = row['model'] === undefined ? requiredString(row, 'id', where) : requiredString(row, 'model', where)
      sku = skuId({ provider, model: modelId })
      if (seen.has(sku)) {
        skipped.push({ sku, reason: 'a duplicate SKU: the data lists the model twice' })
        continue
      }
      seen.add(sku)
      const pricing = row['pricing']
      if (pricing === undefined) {
        throw new Error(`${where}: no pricing block: the model must not be priced as zero`)
      }
      if (!isRecord(pricing)) {
        throw new Error(`${where}: "pricing" must be an object, got ${describe(pricing)}`)
      }
      const currency = declaredCurrency(row['currency'], 'currency', where)
        ?? declaredCurrency(pricing['currency'], 'pricing.currency', where)
        ?? declaredCurrency(pricing['billingCurrency'], 'pricing.billingCurrency', where)
        ?? options?.defaultCurrency
      const rate = registrySkuRate(pricing, where, currency)
      found.push({ sku, providerId: provider, modelId, cards: [{ version: source, validFrom, skus: { [sku]: rate } }] })
    } catch (error) {
      seen.delete(sku)
      skipped.push({ sku, reason: reasonOf(error) })
    }
  }

  found.sort((left, right) => (left.sku < right.sku ? -1 : left.sku > right.sku ? 1 : 0))
  skipped.sort((left, right) => (left.sku < right.sku ? -1 : left.sku > right.sku ? 1 : 0))
  const bySku = new Map(found.map(model => [model.sku, model]))

  return Object.freeze({
    source,
    models: Object.freeze(found),
    skus: Object.freeze([...bySku.keys()]),
    skipped: Object.freeze(skipped),
    find(sku: string): CatalogModel | undefined {
      return bySku.get(sku)
    },
    cardAt(sku: string, at: Date): RateCard {
      const model = bySku.get(sku)
      if (model === undefined) throw new Error(`the price catalog does not price SKU "${sku}"`)
      if (Number.isNaN(at.getTime())) throw new Error('the rate card cannot be selected for an invalid instant')
      return selectRateCard(model.cards, at)
    },
  })
}
