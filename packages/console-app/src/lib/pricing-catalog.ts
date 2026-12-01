/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The authored price catalog's view model.
 *
 * This module is deliberately pure: no React, no fetch, no locale state. It is
 * the one home for the rules the Pricing screen needs to answer four questions
 * — how much of the inventory is priced, where the numbers came from, what the
 * money is worth, and what exactly bills per model — so the screen renders them
 * and a test can prove each rule without mounting the whole console.
 */

import { money } from './format.ts'

/** The two currencies the gateway authors and reports. */
export type Currency = 'USD' | 'CNY'

/** The four editable per-1M rates. */
export type RateField = 'input' | 'output' | 'cacheRead' | 'cacheWrite'

/** What one row of the matrix shows. This changes the view, never the storage. */
export type CatalogMode = 'all' | 'billing' | 'reporting'

/** The five per-item states the design names. */
export type ItemState = 'draft' | 'pinned' | 'unpriced' | 'same' | 'stale-source'

/**
 * The signed bundle state of the model, distinct from the local draft state.
 *
 * `deleted` is console-derived, never reported: the catalog and the price
 * document can still name a model the effective draft no longer carries, and
 * that model stays visible (and billing) until the next registry publish.
 */
export type BundleState = 'active' | 'drafted' | 'deleted'

/** Where a stored list came from; a calculated list is a list, not a lens. */
export type ListOrigin = 'upstream' | 'contract' | 'registry' | 'manual' | 'calculated'

/** The five kinds the Source type bubble shows; `manual` is not a declared source. */
export type SourceKind = 'website' | 'file' | 'registry' | 'manual' | 'calculated'

/** Console-joined owner of the effective billed rate, not authored list provenance. */
export interface EffectivePriceSource {
  readonly id: string
  readonly type?: SourceKind
}

/** One `(SKU, currency)` price list. Rates are stored per 1M with four decimals. */
export interface PriceList {
  readonly currency: Currency
  readonly origin: ListOrigin
  /** The chip label: `upstream`, `contract-2026`, `registry (v42)`, `manual · lex`, `upstream@USD`. */
  readonly sourceId: string
  readonly rates: Readonly<Partial<Record<RateField, number>>>
  readonly author?: string
  readonly version?: string
  readonly digest?: string
  readonly pinned?: boolean
  /** Present only on a calculated list; changing the global rate never moves it. */
  readonly calculatedFrom?: {
    readonly from: Currency
    readonly rate: number
    readonly asOf: string
    readonly generation?: number
  }
}

/** One registry model's authored catalog item, joined with effective runtime provenance. */
export interface CatalogItem {
  readonly id: string
  readonly sku?: string
  readonly lists: Readonly<Partial<Record<Currency, PriceList>>>
  readonly billingCurrency: Currency
  readonly state: ItemState
  /** Console-only metadata; never written into the authored price document. */
  readonly effectiveSource?: EffectivePriceSource
  /** The model's state in the active bundle; drives the Bundle state chip. */
  readonly bundleState?: BundleState
}

/** The deployment's pricing settings, as the settings endpoint reports them. */
export interface PricingSettings {
  readonly currency: Currency
  readonly currencies: readonly Currency[]
  readonly baseCurrency: Currency
  readonly exchange?: number
  readonly source: string
  readonly asOf?: string
  readonly setBy?: string
}

/** One declared price source, as the sources endpoint reports it. */
export interface SourceRow {
  readonly id: string
  readonly kind: string
  readonly loader?: string
  readonly currency: Currency
  readonly state: 'active' | 'inactive'
  /** `live`, `stale` or `never` (`never acquired` when there is no document). */
  readonly health: 'live' | 'stale' | 'never'
  readonly selected: boolean
  /** `null` means no document was ever acquired; the table renders it as `0`. */
  readonly models: number | null
  readonly prices: number | null
  readonly lastUpdate?: string
  readonly comment?: string
}

