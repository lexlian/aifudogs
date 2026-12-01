/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The typed client for the pricing-catalog endpoints. Verbs and paths come from
 * the generated `OPERATIONS` map (and `docs/openapi.json`); this module only
 * owns the request/response shapes and the screen-facing function names.
 */

import { request, signalOptions } from './api.ts'
import { OPERATIONS } from './generated/operations.ts'
import type {
  BundleState, CatalogDocument, CatalogItem, Currency, ListOrigin, PriceList, PricingSettings, RateField, SourceRow,
} from './pricing-catalog.ts'

/** The wire shape of one list; the console view model names origins differently. */
interface ServerPriceList {
  readonly currency: Currency
  readonly origin: 'website' | 'file' | 'registry' | 'manual' | 'calculated'
  readonly sourceId: string
  readonly rates: Readonly<Partial<Record<RateField, number>>>
  readonly version?: string
  readonly digest?: string
  readonly pinned?: boolean
  readonly calculatedFrom?: {
    readonly sourceId: string
    readonly currency: Currency
    readonly rate: number
    readonly asOf: string
  }
}

/** The wire shape of one catalog item; the console joins on `modelId` as `id`. */
export interface ServerPriceCatalogItem {
  readonly sku: string
  readonly modelId: string
  readonly lists: Readonly<Partial<Record<Currency, ServerPriceList>>>
  readonly billingCurrency: Currency
}

/** The settings response: `source` is `safe`, `manual`, `config` or `none`. */
export interface PricingSettingsResponse {
  readonly currency: Currency
  readonly currencies: readonly Currency[]
  readonly baseCurrency: Currency
  readonly exchange?: number
  readonly source: string
  readonly asOf?: string
  readonly setBy?: string
}

export function readPricingSettings(signal?: AbortSignal): Promise<PricingSettingsResponse> {
  return request<PricingSettingsResponse>(OPERATIONS.readPricingSettings, {}, undefined, signalOptions(signal))
}

/** Change the next conversion only; recorded rows and closed statements never move. */
export function writePricingSettings(body: {
  readonly exchange?: number
  readonly currency?: Currency
}, signal?: AbortSignal): Promise<PricingSettingsResponse> {
  return request<PricingSettingsResponse>(OPERATIONS.writePricingSettings, {}, body, signalOptions(signal))
}

export interface PriceSourcesResponse {
  readonly sources: readonly SourceRow[]
  readonly mode?: 'bundle' | 'local'
}

export function listPriceSources(signal?: AbortSignal): Promise<PriceSourcesResponse> {
  return request<PriceSourcesResponse>(OPERATIONS.listPriceSources, {}, undefined, signalOptions(signal))
}

/** The server's answer is the truth: it returns the new selection and the unchanged generation. */
export interface ActivateSourceResponse {
  readonly sourceId: string
  readonly generation?: number
  readonly authoredFrom?: string
}

export function activatePriceSource(sourceId: string, signal?: AbortSignal): Promise<ActivateSourceResponse> {
  return request<ActivateSourceResponse>(OPERATIONS.activatePriceSource, {}, { sourceId }, signalOptions(signal))
}

/** A sync fills the draft only; it never publishes or moves `Bills in`. */
export interface SyncCatalogRequest {
  readonly convert?: boolean
  readonly overwriteProtected?: boolean
  readonly skus?: readonly string[]
}

export interface SyncCatalogResponse {
  readonly items?: readonly ServerPriceCatalogItem[]
  readonly generation?: number
  /** Counts the preview renders (first price, kept lists, skipped pins). */
  readonly firstPrice?: readonly string[]
  readonly kept?: number
  readonly skippedPins?: number
  readonly converted?: number
}

export function syncPriceCatalog(body: SyncCatalogRequest, signal?: AbortSignal): Promise<SyncCatalogResponse> {
  return request<SyncCatalogResponse>(OPERATIONS.syncPriceCatalog, {}, body, signalOptions(signal))
}

/** Map one server list into the chip the matrix renders. */
function priceListOf(raw: ServerPriceList): PriceList {
  const origin: ListOrigin = raw.origin === 'website' ? 'upstream'
    : raw.origin === 'file' ? 'contract' : raw.origin
  const calculated = raw.calculatedFrom
  return {
    currency: raw.currency,
    origin,
    sourceId: raw.sourceId,
    rates: raw.rates,
    ...(raw.version === undefined ? {} : { version: raw.version }),
    ...(raw.digest === undefined ? {} : { digest: raw.digest }),
    ...(raw.pinned === true ? { pinned: true } : {}),
    ...(calculated === undefined ? {} : {
      calculatedFrom: { from: calculated.currency, rate: calculated.rate, asOf: calculated.asOf },
    }),
  }
}

/**
 * Translate the server's catalog wire form into the console's view model.
 *
 * The bundle state is not on the wire item: it belongs to the reported model,
 * so the caller joins it in and the Bundle state chip reads a real state
 * instead of guessing from the local draft state.
 */
export function catalogItemOf(raw: ServerPriceCatalogItem, bundleState?: BundleState): CatalogItem {
  const lists: Partial<Record<Currency, PriceList>> = {}
  for (const currency of ['USD', 'CNY'] as const) {
    const list = raw.lists[currency]
    if (list !== undefined) lists[currency] = priceListOf(list)
  }
  return {
    id: raw.modelId,
    sku: raw.sku,
    lists,
    billingCurrency: raw.billingCurrency,
    state: 'same',
    ...(bundleState === undefined ? {} : { bundleState }),
  }
}

