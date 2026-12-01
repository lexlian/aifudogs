// SPDX-License-Identifier: Apache-2.0
/**
 * The price authority of a model (D-BILL-1).
 *
 * One rule, two consumers: the bundle validator refuses a descriptor whose
 * `priceSource` contradicts its `pricing` block, and the composition root asks
 * which authority actually prices a served SKU. Neither re-derives the
 * fallback, so a model that validates is a model that prices.
 */

/** Which price authority prices a model. */
export type PriceAuthority = 'catalog' | 'registry' | 'auto'

/**
 * The authority a descriptor declares.
 *
 * A descriptor that carries a manual price but no explicit source keeps the
 * pre-D-BILL behaviour — try the catalog, then that price — which is why the
 * fallback is `auto` and not `registry`.
 * @param model - the descriptor (a `ModelDescriptor` from this package).
 * @returns the authority.
 */
export function priceAuthorityOf(model: {
  readonly priceSource?: PriceAuthority
  readonly pricing?: unknown
}): PriceAuthority {
  return model.priceSource ?? (model.pricing !== undefined ? 'auto' : 'catalog')
}
