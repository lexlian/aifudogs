// SPDX-License-Identifier: Apache-2.0
/**
 * The one place a registry pricing block's unit is interpreted.
 *
 * `registry.yaml` may author a price per 1K with the legacy `*Per1k` fields or
 * per 1K / 1M with `unit` + unit-free `rates`. Everything downstream reads the
 * per-1K shape returned by {@link ratesOf}; nothing else inspects a raw
 * `model.pricing`. `toAuthored()` is the inverse used when a per-1M edit has to
 * go back into the file the operator wrote.
 */

import type {
  AuthoredForm,
  AuthoredModelPricing,
  ModelPricingRatesTier,
  ModelPricingTier,
  Per1kRates,
  PricingUnit,
  RatesModelPricing,
} from './index.ts'

/** Legacy field → form-B field. `input`/`output` are handled separately. */
const RATE_FIELDS = [
  ['cacheReadPer1k', 'cacheRead'],
  ['cacheWritePer1k', 'cacheWrite'],
  ['cacheWrite5mPer1k', 'cacheWrite5m'],
  ['cacheWrite30mPer1k', 'cacheWrite30m'],
  ['cacheWrite1hPer1k', 'cacheWrite1h'],
  ['cacheWrite12hPer1k', 'cacheWrite12h'],
  ['reasoningPer1k', 'reasoning'],
] as const

/** Every legacy rate key, used to detect a mixed block. */
const LEGACY_KEYS = [
  'inputPer1k', 'outputPer1k',
  'cacheReadPer1k', 'cacheWritePer1k', 'cacheWrite5mPer1k', 'cacheWrite30mPer1k',
  'cacheWrite1hPer1k', 'cacheWrite12hPer1k', 'reasoningPer1k',
] as const

/** Whether a value is one of the currency codes a pricing block may label. */
export function isRegistryCurrency(value: unknown): value is 'USD' | 'CNY' {
  return value === 'USD' || value === 'CNY'
}

/**
 * The digits a number was written with, from its shortest round-trip string,
 * expanded out of exponent form.
 *
 * `toFixed(24)` would expose the binary double instead — `5e-8` expands to
 * `0.000000049999999999999998` — so an authored decimal half would look like a
 * miss. The shortest round-trip string keeps `0.00000005` as `5e-8`.
 */
function decimalDigits(value: number): { whole: string, fraction: string } {
  const [mantissa = '0', exponentText] = value.toString().split('e')
  const [leading = '0', trailing = ''] = mantissa.split('.')
  const digits = leading + trailing
  const point = leading.length + Number(exponentText ?? 0)
  if (point <= 0) return { whole: '0', fraction: `${'0'.repeat(-point)}${digits}` }
  if (point >= digits.length) return { whole: `${digits}${'0'.repeat(point - digits.length)}`, fraction: '' }
  return { whole: digits.slice(0, point), fraction: digits.slice(point) }
}

/** Round half-up through a decimal string, never through binary multiplication. */
export function roundDecimal(value: number, places: number): number {
  if (!Number.isFinite(value)) return value
  const negative = value < 0
  const { whole, fraction } = decimalDigits(Math.abs(value))
  const scale = 10n ** BigInt(places)
  let units = BigInt(whole) * scale + BigInt((fraction.slice(0, places) || '0').padEnd(places, '0'))
  const firstDropped = fraction.charCodeAt(places)
  if (!Number.isNaN(firstDropped) && firstDropped >= 53 /* '5' */) units += 1n
  const digits = units.toString().padStart(places + 1, '0')
  const integer = digits.slice(0, digits.length - places) || '0'
  const decimals = places === 0 ? '' : `.${digits.slice(digits.length - places).replace(/0+$/, '')}`
  return Number(`${negative && units > 0n ? '-' : ''}${integer}${decimals}`)
}

/** Per-1M → per-1K: four stored decimals survive as at most seven. */
function per1k(value: number): number {
  return roundDecimal(value / 1000, 7)
}

