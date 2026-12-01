// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-accounting` — usage, cost, and the ledger.
 *
 * | Concern | Module |
 * |---|---|
 * | Provider usage normalization | {@link usage.ts} |
 * | Effective-dated rate cards and multipliers | {@link rate-card.ts} |
 * | The billability guard | {@link cost.ts} |
 * | The append-only ledger | {@link ledger.ts} |
 * | The buffered async writer | {@link writer.ts} |
 * | The `@pydantic/genai-prices` catalog | {@link catalog.ts} |
 */

export {
  canonicalFromClasses,
  classesFromCanonical,
  estimateTextTokens,
  normalizeUsage,
  validateUsageShape,
} from './usage.ts'
export type { ProviderUsageShape, UsageClasses, UsageShapeReport } from './usage.ts'

export {
  addMoney,
  convert,
  CURRENCY_SYMBOLS,
  currencySymbolOf,
  formatMoney,
  money,
  multiplyMoney,
  priceTokens,
  sumIn,
  zero,
  ZERO,
  ZERO_USD,
} from './money.ts'
export type { CurrencyMicros, FxRates, GatewayCurrency, Money, MoneyLike } from './money.ts'

export { priceClasses, selectRateCard, selectSkuTier, skuId } from './rate-card.ts'
export type { PricedUsage, PricingOverrides, RateCard, ServiceTier, SkuRate, SkuTier } from './rate-card.ts'

export { costOf, counterfactualMicros, isPriced, priceBillable, priceRequestUsage } from './cost.ts'
export type { CostTriple, PricedRow } from './cost.ts'

export { assertLedgerRecord, JsonlLedger, SqliteLedger } from './ledger.ts'
export type { LedgerBilling, LedgerRecord, UsageLedger } from './ledger.ts'

export { RetryingQueue } from './queue.ts'
export type { DropPolicy, FlushMode, RetryingQueueOptions } from './queue.ts'


export { LedgerWriter } from './writer.ts'
export { UsageShipper } from './shipper.ts'
export type { UsageShipSender, UsageShipperOptions } from './shipper.ts'
export type { LedgerWriterOptions } from './writer.ts'


export {
  asGatewayCurrency,
  calculatedList,
  loadPriceCatalog,
  loadRegistryPriceCatalog,
  PRICE_CATALOG_SOURCE,
  roundRate,
} from './catalog.ts'
export type {
  CatalogModel,
  CatalogSkip,
  LoadPriceCatalogOptions,
  PriceCatalog,
  PriceCatalogItem,
  PriceList,
  PriceRateField,
  PriceRates,
} from './catalog.ts'
export {
  CatalogPriceSource,
  FilePriceCatalogCache,
  digestOfBytes,
  normalisePin,
  pinnedRefOf,
  priceSourceVersionOf,
  PRICE_SOURCE_KINDS,
} from './catalog-source.ts'
export type {
  CatalogFetch,
  CatalogFetchResponse,
  CatalogPriceSourceOptions,
  CatalogPriceStatus,
  CatalogSnapshot,
  PriceCatalogCache,
  PriceSourceKind,
  PriceSourceState,
} from './catalog-source.ts'

export {
  DEFAULT_TIMEOUT_MS,
  digestOf,
  GENAI_PRICES_FORMAT,
  GENAI_PRICES_LOADER_ID,
  genaiPricesLoader,
  isKnownPriceSourceLoader,
  knownPriceSourceLoaders,
  priceSourceLoader,
  readPriceDocumentFile,
  readPriceDocumentWebsite,
  REGISTRY_FORMAT,
  REGISTRY_LOADER_ID,
  registryLoader,
  suggestedFileName,
  unwrapGenaiPricesDocument,
} from './sources/index.ts'
export type {
  GenaiPricesDocument,
  LoadedDocument,
  ParsedPriceDocument,
  ParsePriceDocumentOptions,
  PriceSourceLoader,
  ReadFileOptions,
  ReadWebsiteOptions,
  SourceTransport,
} from './sources/index.ts'