/** The active/loaded split a publish or catalog read reports. */
export interface PriceCatalogStatusResponse {
  readonly activeGeneration: number
  readonly loadedGeneration: number
  readonly generation?: number
  readonly source?: string
  readonly publishedAt?: string
  readonly publishedBy?: string
  readonly stale?: boolean
  readonly skus?: readonly string[]
}

/** Publish the authored catalog draft; the fleet picks it up at reload. */
export function publishCatalog(signal?: AbortSignal): Promise<PriceCatalogStatusResponse> {
  return request<PriceCatalogStatusResponse>(OPERATIONS.publishPriceCatalog, {}, undefined, signalOptions(signal))
}

/** The mapping back to the server's shapes; the draft save owns no UI state. */
function serverListOf(list: PriceList): ServerPriceList {
  const calculated = list.calculatedFrom
  return {
    currency: list.currency,
    origin: list.origin === 'upstream' ? 'website'
      : list.origin === 'contract' ? 'file' : list.origin,
    sourceId: list.sourceId,
    rates: list.rates,
    ...(list.version === undefined ? {} : { version: list.version }),
    ...(list.digest === undefined ? {} : { digest: list.digest }),
    ...(list.pinned === true ? { pinned: true } : {}),
    ...(calculated === undefined ? {} : {
      calculatedFrom: {
        sourceId: list.sourceId,
        currency: calculated.from,
        rate: calculated.rate,
        asOf: calculated.asOf,
      },
    }),
  }
}

/** Map the whole matrix back to the draft the server validates and stores. */
export function serverItemOf(item: CatalogItem): ServerPriceCatalogItem {
  const lists: Partial<Record<Currency, ServerPriceList>> = {}
  for (const currency of ['USD', 'CNY'] as const) {
    const list = item.lists[currency]
    if (list !== undefined) lists[currency] = serverListOf(list)
  }
  return {
    sku: item.sku ?? item.id,
    modelId: item.id,
    lists,
    billingCurrency: item.billingCurrency,
  }
}

export interface SaveCatalogDraftResponse {
  readonly generation: number
  readonly count: number
}

/** Save console edits into the draft. This never publishes or bills anything. */
export function saveCatalogDraft(
  items: readonly CatalogItem[], signal?: AbortSignal,
): Promise<SaveCatalogDraftResponse> {
  return request<SaveCatalogDraftResponse>(
    OPERATIONS.savePriceCatalogDraft, {}, { items: items.map(serverItemOf) }, signalOptions(signal),
  )
}

/**
 * The active price catalog document.
 *
 * The endpoint predates the authored-catalog shape: a deployment that has not
 * adopted it answers with provenance only, in which case the screen derives
 * its rows from the reported registry models and leaves the document empty.
 */
export interface PriceCatalogDocumentResponse extends Partial<CatalogDocument> {
  readonly items?: readonly CatalogItem[]
}

/** The route returns authored wire items; the screen joins bundle state itself. */
interface PriceCatalogDocumentWire extends Omit<PriceCatalogDocumentResponse, 'items'> {
  readonly items?: readonly ServerPriceCatalogItem[]
}

export async function readPriceCatalogDocument(signal?: AbortSignal): Promise<PriceCatalogDocumentResponse> {
  const raw = await request<PriceCatalogDocumentWire>(OPERATIONS.readPriceCatalog, {}, undefined, signalOptions(signal))
  return {
    ...raw,
    ...(raw.items === undefined ? {} : { items: raw.items.map(item => catalogItemOf(item)) }),
  }
}

/** One model's rates in a named source document, read by the inline editor. */
export interface PriceSourceRatesResponse {
  readonly sourceId: string
  readonly sku: string
  readonly currency: Currency
  /** `unavailable` means no acquired document; `unpriced` means no card for this SKU. */
  readonly state: 'priced' | 'unpriced' | 'unavailable'
  readonly kind?: 'website' | 'file' | 'registry'
  /** Distinct case-variant ids when a folded model-id lookup is ambiguous. */
  readonly candidates?: readonly string[]
  readonly rates?: Partial<Record<RateField, number>>
  readonly version?: string
  readonly digest?: string
}

/** Read a source's numbers without touching the draft or billing. */
export function readPriceSourceRates(source: string, sku: string, signal?: AbortSignal): Promise<PriceSourceRatesResponse> {
  const query = `source=${encodeURIComponent(source)}&sku=${encodeURIComponent(sku)}`
  return request<PriceSourceRatesResponse>(
    OPERATIONS.readPriceSourceRates, {}, undefined, { ...signalOptions(signal), query },
  )
}

/** Coerce a settings response into the view model, defaulting an absent pair. */
export function settingsOf(response: PricingSettingsResponse): PricingSettings {
  return {
    currency: response.currency,
    currencies: response.currencies.length === 0 ? ['USD', 'CNY'] : response.currencies,
    baseCurrency: response.baseCurrency,
    ...(response.exchange === undefined ? {} : { exchange: response.exchange }),
    source: response.source,
    ...(response.asOf === undefined ? {} : { asOf: response.asOf }),
    ...(response.setBy === undefined ? {} : { setBy: response.setBy }),
  }
}