/** Per-1K → per-1M: the canonical list rate has four decimals. */
function per1m(value: number): number {
  return roundDecimal(value * 1000, 4)
}

/** Convert one authored rate into the canonical legacy (per-1K) shape. */
function rateOf(value: number, unit: PricingUnit): number {
  return unit === 'per1m' ? per1k(value) : roundDecimal(value, 7)
}

/** Whether the block uses the `unit` + `rates` form. */
function isRatesForm(pricing: AuthoredModelPricing): pricing is RatesModelPricing {
  return 'rates' in pricing && typeof pricing.rates === 'object' && pricing.rates !== null
}

/** Normalize a legacy block to the same canonical per-1K shape. */
function legacyRatesOf(pricing: Exclude<AuthoredModelPricing, RatesModelPricing>): Per1kRates {
  const result: Record<string, unknown> = {
    ...(pricing.inputPer1k === undefined ? {} : { inputPer1k: roundDecimal(pricing.inputPer1k, 7) }),
    ...(pricing.outputPer1k === undefined ? {} : { outputPer1k: roundDecimal(pricing.outputPer1k, 7) }),
  }
  for (const [key] of RATE_FIELDS) {
    const value = pricing[key]
    if (value !== undefined) result[key] = roundDecimal(value, 7)
  }
  if (pricing.tiers !== undefined) {
    result.tiers = pricing.tiers.map((tier: ModelPricingTier) => {
      const normalized: Record<string, unknown> = {
        fromInputTokens: tier.fromInputTokens,
        inputPer1k: roundDecimal(tier.inputPer1k, 7),
        outputPer1k: roundDecimal(tier.outputPer1k, 7),
      }
      for (const [key] of RATE_FIELDS) {
        const value = tier[key]
        if (value !== undefined) normalized[key] = roundDecimal(value, 7)
      }
      return normalized
    })
  }
  if (pricing.currency !== undefined) result.currency = pricing.currency
  if (pricing.billingCurrency !== undefined) result.billingCurrency = pricing.billingCurrency
  return result as unknown as Per1kRates
}

/**
 * Read any authored form as per-1K rates, so the advisor, the CLI price
 * snapshot and the validators keep their existing arithmetic.
 * @param pricing - one model's authored pricing block.
 * @returns the canonical per-1K shape, with absent options still absent.
 */
export function ratesOf(pricing: AuthoredModelPricing): Per1kRates {
  if (!isRatesForm(pricing)) return legacyRatesOf(pricing)
  const { unit, rates } = pricing
  const result: Record<string, unknown> = {
    inputPer1k: rateOf(rates.input, unit),
    outputPer1k: rateOf(rates.output, unit),
  }
  for (const [legacy, field] of RATE_FIELDS) {
    const value = rates[field]
    if (value !== undefined) result[legacy] = rateOf(value, unit)
  }
  if (rates.tiers !== undefined) {
    result.tiers = rates.tiers.map((tier: ModelPricingRatesTier) => {
      const normalized: Record<string, unknown> = {
        fromInputTokens: tier.fromInputTokens,
        inputPer1k: rateOf(tier.input, unit),
        outputPer1k: rateOf(tier.output, unit),
      }
      for (const [legacy, field] of RATE_FIELDS) {
        const value = tier[field]
        if (value !== undefined) normalized[legacy] = rateOf(value, unit)
      }
      return normalized
    })
  }
  if (pricing.currency !== undefined) result.currency = pricing.currency
  if (pricing.billingCurrency !== undefined) result.billingCurrency = pricing.billingCurrency
  return result as unknown as Per1kRates
}

/** Whether two optional rates agree; absent on both sides is agreement. */
function sameRate(left: number | undefined, right: number | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return roundDecimal(left, 7) === roundDecimal(right, 7)
}