/** The active catalog document the price-catalog endpoint reports. */
export interface CatalogDocument {
  readonly generation?: number
  readonly source?: string
  readonly author?: string
  readonly publishedAt?: string
  readonly digest?: string
  readonly items: readonly CatalogItem[]
  /** Number of configured models, for the registry-scoped overview. */
  readonly totalModels: number
}

/** A cell's rendered value plus the tooltip that explains it. */
export interface RateCell {
  /** `—` for an absent rate, three decimals otherwise, `≈` only when converted. */
  readonly text: string
  /** The stored fourth decimal, the rate and its date, or the unpriced reason. */
  readonly title: string
  readonly converted: boolean
}

/** The currency symbol; the code is never guessed from a locale when absent. */
export function symbolFor(currency: Currency): string {
  return currency === 'CNY' ? '¥' : '$'
}

/**
 * The effective rate between two currencies.
 *
 * `baseCurrency` is the quote side of `exchange`, so a stored `1 USD = 6.70 CNY`
 * converts USD to CNY by multiplication. A missing pair returns `undefined` —
 * the caller must say `no rate set`, never assume `1`.
 */
export function effectiveRate(settings: PricingSettings, from: Currency, to: Currency): number | undefined {
  if (from === to) return 1
  const rate = settings.exchange
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return undefined
  const base = settings.baseCurrency
  if (from === base && to !== base) return rate
  if (to === base && from !== base) return 1 / rate
  return undefined
}

/** Convert one rate. No conversion when the pair has no effective rate. */
export function convert(value: number, from: Currency, to: Currency, settings: PricingSettings): number | undefined {
  const rate = effectiveRate(settings, from, to)
  return rate === undefined ? undefined : value * rate
}

/**
 * The date a rate was set, shortened to `27 Nov` for a cell tooltip.
 *
 * The full ISO date is kept in the settings row; only the label is shortened.
 */
export function rateDate(asOf: string | undefined): string {
  if (asOf === undefined || asOf.length < 10) return asOf ?? '?'
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const month = Number(asOf.slice(5, 7)) - 1
  return `${Number(asOf.slice(8, 10))} ${months[month] ?? '?'}`
}

/** Format a stored rate at three decimals; the stored fourth lives in the title. */
export function formatRate(value: number | undefined, currency?: Currency): RateCell {
  if (value === undefined || !Number.isFinite(value)) {
    return { text: '—', title: 'not priced; requests are recorded unpriced, never at zero', converted: false }
  }
  const symbol = currency === undefined ? '' : symbolFor(currency)
  return {
    text: `${symbol}${value.toFixed(3)}`,
    title: `${value.toFixed(4)} per 1M stored`,
    converted: false,
  }
}

/**
 * One matrix cell in the requested mode.
 *
 * `billing` is exact; `reporting` converts the billing list and marks it `≈`;
 * `all` uses the list's own currency and never converts. The tooltip carries
 * the stored fourth decimal and, for a converted cell, the rate and its date.
 */
export function rateCell(item: CatalogItem, field: RateField, mode: CatalogMode, settings: PricingSettings): RateCell {
  const billing = item.lists[item.billingCurrency]
  if (mode === 'reporting') {
    if (billing === undefined) return formatRate(undefined)
    const value = billing.rates[field]
    if (value === undefined) return formatRate(undefined)
    const to = settings.currency
    if (to === item.billingCurrency) return { ...formatRate(value, to), title: `${value.toFixed(4)} per 1M stored · ${to} (exact)` }
    const converted = convert(value, item.billingCurrency, to, settings)
    if (converted === undefined) {
      return { text: '—', title: `no ${item.billingCurrency}/${to} rate set`, converted: false }
    }
    return {
      text: `≈${symbolFor(to)}${converted.toFixed(3)}`,
      title: `${symbolFor(item.billingCurrency)}${value.toFixed(4)} @ 1 ${settings.baseCurrency} = ${settings.exchange?.toFixed(2) ?? '?'} ${to} (${rateDate(settings.asOf)})`,
      converted: true,
    }
  }
  const list = billing
  return formatRate(list?.rates[field], list?.currency)
}

