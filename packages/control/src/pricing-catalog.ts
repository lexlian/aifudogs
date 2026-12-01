// SPDX-License-Identifier: Apache-2.0
/**
 * The pricing-settings / source-library / sync backend.
 *
 * The API stays thin: this service owns the decisions, the store owns the
 * bytes, and the composition root owns the source bytes and the registry
 * models. Nothing here publishes — a sync fills the draft and stops.
 * The core accounting package owns the money arithmetic; this module only
 * composes RateCards into authored PriceLists and stamps provenance.
 *
 * Design: the units/amount contract in docs/api-reference.md and the price-catalog seam below.
 */

import {
  calculatedList,
  roundRate,
} from '@aifudogs/gateway-accounting'
import type {
  GatewayCurrency,
  PriceCatalog,
  PriceCatalogItem,
  PriceList,
  PriceRates,
} from '@aifudogs/gateway-accounting'
import { GatewayError } from '@aifudogs/gateway-core'
import type { ControlPlaneStore, PricingSettingsInput, PricingSettingsRow, TenantScope } from './store.ts'

/**
 * Raised when a pricing write is attempted while a publish is in flight.
 *
 * A selection or a sync would race the generation being signed: the admin
 * route maps this to `409 publish_in_progress` so the operator retries after
 * the publish instead of silently drafting against a generation that is about
 * to move. This is not a data-plane taxonomy code, so it lives here.
 */
export class PublishInProgressError extends Error {
  constructor() {
    super('a publish is in progress; retry after it completes')
    this.name = 'PublishInProgressError'
  }
}

/** The currency set the deployment authors (validated codes, not a belief). */
const CURRENCIES: readonly string[] = ['USD', 'CNY']