/** Whether two per-1K rate sets express the same four-decimal per-1M price. */
function sameRates(left: Per1kRates, right: Per1kRates): boolean {
  const keys = ['inputPer1k', 'outputPer1k', ...RATE_FIELDS.map(([key]) => key)] as const
  for (const key of keys) {
    if (!sameRate(left[key], right[key])) return false
  }
  const leftTiers = left.tiers ?? []
  const rightTiers = right.tiers ?? []
  if (leftTiers.length !== rightTiers.length) return false
  return leftTiers.every((tier, index) => {
    const other = rightTiers[index]!
    if (tier.fromInputTokens !== other.fromInputTokens) return false
    return keys.every(key => sameRate(tier[key], other[key]))
  })
}

/**
 * Write per-1K rates back into the operator's authored form.
 *
 * The legacy form emits `per1m / 1000` with at most seven decimals, trailing
 * zeros trimmed, so it never gains float dust. When the original block is
 * passed and still expresses the same price, it is returned untouched — that
 * is what keeps an unedited `registry.yaml` byte-identical.
 * @param pricing - canonical per-1K rates.
 * @param form - which form to write; defaults to the legacy per-1K form.
 * @param original - the block the operator authored, when known.
 */
export function toAuthored(
  pricing: Per1kRates,
  form: AuthoredForm = 'per1k',
  original?: AuthoredModelPricing,
): AuthoredModelPricing {
  if (original !== undefined && sameRates(ratesOf(original), pricing)) return original
  const currency = original?.currency ?? pricing.currency
  const billingCurrency = original?.billingCurrency ?? pricing.billingCurrency
  const carry = {
    ...(currency !== undefined ? { currency } : {}),
    ...(billingCurrency !== undefined ? { billingCurrency } : {}),
  }
  if (form === 'per1k') {
    const legacy: Record<string, unknown> = {
      ...(pricing.inputPer1k === undefined ? {} : { inputPer1k: roundDecimal(pricing.inputPer1k, 7) }),
      ...(pricing.outputPer1k === undefined ? {} : { outputPer1k: roundDecimal(pricing.outputPer1k, 7) }),
    }
    for (const [key] of RATE_FIELDS) {
      const value = pricing[key]
      if (value !== undefined) legacy[key] = roundDecimal(value, 7)
    }
    if (pricing.tiers !== undefined) {
      legacy.tiers = pricing.tiers.map(tier => {
        const entry: Record<string, unknown> = {
          fromInputTokens: tier.fromInputTokens,
          inputPer1k: roundDecimal(tier.inputPer1k, 7),
          outputPer1k: roundDecimal(tier.outputPer1k, 7),
        }
        for (const [key] of RATE_FIELDS) {
          const value = tier[key]
          if (value !== undefined) entry[key] = roundDecimal(value, 7)
        }
        return entry
      })
    }
    return { ...legacy, ...carry } as unknown as AuthoredModelPricing
  }
  const unit: PricingUnit = form === 'per1m' ? 'per1m' : 'per1k'
  const factor = (value: number): number => unit === 'per1m' ? per1m(value) : roundDecimal(value, 7)
  const rates: Record<string, unknown> = {
    ...(pricing.inputPer1k === undefined ? {} : { input: factor(pricing.inputPer1k) }),
    ...(pricing.outputPer1k === undefined ? {} : { output: factor(pricing.outputPer1k) }),
  }
  for (const [legacy, field] of RATE_FIELDS) {
    const value = pricing[legacy]
    if (value !== undefined) rates[field] = factor(value)
  }
  if (pricing.tiers !== undefined) {
    rates.tiers = pricing.tiers.map(tier => {
      const entry: Record<string, unknown> = {
        fromInputTokens: tier.fromInputTokens,
        input: factor(tier.inputPer1k),
        output: factor(tier.outputPer1k),
      }
      for (const [legacy, field] of RATE_FIELDS) {
        const value = tier[legacy]
        if (value !== undefined) entry[field] = factor(value)
      }
      return entry
    })
  }
  return { unit, rates: rates as unknown as RatesModelPricing['rates'], ...carry } as AuthoredModelPricing
}