/** The chip for one list: billing marked `●`, others say `not billing`. */
export function listChip(item: CatalogItem, list: PriceList): { readonly label: string; readonly title: string } {
  const title = [
    list.origin === 'calculated' ? 'calculated' : `${list.origin} list`,
    list.version === undefined ? undefined : `version ${list.version}`,
    list.digest === undefined ? undefined : list.digest.slice(0, 8),
  ].filter(part => part !== undefined).join(' · ')
  // A manual list has no upstream authority and no author worth naming: show
  // just `manual`, not `● manual · lex` or `manual · not billing`.
  if (list.sourceId === 'manual') return { label: 'manual', title }
  const billing = item.billingCurrency === list.currency
  const base = list.calculatedFrom === undefined
    ? list.sourceId
    : `${list.sourceId} · ${list.calculatedFrom.rate.toFixed(2)} · ${rateDate(list.calculatedFrom.asOf)}`
  return {
    label: `${billing ? '● ' : ''}${base}${billing ? '' : ' · not billing'}`,
    title,
  }
}

/** Calculated lists whose base document has moved since they were written. */
export function staleCalculatedCount(document: CatalogDocument, currentGeneration: number | undefined): number {
  if (currentGeneration === undefined) return 0
  let count = 0
  for (const item of document.items) {
    for (const list of Object.values(item.lists)) {
      if (list?.calculatedFrom !== undefined
        && list.calculatedFrom.generation !== undefined
        && list.calculatedFrom.generation < currentGeneration) count += 1
    }
  }
  return count
}

/** The four overview tiles; every one links into a row-4 filter. */
export interface OverviewTiles {
  readonly priced: number
  readonly total: number
  readonly unpriced: number
  readonly lists: number
  readonly changed: number
  readonly pins: number
}

export function overviewTiles(document: CatalogDocument): OverviewTiles {
  // A model pending deletion still bills until the next publish, but the tiles
  // describe the registry that will remain, so its row is not counted here.
  const counted = document.items.filter(item => item.bundleState !== 'deleted')
  const priced = counted.filter(item => Object.keys(item.lists).length > 0 && item.lists[item.billingCurrency] !== undefined).length
  const lists = counted.reduce((total, item) => total + Object.keys(item.lists).length, 0)
  return {
    priced,
    total: document.totalModels,
    unpriced: document.totalModels - priced,
    lists,
    changed: counted.filter(item => item.state === 'draft').length,
    pins: counted.reduce((total, item) => total + Object.values(item.lists).filter(list => list?.pinned === true).length, 0),
  }
}

/** The sort keys a data column can use; `Edit` is deliberately absent. */
export type SortKey = 'model' | 'sourceType' | 'source' | 'bills' | RateField | 'state'

const STATE_SEVERITY: Readonly<Record<ItemState, number>> = {
  unpriced: 0, 'stale-source': 1, draft: 2, pinned: 3, same: 4,
}

/**
 * The effective owning source id when runtime provenance is present; otherwise
 * the raw source id that authored the billing list. A manual list has no source
 * to name, so it reports nothing and renders as a dash like other unnamed rows.
 */
export function billingSourceId(item: CatalogItem): string | undefined {
  if (item.effectiveSource !== undefined) return item.effectiveSource.id
  const list = item.lists[item.billingCurrency]
  if (list === undefined || list.sourceId === 'manual' || list.origin === 'manual') return undefined
  // A calculated list's suffix names the currency it was derived from
  // (`genai-prices@USD`), never the quote or the resulting currency. Older
  // drafts stored the quote (`genai-prices@6.7`) or the target currency; show
  // those with the base currency without rewriting stored provenance — the
  // quote stays in `calculatedFrom`. Without provenance, leave the id as-is.
  if (list.origin === 'calculated' && list.calculatedFrom !== undefined) {
    const suffix = /@(?:[A-Z]{3}|\d+(?:\.\d+)?)$/
    if (suffix.test(list.sourceId)) return list.sourceId.replace(suffix, `@${list.calculatedFrom.from}`)
  }
  return list.sourceId
}

