// SPDX-License-Identifier: Apache-2.0
/**
 * The `complete` phase pricing step (D32's precondition).
 *
 * The gateway produces two numbers: a self-counted token figure
 * is a **pre-flight estimate** and is never billed, while the provider's usage
 * block is the billing truth. This plugin prices only the second one — it reads
 * `request.usage`, which the HTTP layer sets from the provider's own block, and
 * does nothing when that block never arrived.
 *
 * The result is a {@link BillingFacts} fact on the request scope. The HTTP layer
 * merges it into the ledger record, so a row carries `costMicros` and the
 * `rateCardVersion` it was computed under, so a statement recomputed after a
 * price change reproduces the original figures.
 *
 * The SKU is built from the **served** model — the one the resolved route
 * dialled — never from the name the caller typed. A tier, a canonical id, or a
 * failover can all make the two differ, and pricing the requested name would
 * bill a model that never ran (D71, D73).
 *
 * **Fail-open by design**: an unpriced SKU must not fail the request. The
 * runtime records the degradation, the row simply has no cost, and the console
 * shows an unpriced request rather than a fabricated number. The
 * {@link BillingFacts} fact carries the reason, so the row can say *why* it has
 * no cost instead of looking like an omission.
 */

import { classesFromCanonical, counterfactualMicros, priceClasses, skuId } from '@aifudogs/gateway-accounting'
import type { PricingOverrides, RateCard } from '@aifudogs/gateway-accounting'
import { compressionFacts, definePlugin, setBillingFacts, setCompressionFacts } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, UnpricedBillingFacts } from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'

/**
 * The rate card in force for one SKU at one instant.
 *
 * A function rather than a card because the card is effective-dated: the same
 * SKU prices differently in a later period, and the catalog-backed source
 *  resolves a card per SKU.
 */
export type RateSource = (sku: string, at: Date) => RateCard | undefined

/** The options the pricing plugin takes. */
export interface PricingPluginOptions {
  /** The plugin name; defaults to `pricing.rate-card`. */
  readonly name?: string
  /** The card lookup. A SKU it cannot price is a degradation, not a failure. */
  readonly rateFor: RateSource
  /**
   * Which price authority supplied the card, recorded on the row (D-BILL-1).
   * A billing list's source id is a string; the three legacy values keep
   * their meaning.
   */
  readonly sourceFor?: (sku: string) => string | undefined
  /**
   * The SKU a request is billed as.
   *
   * Defaults to `skuId()` over the resolved route's provider and the **served**
   * model id — the model that actually ran is the one with a rate card, and
   * billing the requested name would price a model the gateway never dialled
   * (D71, D73). A request with no resolved route has nothing else to name, so
   * the requested id is the fallback.
   */
  readonly skuFor?: (request: GatewayRequest) => string
  /** The batch/contract/tenant multipliers. */
  readonly overrides?: PricingOverrides
  /** The clock, injected for tests. */
  readonly now?: () => Date
}

/**
 * The default SKU: the resolved provider and the served model.
 * @param request - the request.
 * @returns the SKU id.
 */
function defaultSku(request: GatewayRequest): string {
  return skuId({
    provider: request.route?.provider ?? 'unknown',
    model: request.route?.model ?? request.model,
  })
}

/**
 * Price every settled request at the `complete` phase.
 * @param options - the rate source and the SKU rule.
 * @returns the plugin.
 */
export function pricingPlugin(options: PricingPluginOptions): GatewayPlugin {
  const now = options.now ?? (() => new Date())
  const skuFor = options.skuFor ?? defaultSku
  return definePlugin({
    name: options.name ?? 'pricing.rate-card',
    phase: 'complete',
    onError: 'fail-open',
    apply(_ctx, hooks) {
      hooks.on('complete', (scope, request) => {
        // No provider usage block means the record is an estimate, and an estimate
        // is never priced into a charge.
        if (request.usage === undefined) return
        const sku = skuFor(request)
        const card = options.rateFor(sku, now())
        if (card === undefined) {
          // Fail open, but leave the reason on the fact: the row is unpriced
          // *because the served model has no card*, and falling back to the
          // requested model would silently charge a rate for a model the
          // gateway did not call. The throw is what the runtime records as a
          // visible degradation; the fact survives it.
          const served = request.route?.model ?? request.model
          const unpricedReason = served === request.model
            ? `no rate card prices SKU "${sku}"`
            : `no rate card prices the served model "${served}" (requested "${request.model}"; SKU "${sku}")`
          const facts: UnpricedBillingFacts = { skuId: sku, currency: 'USD', unpricedReason }
          setBillingFacts(scope, facts)
          throw new Error(unpricedReason)
        }
        const classes = classesFromCanonical(request.usage)
        const priced = priceClasses(classes, sku, card, options.overrides ?? {})
        // What the cache saved: the same cache-read/write tokens billed as
        // ordinary input. A card that charges the cache the input rate yields
        // zero, which is the honest reading, not a fabricated saving.
        const cacheSavings = counterfactualMicros(
          priced,
          classes,
          c => ({
            ...c,
            input: c.input + c.cacheRead + c.cacheWrite,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWriteTtls: [],
          }),
          sku,
          card,
          options.overrides ?? {},
        )
        // What the live-zone delta would have cost at this request's own rate
        // card: a priced counterfactual, explicitly an estimate, never billed.
        // `classes.input` is the provider-reported billed input class, so the
        // same tier boundaries and cache classes are respected as for the
        // real price. Absent when compression did not apply, no card priced
        // the row, or the delta was zero/negative (this block is after the
        // unpriced early-exit and only runs for a positive delta).
        const compression = compressionFacts(scope)
        const delta = compression?.applied === true ? compression.tokensBefore - compression.tokensAfter : 0
        if (delta > 0 && compression !== undefined) {
          const saved = counterfactualMicros(
            priced,
            classes,
            c => ({ ...c, input: c.input + delta }),
            sku,
            card,
            options.overrides ?? {},
          )
          setCompressionFacts(scope, { ...compression, estimatedSavedMicros: saved })
        }
        // `contract` is the final amount: the card applies base → cache class
        // → batch → contract discount → tenant override in that fixed order.
        const priceSource = options.sourceFor?.(sku)
        setBillingFacts(scope, {
          costMicros: priced.contract.micros,
          listMicros: priced.list.micros,
          effectiveMicros: priced.effective.micros,
          rateCardVersion: priced.rateCardVersion,
          skuId: priced.skuId,
          // The SKU's billing currency travels with the priced row, so a
          // CNY billing list records CNY amounts without a request-time FX.
          currency: priced.currency,
          serviceTier: options.overrides?.serviceTier ?? 'sync',
          ...(priceSource !== undefined ? { priceSource } : {}),
          ...(priced.tierFromInputTokens !== undefined
            ? { tierFromInputTokens: priced.tierFromInputTokens }
            : {}),
          ...(cacheSavings > 0 ? { cacheSavingsMicros: cacheSavings } : {}),
        })
      })
    },
  })
}