/** A finite, non-negative rate. */
function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Refuse a pricing block that mixes the two authored forms, declares one half
 * of form B, or carries an invalid rate. Form A's richer validation stays with
 * the registry bundle so its existing diagnostics do not change.
 * @param value - the raw pricing block.
 * @param label - the prefix used in the problem, e.g. `the model "m" pricing`.
 * @returns the problem, or `undefined` when the block is well formed.
 */
export function pricingFormProblem(value: unknown, label = 'pricing'): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `${label} must be an object`
  }
  const block = value as Record<string, unknown>
  const legacy = LEGACY_KEYS.filter(key => key in block)
  const hasRates = 'rates' in block
  if ((hasRates || 'unit' in block) && legacy.length > 0) {
    return `${label} mixes form A ("${legacy[0]}" and its siblings) with form B ("unit" + "rates"); author only one form`
  }
  if (hasRates !== ('unit' in block)) {
    return `${label} declares "unit" and "rates" together or not at all`
  }
  if (!hasRates) return undefined
  if (block['unit'] !== 'per1k' && block['unit'] !== 'per1m') {
    return `${label}.unit must be "per1k" or "per1m"`
  }
  if (typeof block['rates'] !== 'object' || block['rates'] === null || Array.isArray(block['rates'])) {
    return `${label}.rates must be an object`
  }
  const rates = block['rates'] as Record<string, unknown>
  for (const field of ['input', 'output', ...RATE_FIELDS.map(([, name]) => name)] as const) {
    if (rates[field] !== undefined && !isRate(rates[field])) return `${label}.rates.${field} must be a non-negative finite number`
  }
  for (const field of ['input', 'output'] as const) {
    if (!isRate(rates[field])) return `${label}.rates.${field} must be a non-negative finite number`
  }
  if (rates['tiers'] !== undefined) {
    if (!Array.isArray(rates['tiers'])) return `${label}.rates.tiers must be a list`
    for (const [index, tier] of rates['tiers'].entries()) {
      if (typeof tier !== 'object' || tier === null || Array.isArray(tier)) return `${label}.rates.tiers[${index}] must be an object`
      const entry = tier as Record<string, unknown>
      if (!isRate(entry['fromInputTokens']) || !isRate(entry['input']) || !isRate(entry['output'])) {
        return `${label}.rates.tiers[${index}] needs fromInputTokens, input and output rates`
      }
      for (const [, field] of RATE_FIELDS) {
        if (entry[field] !== undefined && !isRate(entry[field])) return `${label}.rates.tiers[${index}].${field} must be a non-negative finite number`
      }
    }
  }
  return undefined
}

/**
 * Parse a raw pricing block after {@link pricingFormProblem} has accepted it.
 * Throws the same diagnostic the validator reports, so a future loader can
 * call one function instead of repeating the form checks.
 */
export function parseModelPricing(value: unknown, label = 'pricing'): AuthoredModelPricing {
  const problem = pricingFormProblem(value, label)
  if (problem !== undefined) throw new Error(problem)
  const pricing = value as AuthoredModelPricing
  if (isRatesForm(pricing)) return pricing
  for (const key of LEGACY_KEYS) {
    const rate = pricing[key]
    if (rate !== undefined && !isRate(rate)) throw new Error(`${label}.${key} must be a non-negative finite number`)
  }
  for (const [index, tier] of (pricing.tiers ?? []).entries()) {
    if (!isRate(tier.fromInputTokens) || !isRate(tier.inputPer1k) || !isRate(tier.outputPer1k)) {
      throw new Error(`${label}.tiers[${index}] needs fromInputTokens, inputPer1k and outputPer1k rates`)
    }
  }
  return pricing
}
