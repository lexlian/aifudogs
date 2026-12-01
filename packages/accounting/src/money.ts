// SPDX-License-Identifier: Apache-2.0
/**
 * Money in integer micros of the amount's currency.
 *
 * A 0.5 % invoice-reconciliation target is incompatible with binary floating
 * point. Every internal amount is an integer number of micros of its own
 * currency (1 unit = 1,000,000 micros); formatting is the only place a decimal
 * appears. A rate quoted "per 1M" is micros per token in *any* currency, which
 * is what lets a ledger go multi-currency without a new rounding scheme.
 *
 * `convert()` is the only FX operation. `sumIn()` is the only aggregator: group
 * by currency, sum each group exactly, convert each group total **once**, then
 * add the converted amounts. A row without a currency reads as USD, so
 * every ledger row written before this change keeps its meaning.
 */

/** An amount of money, tagged with the currency its micros are measured in. */
export interface Money {
  /** Integer micros of {@link Money.currency}. */
  readonly micros: number
  /** The currency these micros are denominated in. */
  readonly currency: GatewayCurrency
}

/**
 * A readable amount. The currency is optional so a historical JSON row and a
 * caller that only knows the micros can still be formatted (as USD).
 */
export interface MoneyLike {
  /** Integer micros. */
  readonly micros: number
  /** The currency, when the caller knows it. */
  readonly currency?: GatewayCurrency
}

/** Zero US dollars. */
export const ZERO_USD: Money = Object.freeze({ micros: 0, currency: 'USD' })

/**
 * Zero US dollars.
 * @deprecated Use {@link ZERO_USD}, or `zero(currency)` for another currency.
 */
export const ZERO: Money = ZERO_USD

/**
 * Zero in a given currency.
 * @param currency - the currency; defaults to USD.
 * @returns the zero amount.
 */
export function zero(currency: GatewayCurrency = 'USD'): Money {
  return { micros: 0, currency }
}

/**
 * Build an amount from micros.
 * @param micros - the integer micros.
 * @param currency - the currency; defaults to USD for legacy callers.
 * @returns the amount.
 */
export function money(micros: number, currency: GatewayCurrency = 'USD'): Money {
  if (!Number.isSafeInteger(micros)) throw new Error(`money must be an integer number of micros, got ${micros}`)
  return { micros, currency }
}

/**
 * Add two amounts, refusing to mix currencies.
 * @param left - the first.
 * @param right - the second.
 * @returns the sum, in the shared currency.
 * @throws {Error} when the currencies differ.
 */
export function addMoney(left: Money, right: Money): Money {
  if (left.currency !== right.currency) {
    throw new Error(`cannot add ${right.currency} money to ${left.currency} money; convert first`)
  }
  return { micros: left.micros + right.micros, currency: left.currency }
}

/**
 * Multiply an amount by a non-negative factor, rounding half away from zero.
 * The currency is carried through unchanged: multiplication is not FX.
 * @param amount - the amount.
 * @param factor - the factor.
 * @returns the product.
 */
export function multiplyMoney(amount: Money, factor: number): Money {
  if (!Number.isFinite(factor) || factor < 0) throw new Error(`a money factor must be non-negative, got ${factor}`)
  return { micros: Math.round(amount.micros * factor), currency: amount.currency }
}

/** The ISO 4217 currency codes the gateway can display (no FX conversion). */
export type GatewayCurrency = 'USD' | 'CNY'

/**
 * The symbol shown for each gateway currency — the one serializable currency
 * contract. The control plane sends this map's value as the console's
 * `currencySymbol`; no consumer may re-derive the glyph from the code.
 */
export const CURRENCY_SYMBOLS: Readonly<Record<GatewayCurrency, string>> = Object.freeze({
  USD: '$',
  CNY: '¥',
})

/**
 * The one typed read of the currency contract.
 * @param currency - the ISO code.
 * @returns the canonical display symbol.
 */
export function currencySymbolOf(currency: GatewayCurrency): string {
  return CURRENCY_SYMBOLS[currency]
}

/**
 * The FX snapshot carried by a frozen report: quote units per 1 USD, by
 * currency, with the effective date. One number per currency is stored; the
 * inverse is computed by {@link convert}, so the two can never disagree.
 */
export interface FxRates {
  /** Quote units per 1 USD (e.g. `CNY: 6.7` means 1 USD = 6.7 CNY). */
  readonly rates: Readonly<Partial<Record<GatewayCurrency, number>>>
  /** The effective date (`YYYY-MM-DD`). */
  readonly asOf: string
}