/** A currency value from config or a request, narrowed at the boundary. */
function currencyOf(value: unknown, where: string): GatewayCurrency {
  if (typeof value === 'string' && CURRENCIES.includes(value)) return value as GatewayCurrency
  throw new GatewayError('invalid_request', `${where} must be one of ${CURRENCIES.join(', ')}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Find the source-document model a registry SKU is asking about.
 *
 * A registry SKU carries provider/snapshot/region/modality, while a source
 * document keys its cards by the upstream model id it read. Resolve the SKU
 * through the registry first, so the configured upstream model id is what we
 * search with. Case is folded only as a fallback, and only when every variant
 * is the same exact id: several providers can price one folded id differently,
 * and picking "first" there would silently apply the wrong rate.
 */
function sourceModelOf(
  catalog: PriceCatalog,
  sku: string,
  upstreamModelId: string | undefined,
): { model: PriceCatalog['models'][number] | undefined; candidates: readonly string[] | undefined } {
  const bySku = catalog.find(sku)
  if (bySku !== undefined) return { model: bySku, candidates: undefined }
  const key = upstreamModelId ?? sku
  const exact = catalog.models.filter(entry => entry.modelId === key)
  if (exact.length > 0) return { model: exact[0], candidates: undefined }
  const folded = key.toLowerCase()
  const variants = catalog.models.filter(entry => entry.modelId.toLowerCase() === folded)
  const distinct = [...new Set(variants.map(entry => entry.modelId))].sort()
  if (distinct.length === 1) return { model: variants[0], candidates: undefined }
  return { model: undefined, candidates: distinct.length > 1 ? distinct : undefined }
}

function parseCatalogDocument(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** The read contract both deployment modes expose. */
export interface PriceCatalogStatus {
  readonly activeGeneration: number
  readonly loadedGeneration: number
  readonly source?: string
  readonly publishedAt?: string
  readonly publishedBy?: string
}

/** The config seed for pricing settings. */
export interface PricingSettingsSeed {
  readonly currency: string
  readonly currencies: readonly string[]
  readonly baseCurrency: string
  /** Quote → rate, e.g. `{ CNY: 6.7 }` means 1 USD = 6.7 CNY. */
  readonly exchange: Readonly<Record<string, number>> | undefined
  readonly asOf?: string
}

/** One declared price source (the config shape, narrowed for the service). */
export interface DeclaredPriceSource {
  readonly id: string
  readonly kind: 'website' | 'file' | 'registry'
  readonly loader: string
  readonly currency?: string
}

/** The selected source's parsed document, supplied by the composition root. */
export interface PriceSourceDocument {
  readonly sourceId: string
  /** The default currency of the numbers in the document. */
  readonly currency: GatewayCurrency
  readonly catalog: PriceCatalog
  readonly version?: string
  readonly digest?: string
  readonly fetchedAt?: string
}

/**
 * One model's rates in a declared source document. The inline editor reads
 * this directly so `Update` copies real numbers instead of inventing a pin.
 * Absence is a state, not an exception: `unavailable` means the source has no
 * acquired document, `unpriced` means the source does not price this SKU.
 */
export interface PriceSourceRates {
  readonly sourceId: string
  readonly sku: string
  readonly currency: GatewayCurrency
  readonly state: 'priced' | 'unpriced' | 'unavailable'
  /** The declared kind, used to stamp the origin of the authored list. */
  readonly kind?: DeclaredPriceSource['kind']
  /** Distinct case-variant ids when a folded model-id lookup is ambiguous. */
  readonly candidates?: readonly string[]
  readonly rates?: PriceRates
  readonly version?: string
  readonly digest?: string
}

/** One registry model the sync is scoped to. */
export interface RegistryModelRef {
  readonly sku: string
  readonly modelId: string
  readonly billingCurrency?: string
}

/**
 * The document seam. `read` is the one call a sync makes; `ensure` lets the
 * composition root acquire a just-selected source on demand (a website that
 * missed its startup fetch, or a deployment with acquisition disabled until
 * an operator acts). It is optional so a read-only fixture stays valid.
 */
export interface PriceSourceDocumentReader {
  read(sourceId: string): Promise<PriceSourceDocument | undefined>
  ensure?(sourceId: string): Promise<void>
}

/** The effective settings the console reads. */
export interface EffectivePricingSettings {
  readonly currency: GatewayCurrency
  readonly currencies: readonly string[]
  readonly baseCurrency: GatewayCurrency
  /** The single resolved rate between base and global currency, when set. */
  readonly exchange?: number
  /** `config` until an operator writes; `manual` after an override. */
  readonly source: 'config' | 'manual' | 'safe' | 'none'
  readonly asOf?: string
  readonly setBy?: string
}

/** One row of the Price sources table. Counts are `null` until acquired. */
export interface PriceSourceView {
  readonly id: string
  readonly kind: string
  readonly loader: string
  readonly currency: GatewayCurrency
  /** `active` once a document exists; `inactive` when it never did. */
  readonly state: 'active' | 'inactive'
  readonly selected: boolean
  readonly health: 'live' | 'stale' | 'never'
  readonly models: number | null
  readonly prices: number | null
  readonly lastUpdate?: string
}

/** The input to a settings write. */
export interface PricingSettingsUpdate {
  readonly exchange?: number
  readonly currency?: string
}

/** The input to a sync (the query's `convert=1` becomes `convert: true`). */
export interface PriceCatalogSyncInput {
  readonly convert?: boolean
  readonly overwriteProtected?: boolean
  readonly skus?: readonly string[]
}

/** What a sync did, for the preview the console renders. */
export interface PriceCatalogSyncResult {
  readonly items: readonly PriceCatalogItem[]
  readonly generation: number
  readonly authoringCurrency: GatewayCurrency
  readonly billingCurrency: GatewayCurrency
  readonly firstPrice: readonly string[]
  readonly kept: number
  readonly skippedPins: number
  readonly converted: number
  readonly unpriced: number
  readonly rate?: number
  readonly asOf?: string
}

/** The input to a draft save: the console's rows mapped to backend shapes. */
export interface SavePriceCatalogDraftInput {
  readonly items: readonly PriceCatalogItem[]
}

/** What a draft save reports — the unchanged generation and the item count. */
export interface SavePriceCatalogDraftResult {
  readonly generation: number
  readonly count: number
}

/** The interface the admin routes call. */
export interface PricingCatalogPort {
  settings(scope: TenantScope): Promise<EffectivePricingSettings>
  updateSettings(scope: TenantScope, input: PricingSettingsUpdate, actor: string): Promise<EffectivePricingSettings>
  sources(scope: TenantScope): Promise<{ readonly sources: readonly PriceSourceView[]; readonly mode: 'local' }>
  /** Read one model's rates from a named source; never touches the draft. */
  sourceRates(scope: TenantScope, sourceId: string, sku: string): Promise<PriceSourceRates>
  activate(
    scope: TenantScope,
    sourceId: string,
    actor: string,
  ): Promise<{ readonly sourceId: string; readonly generation: number; readonly authoredFrom?: string }>
  sync(scope: TenantScope, input: PriceCatalogSyncInput, actor: string): Promise<PriceCatalogSyncResult>
  /** Save operator edits into the draft; never publishes or moves the active row. */
  saveDraft(
    scope: TenantScope,
    input: SavePriceCatalogDraftInput | undefined,
    actor: string,
  ): Promise<SavePriceCatalogDraftResult>
  /** The active/loaded generation read, shared by both deployment modes. */
  catalogStatus(scope: TenantScope): Promise<PriceCatalogStatus>
  /** Publish the authored draft as the active generation. */
  publish(scope: TenantScope, actor: string): Promise<PriceCatalogStatus>
  /** True while a publish is in flight; selection, sync and draft saves refuse with 409. */
  publishing?(): boolean
}

/** The service's injected seams. */
export interface PricingCatalogServiceOptions {
  readonly store: ControlPlaneStore
  readonly seed: PricingSettingsSeed
  readonly sources: readonly DeclaredPriceSource[]
  /** The id `pricing.defaultSource` names; `undefined` means `seed`. */
  readonly defaultSourceId?: string
  readonly reader: PriceSourceDocumentReader
  /** Live registry models, so a sync never prices a model the gateway lacks. */
  readonly registryModels: () => Promise<readonly RegistryModelRef[]>
  readonly publishing?: () => boolean
  readonly now?: () => Date
}

/** Map one SkuRate's per-1M fields into an authored list's rates, rounded once. */
function ratesOf(rate: {
  readonly inputPer1M: number
  readonly outputPer1M: number
  readonly cacheReadPer1M?: number
  readonly cacheWritePer1M?: number
  readonly cacheWrite5mPer1M?: number
  readonly cacheWrite1hPer1M?: number
  readonly reasoningPer1M?: number
}): PriceRates {
  const fields: readonly [keyof PriceRates, number | undefined][] = [
    ['input', rate.inputPer1M],
    ['output', rate.outputPer1M],
    ['cacheRead', rate.cacheReadPer1M],
    ['cacheWrite', rate.cacheWritePer1M],
    ['cacheWrite5m', rate.cacheWrite5mPer1M],
    ['cacheWrite1h', rate.cacheWrite1hPer1M],
    ['reasoning', rate.reasoningPer1M],
  ]
  const result: Record<string, number> = {}
  for (const [field, value] of fields) {
    if (value !== undefined) result[field] = roundRate(value)
  }
  return result as PriceRates
}

/** The origin stamped on a synced list (the bundled seed authors as `file`). */
function originOf(kind: string): PriceList['origin'] {
  if (kind === 'file') return 'file'
  if (kind === 'registry') return 'registry'
  return 'website'
}

/** The numeric rate fields a catalog publishes, counted once per card. */
function rateFieldCount(catalog: PriceCatalog): number {
  let total = 0
  for (const model of catalog.models) {
    for (const card of model.cards) {
      for (const rate of Object.values(card.skus)) {
        for (const [field, value] of Object.entries(rate)) {
          if (field === 'tiers' || field === 'currency') continue
          if (typeof value === 'number') total += 1
        }
      }
    }
  }
  return total
}

/** A safe sync never overwrites one of these origins. */
function protectedOrigin(origin: PriceList['origin']): boolean {
  return origin === 'manual' || origin === 'registry' || origin === 'calculated'
}

const LIST_ORIGINS: readonly PriceList['origin'][] = ['website', 'file', 'registry', 'manual', 'calculated']
const RATE_FIELDS: readonly string[] = [
  'input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h', 'reasoning',
]

function objectOf(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new GatewayError('invalid_request', message)
  return value
}

function textOf(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GatewayError('invalid_request', message)
  }
  return value
}

/** A per-1M rate: finite and never negative. */
function rateOf(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new GatewayError('invalid_request', `${where} must be a finite non-negative number`)
  }
  return value
}

/** The frozen conversion a `calculated` list carries, validated at the boundary. */
function calculatedFromOf(value: unknown, where: string): NonNullable<PriceList['calculatedFrom']> {
  const source = objectOf(value, `${where} calculatedFrom must be an object`)
  const rate = rateOf(source['rate'], `${where} calculatedFrom rate`)
  if (rate <= 0) throw new GatewayError('invalid_request', `${where} calculatedFrom rate must be positive`)
  return {
    sourceId: textOf(source['sourceId'], `${where} calculatedFrom needs a sourceId`),
    currency: currencyOf(source['currency'], `${where} calculatedFrom currency`),
    rate,
    asOf: textOf(source['asOf'], `${where} calculatedFrom needs an asOf`),
    ...(source['digest'] === undefined ? {} : { digest: textOf(source['digest'], `${where} calculatedFrom digest`) }),
  }
}

/**
 * Validate the console's mapped rows before they become a draft. This is the
 * one boundary where a caller's numbers are checked: a bad rate or a duplicate
 * sku must fail the save rather than break the draft on the next read. The
 * validated objects keep every field the caller supplied, so provenance a save
 * does not restate survives untouched.
 */
function draftItemsOf(input: SavePriceCatalogDraftInput | undefined): readonly PriceCatalogItem[] {
  const items = input?.items
  if (!Array.isArray(items)) {
    throw new GatewayError('invalid_request', 'a price catalog draft save needs an items list')
  }
  const seen = new Set<string>()
  return items.map((raw, index) => {
    const item = objectOf(raw, `catalog item ${index + 1} must be an object`)
    const sku = textOf(item['sku'], `catalog item ${index + 1} needs a non-empty sku`)
    if (seen.has(sku)) throw new GatewayError('invalid_request', `duplicate catalog sku "${sku}"`)
    seen.add(sku)
    const where = `catalog item "${sku}"`
    const modelId = textOf(item['modelId'], `${where} needs a non-empty modelId`)
    const billingCurrency = currencyOf(item['billingCurrency'], `${where} billingCurrency`)
    const sources = objectOf(item['lists'], `${where} needs a lists object`)
    const lists: Record<string, PriceList> = {}
    for (const [code, rawList] of Object.entries(sources)) {
      const currency = currencyOf(code, `${where} list currency "${code}"`)
      const listWhere = `${where} ${currency} list`
      const list = objectOf(rawList, `${listWhere} must be an object`)
      if (list['currency'] !== currency) {
        throw new GatewayError('invalid_request', `${listWhere} currency must be "${currency}"`)
      }
      const rates = objectOf(list['rates'], `${listWhere} needs a rates object`)
      for (const [field, rate] of Object.entries(rates)) {
        if (!RATE_FIELDS.includes(field)) {
          throw new GatewayError('invalid_request', `${listWhere} has an unknown rate field "${field}"`)
        }
        rateOf(rate, `${listWhere} rate ${field}`)
      }
      const origin = list['origin']
      if (typeof origin !== 'string' || !LIST_ORIGINS.includes(origin as PriceList['origin'])) {
        throw new GatewayError('invalid_request', `${listWhere} origin must be one of ${LIST_ORIGINS.join(', ')}`)
      }
      textOf(list['sourceId'], `${listWhere} needs a sourceId`)
      if (list['calculatedFrom'] !== undefined) {
        calculatedFromOf(list['calculatedFrom'], listWhere)
      }
      lists[currency] = list as unknown as PriceList
    }
    return { sku, modelId, lists: lists as PriceCatalogItem['lists'], billingCurrency }
  })
}

/** The one service behind every pricing route. */
export class PricingCatalogService implements PricingCatalogPort {
  private readonly store: ControlPlaneStore
  private readonly seed: PricingSettingsSeed
  private readonly declaredSources: readonly DeclaredPriceSource[]
  private readonly defaultSourceId: string
  private readonly reader: PriceSourceDocumentReader
  private readonly registryModels: () => Promise<readonly RegistryModelRef[]>
  private readonly publishingCheck: (() => boolean) | undefined
  private readonly now: () => Date

  constructor(options: PricingCatalogServiceOptions) {
    this.store = options.store
    this.seed = options.seed
    this.declaredSources = options.sources
    this.defaultSourceId = options.defaultSourceId ?? 'seed'
    this.reader = options.reader
    this.registryModels = options.registryModels
    this.publishingCheck = options.publishing
    this.now = options.now ?? (() => new Date())
  }

  /** Resolve config seed + console override into one answer. */
  private async effective(scope: TenantScope): Promise<{
    readonly settings: EffectivePricingSettings
    readonly override: PricingSettingsRow | undefined
  }> {
    const override = await this.store.loadPricingSettings(scope)
    const currency = currencyOf(override?.currency ?? this.seed.currency, 'pricing.currency')
    const currencies = override !== undefined
      ? JSON.parse(override.currencies) as string[]
      : this.seed.currencies
    const baseCurrency = currencyOf(override?.baseCurrency ?? this.seed.baseCurrency, 'pricing.baseCurrency')
    const stored = override?.exchange === null || override?.exchange === undefined
      ? undefined
      : JSON.parse(override.exchange) as Record<string, number>
    // A rate is a quote for the *global* currency against the base. When the
    // global currency IS the base there is nothing to convert and no rate.
    const exchange = currency === baseCurrency
      ? undefined
      : stored?.[currency] ?? this.seedRateFor(currency, baseCurrency)
    const settings: EffectivePricingSettings = {
      currency,
      currencies: currencies.length > 0 ? currencies : [...CURRENCIES],
      baseCurrency,
      ...(exchange === undefined ? {} : { exchange }),
      source: override?.source === 'manual'
        ? 'manual'
        : exchange === undefined ? 'none' : 'config',
      ...(override?.asOf ?? this.seed.asOf) === undefined
        ? {}
        : { asOf: (override?.asOf ?? this.seed.asOf)! },
      ...(override?.setBy === undefined || override.setBy === null ? {} : { setBy: override.setBy }),
    }
    return { settings, override }
  }

  async settings(scope: TenantScope): Promise<EffectivePricingSettings> {
    return (await this.effective(scope)).settings
  }

  async updateSettings(
    scope: TenantScope,
    input: PricingSettingsUpdate,
    actor: string,
  ): Promise<EffectivePricingSettings> {
    const { settings } = await this.effective(scope)
    if (input.exchange !== undefined) {
      if (!Number.isFinite(input.exchange) || input.exchange <= 0) {
        throw new GatewayError('invalid_request', 'the exchange rate must be a positive number')
      }
    }
    const currency = input.currency === undefined ? settings.currency : currencyOf(input.currency, 'currency')
    if (!settings.currencies.includes(currency)) {
      throw new GatewayError('invalid_request', `currency "${currency}" is not in pricing.currencies`)
    }
    const rateExplicit = input.exchange !== undefined
    const currencyChanged = input.currency !== undefined && currency !== settings.currency
    let exchange: number | undefined
    let source: EffectivePricingSettings['source']
    let asOf: string | undefined
    if (rateExplicit) {
      exchange = input.exchange
      source = 'manual'
      asOf = this.now().toISOString().slice(0, 10)
    } else if (currencyChanged) {
      // The old rate quotes the old currency; it must never be carried over
      // as if it quoted the new one.
      exchange = this.seedRateFor(currency, settings.baseCurrency)
      source = exchange === undefined ? 'none' : 'config'
      asOf = this.seed.asOf
    } else {
      exchange = settings.exchange
      source = settings.source
      asOf = settings.asOf
    }
    const row: PricingSettingsInput = {
      currency,
      currencies: settings.currencies,
      baseCurrency: settings.baseCurrency,
      exchange: exchange === undefined ? undefined : { [currency]: exchange },
      source,
      ...(asOf === undefined ? {} : { asOf }),
      setBy: actor,
    }
    await this.store.savePricingSettings(scope, row)
    return this.settings(scope)
  }

  /** The config's quote for one target currency against the base. */
  private seedRateFor(currency: GatewayCurrency, base: GatewayCurrency): number | undefined {
    return currency === base ? undefined : this.seed.exchange?.[currency]
  }

  /** The selected source: a stored Activate wins over the config seed. */
  private async selectedSourceId(scope: TenantScope): Promise<string> {
    const stored = await this.store.loadPriceSourceSelection(scope)
    return stored?.sourceId ?? this.seedSourceId()
  }

  /** The config default: `pricing.defaultSource`, else the bundled `seed`. */
  private seedSourceId(): string {
    return this.defaultSourceId
  }

  async sources(scope: TenantScope): Promise<{ readonly sources: readonly PriceSourceView[]; readonly mode: 'local' }> {
    const selected = await this.selectedSourceId(scope)
    const states = new Map((await this.store.listPriceSourceStates(scope)).map(row => [row.sourceId, row]))
    // The list is exactly what `pricing.sources` declares. The bundled seed is
    // only shown when nothing is declared, so there is no synthetic `seed`
    // row beside real declarations.
    const declared: readonly DeclaredPriceSource[] = this.declaredSources.length === 0
      ? [{ id: 'seed', kind: 'file', loader: 'genai-prices', currency: settingsCurrency(this.seed) }]
      : this.declaredSources
    // Counts come from the document the composition root acquired, not from a
    // DB row a sync may not have written yet. A source that has no document is
    // reported as `null`, which the console renders as `0` — never a guessed
    // price.
    const documents = new Map<string, PriceSourceDocument | undefined>()
    await Promise.all(declared.map(async source => {
      documents.set(source.id, await this.reader.read(source.id))
    }))
    const rows: PriceSourceView[] = declared.map(source => {
      const state = states.get(source.id)
      const document = documents.get(source.id)
      const catalog = document?.catalog
      const currency = currencyOf(source.currency ?? this.seed.currency, `source ${source.id} currency`)
      const health: PriceSourceView['health'] = document === undefined && state === undefined
        ? 'never'
        : state?.outcome === 'stale' || state?.lastError != null ? 'stale' : 'live'
      const lastUpdate = document?.fetchedAt ?? state?.fetchedAt
      return {
        id: source.id,
        kind: source.kind,
        loader: source.loader,
        currency,
        state: document === undefined && state === undefined ? 'inactive' : 'active',
        selected: source.id === selected,
        health,
        models: catalog === undefined ? state?.priced ?? null : catalog.models.length,
        prices: catalog === undefined ? state?.priced ?? null : rateFieldCount(catalog),
        ...(lastUpdate === undefined ? {} : { lastUpdate }),
      }
    })
    return { sources: rows, mode: 'local' }
  }

  /**
   * Read one model's rates straight from a named source document. This is a
   * read: it acquires the source on demand but writes nothing, so the editor
   * can preview and stage the numbers in a draft the operator still confirms.
   * @param scope - the tenant.
   * @param sourceId - a source declared in `pricing.sources`.
   * @param sku - the registry SKU to look up.
   */
  async sourceRates(_scope: TenantScope, sourceId: string, sku: string): Promise<PriceSourceRates> {
    const declared: readonly DeclaredPriceSource[] = this.declaredSources.length === 0
      ? [{ id: 'seed', kind: 'file', loader: 'genai-prices', currency: settingsCurrency(this.seed) }]
      : this.declaredSources
    const source = declared.find(entry => entry.id === sourceId)
    if (source === undefined) {
      throw new GatewayError(
        'invalid_request',
        `unknown price source "${sourceId}"; known sources: ${declared.map(entry => entry.id).join(', ')}`,
      )
    }
    if (sku.trim().length === 0) throw new GatewayError('invalid_request', 'a source-rate read needs a non-empty sku')
    const currency = currencyOf(source.currency ?? this.seed.currency, `source ${sourceId} currency`)
    await this.reader.ensure?.(sourceId)
    const document = await this.reader.read(sourceId)
    if (document === undefined) return { sourceId, sku, currency, state: 'unavailable', kind: source.kind }
    const result = {
      sourceId,
      sku,
      currency: currencyOf(document.currency, `source ${sourceId} document currency`),
      kind: source.kind,
      ...(document.version === undefined ? {} : { version: document.version }),
      ...(document.digest === undefined ? {} : { digest: document.digest }),
    }
    // The registry SKU is not the source's key: search with the model id the
    // registry configured for this SKU, folding case only when it is safe.
    const ref = (await this.registryModels()).find(entry => entry.sku === sku)
    const found = sourceModelOf(document.catalog, sku, ref?.modelId)
    const model = found.model
    const card = model?.cards[model.cards.length - 1]
    const rate = card?.skus[model?.sku ?? sku]
    if (model === undefined || rate === undefined) {
      return { ...result, state: 'unpriced', ...(found.candidates === undefined ? {} : { candidates: found.candidates }) }
    }
    return { ...result, state: 'priced', rates: ratesOf(rate) }
  }

  async activate(
    scope: TenantScope,
    sourceId: string,
    actor: string,
  ): Promise<{ readonly sourceId: string; readonly generation: number; readonly authoredFrom?: string }> {
    if (this.publishingCheck?.() === true) throw new PublishInProgressError()
    const ids = this.declaredSources.length === 0
      ? ['seed']
      : this.declaredSources.map(source => source.id)
    if (!ids.includes(sourceId)) {
      throw new GatewayError(
        'invalid_request',
        `unknown price source "${sourceId}"; known sources: ${ids.join(', ')}`,
      )
    }
    const previous = await this.selectedSourceId(scope)
    if (previous !== sourceId) {
      await this.store.savePriceSourceSelection(scope, sourceId, sameSeed(previous, this.seedSourceId()) ? undefined : previous, actor)
    }
    // Selecting a source makes it the sync authority. Acquire it now so a
    // following "Sync all" has bytes to read even if its startup fetch was
    // skipped or failed; a genuinely unreachable source stays undocumented
    // and sync still refuses to invent prices.
    await this.reader.ensure?.(sourceId)
    const draft = await this.store.loadPriceCatalogDraft(scope)
    return {
      sourceId,
      generation: draft?.generation ?? 0,
      ...(previous === sourceId || sameSeed(previous, this.seedSourceId()) ? {} : { authoredFrom: previous }),
    }
  }

  /**
   * The one read both deployment modes expose: which generation is
   * active, which one the fleet loaded, and who published it. Absent facts stay
   * absent — a catalog that was never published has generation 0.
   * @param scope - the tenant.
   */
  async catalogStatus(scope: TenantScope): Promise<PriceCatalogStatus> {
    const active = await this.store.loadPriceCatalogActive(scope)
    const reported = await this.store.loadReportedCatalog(scope)
    const activeGeneration = active?.generation ?? 0
    const reportedGeneration = isRecord(reported) && typeof reported['generation'] === 'number'
      ? reported['generation']
      : undefined
    const document = active === undefined ? undefined : parseCatalogDocument(active.document)
    const reportedCatalog = isRecord(reported) ? reported['catalog'] : undefined
    const source = typeof document?.['source'] === 'string'
      ? document['source']
      : isRecord(reportedCatalog) && typeof reportedCatalog['source'] === 'string'
        ? reportedCatalog['source']
        : undefined
    return {
      activeGeneration,
      loadedGeneration: reportedGeneration ?? activeGeneration,
      ...(source === undefined ? {} : { source }),
      ...(active?.publishedAt == null ? {} : { publishedAt: active.publishedAt }),
      ...(active?.publishedBy == null ? {} : { publishedBy: active.publishedBy }),
    }
  }

  /**
   * Publish the authored draft as the active generation. The draft survives;
   * the store moves it atomically and the API appends the audit row. A refused
   * publish (no draft, or a publish already in flight) changes nothing.
   * @param scope - the tenant.
   * @param actor - the principal publishing.
   */
  async publish(scope: TenantScope, actor: string): Promise<PriceCatalogStatus> {
    if (this.publishingCheck?.() === true) throw new PublishInProgressError()
    const active = await this.store.publishPriceCatalog(scope, actor, this.now().toISOString())
    if (active === undefined) {
      throw new GatewayError('invalid_request', 'there is no price catalog draft to publish')
    }
    return await this.catalogStatus(scope)
  }

  /**
   * Replace the draft's items with the console's validated edits. The draft's
   * generation is carried through unchanged and every document field the caller
   * does not supply (source, currencies, exchange, ...) survives. This never
   * publishes: the active row and the billed generation move only in
   * {@link publish}, and no money is recalculated at request time.
   */
  async saveDraft(
    scope: TenantScope,
    input: SavePriceCatalogDraftInput | undefined,
    actor: string,
  ): Promise<SavePriceCatalogDraftResult> {
    if (this.publishingCheck?.() === true) throw new PublishInProgressError()
    const items = draftItemsOf(input)
    const draft = await this.store.loadPriceCatalogDraft(scope)
    const generation = draft?.generation ?? 0
    const previous = draft === undefined ? undefined : parseCatalogDocument(draft.document)
    let defaults: Record<string, unknown>
    if (previous === undefined) {
      const settings = await this.settings(scope)
      defaults = {
        source: await this.selectedSourceId(scope),
        currency: settings.currency,
        currencies: settings.currencies,
        baseCurrency: settings.baseCurrency,
        ...(settings.exchange === undefined ? {} : { exchange: settings.exchange, asOf: settings.asOf }),
      }
    } else {
      defaults = {}
    }
    const document = {
      ...defaults,
      ...previous,
      generation,
      items,
      author: actor,
      updatedAt: this.now().toISOString(),
    }
    await this.store.savePriceCatalogDraft(scope, document, generation, actor)
    return { generation, count: items.length }
  }

  async sync(
    scope: TenantScope,
    input: PriceCatalogSyncInput,
    actor: string,
  ): Promise<PriceCatalogSyncResult> {
    if (this.publishingCheck?.() === true) throw new PublishInProgressError()
    const settings = await this.settings(scope)
    const selected = await this.selectedSourceId(scope)
    // A sync is the operator's "fetch this source" action. Acquire on demand
    // before reading so a selected-but-unacquired source works without a
    // separate hidden button; repeated syncs are memoised in the reader.
    await this.reader.ensure?.(selected)
    const document = await this.reader.read(selected)
    if (document === undefined) {
      throw new GatewayError(
        'invalid_request',
        `the selected price source "${selected}" has no document; fetch or convert it before syncing`,
      )
    }
    const authoring = currencyOf(document.currency, 'the source document currency')
    const target = settings.currency
    const wantsConvert = input.convert === true
    const needsConversion = wantsConvert && authoring !== target

    let rate: number | undefined
    let asOf: string | undefined
    if (needsConversion) {
      const resolved = resolveRate(authoring, target, settings.baseCurrency, settings.exchange)
      if (resolved === undefined) {
        throw new GatewayError(
          'invalid_request',
          `no ${authoring}/${target} rate is set; set pricing.exchange.${target} before converting`,
        )
      }
      rate = resolved
      asOf = settings.asOf
    }

    const registry = new Map((await this.registryModels()).map(model => [model.sku, model]))
    const draft = await this.store.loadPriceCatalogDraft(scope)
    // The sync pulls lists from the one selected source; it never removes a
    // model the registry configures but that source does not price. Seed from
    // the draft first: an authored row owns its model id, so a second SKU of
    // that model with no lookup result must not add an empty row that hides
    // the priced one in the model-keyed console matrix.
    const existing = new Map<string, PriceCatalogItem>()
    const authoredModels = new Set<string>()
    if (draft !== undefined) {
      const documentJson = JSON.parse(draft.document) as { items?: readonly PriceCatalogItem[] }
      for (const item of documentJson.items ?? []) {
        existing.set(item.sku, item)
        authoredModels.add(item.modelId)
      }
    }
    for (const [sku, ref] of registry) {
      if (authoredModels.has(ref.modelId)) continue
      existing.set(sku, {
        sku,
        modelId: ref.modelId,
        lists: {},
        billingCurrency: currencyOf(ref.billingCurrency ?? target, 'billingCurrency'),
      })
    }

    const only = input.skus === undefined ? undefined : new Set(input.skus)
    const firstPrice: string[] = []
    let kept = 0
    let skippedPins = 0
    let converted = 0
    let unpriced = 0
    const touched = new Set<string>()

    for (const model of document.catalog.models) {
      if (!registry.has(model.sku)) {
        unpriced += 1 // not-in-registry rows are reported and dropped.
        continue
      }
      if (only !== undefined && !only.has(model.sku)) continue
      const card = model.cards[model.cards.length - 1]
      const skuRate = card?.skus[model.sku]
      if (skuRate === undefined) {
        unpriced += 1
        continue
      }
      touched.add(model.sku)
      const ref = registry.get(model.sku)!
      if (!existing.has(model.sku) && authoredModels.has(ref.modelId)) {
        // Another SKU of this model already carries an authored row. A new
        // row here would share its model id and replace it in the console,
        // so leave the authored item as the model's single source of truth.
        continue
      }
      const item: PriceCatalogItem = existing.get(model.sku) ?? {
        sku: model.sku,
        modelId: ref.modelId,
        lists: {},
        billingCurrency: currencyOf(ref.billingCurrency ?? target, 'billingCurrency'),
      }
      const lists: Record<string, PriceList> = { ...item.lists }
      const hadBilling = lists[item.billingCurrency] !== undefined

      const declared = this.declaredSources.find(source => source.id === selected)
      const incoming: PriceList = {
        currency: authoring,
        rates: ratesOf(skuRate),
        origin: originOf(selected === 'seed' ? 'file' : declared?.kind ?? 'website'),
        sourceId: selected,
        ...(document.version === undefined ? {} : { version: document.version }),
        ...(document.digest === undefined ? {} : { digest: document.digest }),
        ...(document.fetchedAt === undefined ? {} : { fetchedAt: document.fetchedAt }),
        authored: { unit: 'per1m', currency: authoring },
      }
      const prior = lists[authoring]
      if (prior !== undefined && input.overwriteProtected !== true && (protectedOrigin(prior.origin) || prior.pinned === true)) {
        skippedPins += 1
      } else {
        lists[authoring] = incoming
      }

      let billing = item.billingCurrency
      if (!hadBilling && lists[billing] === undefined && lists[authoring] !== undefined) {
        // The one exception: a model that bills nothing adopts its first list.
        billing = authoring
        firstPrice.push(model.sku)
      }

      if (needsConversion) {
        const priorTarget = lists[target]
        // A calculated target is the one protected origin this gesture owns:
        // Sync + convert is the way to refresh a frozen derivation.
        // Manual, registry and pinned lists still need the overwrite flag.
        const targetProtected = priorTarget !== undefined
          && ((priorTarget.origin === 'manual' || priorTarget.origin === 'registry')
            || priorTarget.pinned === true)
        if (targetProtected && input.overwriteProtected !== true) {
          skippedPins += 1
        } else {
          const base = lists[authoring]
          if (base !== undefined && rate !== undefined && asOf !== undefined) {
            lists[target] = calculatedList(base, target, {
              rate,
              asOf,
              sourceId: selected,
              ...(document.digest === undefined ? {} : { digest: document.digest }),
            })
            converted += 1
            billing = target
          }
        }
      } else {
        kept += 1
      }
      existing.set(model.sku, { ...item, lists, billingCurrency: billing })
    }

    const items = [...existing.values()].sort((a, b) => a.sku.localeCompare(b.sku))
    const generation = draft?.generation ?? 0
    const nextDocument = {
      source: selected,
      generation,
      currency: target,
      currencies: settings.currencies,
      baseCurrency: settings.baseCurrency,
      ...(settings.exchange === undefined ? {} : { exchange: settings.exchange, asOf: settings.asOf }),
      items,
      author: actor,
      updatedAt: this.now().toISOString(),
    }
    await this.store.savePriceCatalogDraft(scope, nextDocument, generation, actor)
    return {
      items,
      generation,
      authoringCurrency: authoring,
      billingCurrency: target,
      firstPrice,
      kept,
      skippedPins,
      converted,
      unpriced,
      ...(rate === undefined ? {} : { rate, ...(asOf === undefined ? {} : { asOf }) }),
    }
  }
}

/** The seed's authoring currency, validated. */
function settingsCurrency(seed: PricingSettingsSeed): GatewayCurrency {
  return currencyOf(seed.currency, 'pricing.currency')
}

/** Whether a stored selection is just the config seed restated. */
function sameSeed(previous: string, seed: string): boolean {
  return previous === seed
}

/** Resolve one rate between two currencies through the base. */
function resolveRate(
  from: GatewayCurrency,
  to: GatewayCurrency,
  base: GatewayCurrency,
  exchange: number | undefined,
): number | undefined {
  if (from === to) return 1
  if (exchange === undefined || !Number.isFinite(exchange) || exchange <= 0) return undefined
  if (from === base && to !== base) return exchange
  if (to === base && from !== base) return 1 / exchange
  return undefined
}