/** Resolve a declared source kind without inferring one from an opaque id. */
function declaredSourceKind(sourceId: string, sources: readonly SourceRow[]): SourceKind | undefined {
  const base = (sourceId.split('@')[0] ?? '').replace(/\s*\(.*\)$/, '').trim()
  const declared = sources.find(source => source.id === base)
  return declared !== undefined
    && (declared.kind === 'website' || declared.kind === 'file' || declared.kind === 'registry')
    ? declared.kind
    : undefined
}

/**
 * The kind of the effective billing source. Runtime provenance wins over an
 * authored/manual list; only rows without it fall back to list provenance. A
 * source id can carry a currency suffix (`upstream@USD`) or a version
 * (`registry (v42)`), so resolve its base against the declared sources. An
 * unrecognised source has no kind and renders as a dash.
 */
export function billingSourceType(item: CatalogItem, sources: readonly SourceRow[]): SourceKind | undefined {
  if (item.effectiveSource !== undefined) {
    return item.effectiveSource.type ?? declaredSourceKind(item.effectiveSource.id, sources)
  }
  const list = item.lists[item.billingCurrency]
  if (list === undefined) return undefined
  // Origin is the primary fact: a converted list is calculated even though it
  // carries the upstream source id it was derived from.
  if (list.origin === 'calculated') return 'calculated'
  if (list.sourceId === 'manual' || list.origin === 'manual') return 'manual'
  if (list.origin === 'registry') return 'registry'
  const declared = declaredSourceKind(list.sourceId, sources)
  if (declared !== undefined) return declared
  // The list origin encodes the same fact (wire `website` normalises to
  // `upstream`), so it still answers when the source query is not loaded or
  // the source has since been removed. Only a calculated list with no
  // resolvable source has no kind at all.
  if (list.origin === 'upstream') return 'website'
  if (list.origin === 'contract') return 'file'
  return undefined
}

/** Numeric-aware model ordering: `gpt-4o` before `gpt-4o-mini`. */
function compareModel(left: string, right: string): number {
  const a = left.toLowerCase()
  const b = right.toLowerCase()
  const pieces = a.split(/(\d+)/)
  const other = b.split(/(\d+)/)
  for (let index = 0; index < Math.max(pieces.length, other.length); index += 1) {
    const x = pieces[index] ?? ''
    const y = other[index] ?? ''
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
    const cmp = numeric ? Number(x) - Number(y) : x.localeCompare(y)
    if (cmp !== 0) return cmp
  }
  return 0
}

/**
 * Sort the whole filtered set, then let the caller paginate.
 *
 * `—` and `unpriced` always sort last, in either direction. A metric sort
 * converts each billing list to the reporting currency first, so a mixed
 * USD/CNY table has one order; with no rate it sorts within the billing
 * currency instead of inventing one.
 */
export function sortItems(
  items: readonly CatalogItem[], sort: SortKey, dir: 'asc' | 'desc', settings: PricingSettings,
  sources: readonly SourceRow[],
): readonly CatalogItem[] {
  const keyed = items.map((item, index) => ({ item, index }))
  keyed.sort((left, right) => {
    const a = left.item
    const b = right.item
    let cmp = 0
    if (sort === 'model') cmp = compareModel(a.id, b.id)
    else if (sort === 'sourceType') {
      const av = billingSourceType(a, sources)
      const bv = billingSourceType(b, sources)
      if (av === undefined || bv === undefined) cmp = av === undefined ? (bv === undefined ? 0 : 1) : -1
      else cmp = av.localeCompare(bv)
    } else if (sort === 'source') {
      const av = billingSourceId(a)
      const bv = billingSourceId(b)
      if (av === undefined || bv === undefined) cmp = av === undefined ? (bv === undefined ? 0 : 1) : -1
      else cmp = av.localeCompare(bv)
    } else if (sort === 'bills') cmp = a.billingCurrency.localeCompare(b.billingCurrency)
    else if (sort === 'state') cmp = STATE_SEVERITY[a.state] - STATE_SEVERITY[b.state]
    else {
      const aValue = rateForSort(a, sort as RateField, settings)
      const bValue = rateForSort(b, sort as RateField, settings)
      if (aValue === undefined || bValue === undefined) cmp = aValue === undefined ? (bValue === undefined ? 0 : 1) : -1
      else cmp = aValue - bValue
    }
    return (dir === 'asc' ? cmp : -cmp) || (left.index - right.index)
  })
  return keyed.map(entry => entry.item)
}