/** Round to an integer micro, half away from zero. */
function roundMicros(value: number): number {
  if (!Number.isFinite(value)) throw new Error(`a converted amount must be finite, got ${value}`)
  return Math.sign(value) * Math.floor(Math.abs(value) + 0.5)
}

/**
 * The only FX operation. A `rate` of 6.7 means "1 USD = 6.7 CNY"; the inverse
 * (CNY → USD) is derived here, never stored a second time. Conversion rounds
 * half-up at the micro. Same-currency conversions are exact no-ops.
 * @param amount - the amount to convert.
 * @param target - the currency to convert into.
 * @param rate - quote units per 1 USD for the non-USD currency involved.
 * @returns the amount in the target currency.
 * @throws {Error} when a cross-currency conversion has no positive rate.
 */
export function convert(amount: Money, target: GatewayCurrency, rate: number): Money {
  if (amount.currency === target) return { micros: amount.micros, currency: target }
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`a cross-currency conversion needs a positive rate, got ${rate}`)
  const from = amount.currency === 'USD' ? 1 : rate
  const to = target === 'USD' ? 1 : rate
  return { micros: roundMicros((amount.micros / from) * to), currency: target }
}

/** One integer-micros amount a {@link sumIn} call aggregates. */
export interface CurrencyMicros {
  /** Integer micros in {@link CurrencyMicros.currency}, defaulting to USD. */
  readonly micros: number
  /** The row's currency; absent on a historical row means USD. */
  readonly currency?: GatewayCurrency
}

/**
 * Sum mixed-currency rows into one currency, with exactly one rounding per
 * currency. The order is load-bearing: group, sum each group as integers,
 * convert each group total once, then add the converted totals.
 * @param rows - the amounts; a missing currency reads as USD.
 * @param target - the reporting currency.
 * @param rate - quote units per 1 USD for the non-USD currency involved.
 * @returns the total in the target currency.
 */
export function sumIn(rows: readonly CurrencyMicros[], target: GatewayCurrency, rate: number): Money {
  const groups = new Map<GatewayCurrency, number>()
  for (const row of rows) {
    const currency = row.currency ?? 'USD'
    groups.set(currency, (groups.get(currency) ?? 0) + row.micros)
  }
  let total = zero(target)
  for (const [currency, micros] of groups) {
    total = addMoney(total, convert(money(micros, currency), target, rate))
  }
  return total
}

/**
 * Format an amount at six decimal places by default — the micro unit.
 *
 * This is the one integer-to-decimal conversion in the component. `places`
 * exists so the FOCUS export (six places, no symbol) and the CLI's readings
 * render the same number with the same arithmetic instead of each dividing by
 * a million; `places` below six truncates rather than rounds, which is what the
 * FOCUS column always did. The symbol comes from the amount (or an explicit
 * option), never from the locale.
 * @param amount - the amount.
 * @param options - an explicit currency (symbol from `CURRENCY_SYMBOLS`), a
 * symbol override (FOCUS passes `''` for none), and the decimal places (default 6, max 6).
 * @returns the display string.
 */
export function formatMoney(
  amount: MoneyLike,
  options: { readonly symbol?: string; readonly currency?: GatewayCurrency; readonly places?: number } = {},
): string {
  const symbol = options.symbol ?? currencySymbolOf(options.currency ?? amount.currency ?? 'USD')
  const places = options.places ?? 6
  if (!Number.isInteger(places) || places < 0 || places > 6) {
    throw new Error(`money has six decimal places at most, got ${places}`)
  }
  const sign = amount.micros < 0 ? '-' : ''
  const scale = 10 ** (6 - places)
  const absolute = Math.floor(Math.abs(amount.micros) / scale)
  const unit = 10 ** places
  const whole = Math.floor(absolute / unit)
  if (places === 0) return `${sign}${symbol}${whole}`
  const fraction = String(absolute % unit).padStart(places, '0')
  return `${sign}${symbol}${whole}.${fraction}`
}

/**
 * The price of one token class, in micros of the rate's own currency. A rate
 * quoted per 1,000,000 tokens is exactly micros per token in any currency, so
 * the arithmetic stays integral and currency-agnostic.
 * @param tokens - the token count.
 * @param ratePer1M - the rate per million tokens, in the same currency.
 * @param currency - the currency of the rate; defaults to USD.
 * @returns the amount.
 */
export function priceTokens(tokens: number, ratePer1M: number, currency: GatewayCurrency = 'USD'): Money {
  return money(Math.round(tokens * ratePer1M), currency)
}