/** A metric's sort value in the reporting currency, or `undefined` when absent. */
function rateForSort(item: CatalogItem, field: RateField, settings: PricingSettings): number | undefined {
  const list = item.lists[item.billingCurrency]
  const value = list?.rates[field]
  if (value === undefined) return undefined
  return convert(value, item.billingCurrency, settings.currency, settings) ?? value
}

/** The filter keys the row-4 controls write to the URL. */
export interface CatalogFilters {
  readonly q: string
  /** The source-kind bubble (`website`, `file`, `registry`, `manual`, `calculated`). */
  readonly sourceType: 'all' | SourceKind
  /** The raw billing source id; manual rows have none and cannot match. */
  readonly source: string
  /** The signed bundle state, distinct from the local draft state. */
  readonly bundleState: 'all' | BundleState
  readonly currency: 'all' | Currency
  readonly mode: CatalogMode
}

export function filterItems(
  items: readonly CatalogItem[], filters: CatalogFilters, sources: readonly SourceRow[],
): readonly CatalogItem[] {
  const q = filters.q.trim().toLowerCase()
  return items.filter(item => {
    if (q.length > 0 && !item.id.toLowerCase().includes(q)) return false
    if (filters.sourceType !== 'all' && billingSourceType(item, sources) !== filters.sourceType) return false
    if (filters.source !== 'all' && billingSourceId(item) !== filters.source) return false
    if (filters.bundleState !== 'all' && item.bundleState !== filters.bundleState) return false
    if (filters.currency !== 'all' && item.billingCurrency !== filters.currency) return false
    return true
  })
}

/**
 * A converted spend/budget total.
 *
 * Spend and Budgets convert live and never persist: a total in micros
 * keeps its two-decimal money format when it is already in the reporting
 * currency, and is prefixed `≈` with the rate and date in the caption when a
 * conversion happened. With no settings or no rate the amount is left exactly
 * as `money()` would render it, so an older control plane is never guessed at.
 */
export function spendCell(
  micros: number,
  from: Currency,
  to: Currency,
  settings: PricingSettings | undefined,
): { readonly text: string; readonly caption?: string; readonly converted: boolean } {
  if (settings === undefined || from === to) return { text: money(micros), converted: false }
  const rate = effectiveRate(settings, from, to)
  if (rate === undefined) return { text: money(micros), converted: false }
  const converted = Math.round(micros * rate)
  const value = (converted / 1_000_000).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return {
    text: `≈${symbolFor(to)}${value}`,
    caption: `1 ${from} = ${rate.toFixed(2)} ${to} (${rateDate(settings.asOf)})`,
    converted: true,
  }
}

/** Append a rate caption to a line, once, beside the total it explains. */
export function withCaption(text: string, caption: string | undefined): string {
  return caption === undefined ? text : `${text} · ${caption}`
}

/**
 * A converted total for a table cell: just the amount, with no rate/date
 * label. The `≈` still marks a converted value. Callers that want the rate and
 * as-of date can read `spendCell().caption` and put it in a tooltip instead.
 */
export function spendText(
  micros: number,
  from: Currency,
  to: Currency,
  settings: PricingSettings | undefined,
): string {
  return spendCell(micros, from, to, settings).text
}

/** The cost ratio a billing switch would introduce; `undefined` with no data. */
export function billingSwitchRatio(item: CatalogItem, next: Currency, settings: PricingSettings): number | undefined {
  const from = item.lists[item.billingCurrency]
  const to = item.lists[next]
  if (from === undefined || to === undefined) return undefined
  const a = from.rates.input
  const b = to.rates.input
  if (a === undefined || b === undefined || a === 0) return undefined
  const bInFrom = convert(b, next, item.billingCurrency, settings)
  return bInFrom === undefined ? undefined : bInFrom / a
}
