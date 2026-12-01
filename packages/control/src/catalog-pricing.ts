// SPDX-License-Identifier: Apache-2.0
/**
 * The control-plane side of the pricing-unit boundary.
 *
 * The console shows and edits one unit — per 1M. A registry file may still be
 * authored per 1K, so this module normalizes every `/admin/catalog` model to
 * per-1M rates plus `authoredUnit`, and folds a per-1M publish back into the
 * form the operator wrote. The canonical rate is four decimals half-up; per-1K
 * wire rates carry at most seven decimals with trailing zeros trimmed.
 *
 * The arithmetic mirrors `@aifudogs/gateway-registry`'s `ratesOf`/`toAuthored`.
 * It is local because the control package's dependency graph deliberately does
 * not include the registry package; keep the two in step when either changes.
 */

/** The legacy field → per-1M field mapping, including the tier-only rates. */
const RATE_FIELDS = [
  ['cacheReadPer1k', 'cacheRead'],
  ['cacheWritePer1k', 'cacheWrite'],
  ['cacheWrite5mPer1k', 'cacheWrite5m'],
  ['cacheWrite30mPer1k', 'cacheWrite30m'],
  ['cacheWrite1hPer1k', 'cacheWrite1h'],
  ['cacheWrite12hPer1k', 'cacheWrite12h'],
  ['reasoningPer1k', 'reasoning'],
] as const

const LEGACY_KEYS = ['inputPer1k', 'outputPer1k', ...RATE_FIELDS.map(([legacy]) => legacy)]
const PER1M_KEYS = ['input', 'output', ...RATE_FIELDS.map(([, field]) => field)]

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

/**
 * Round half-up through a decimal string, never through binary multiplication.
 *
 * Mirrors `@aifudogs/gateway-registry`'s exported helper of the same name (the
 * control package's dependency graph deliberately excludes the registry), and
 * is exported so the equivalence tests pin the same decimals.
 */
export function roundDecimal(value: number, places: number): number {
  if (!Number.isFinite(value)) return value
  const negative = value < 0
  const { whole, fraction } = decimalDigits(Math.abs(value))
  const scale = 10n ** BigInt(places)
  let units = BigInt(whole) * scale + BigInt((fraction.slice(0, places) || '0').padEnd(places, '0'))
  const firstDropped = fraction.charCodeAt(places)
  if (!Number.isNaN(firstDropped) && firstDropped >= 53) units += 1n
  const digits = units.toString().padStart(places + 1, '0')
  const integer = digits.slice(0, digits.length - places) || '0'
  const decimals = places === 0 ? '' : `.${digits.slice(digits.length - places).replace(/0+$/, '')}`
  return Number(`${negative && units > 0n ? '-' : ''}${integer}${decimals}`)
}

/** Whether a block uses form B (`unit` + `rates`). */
function isRatesForm(block: Record<string, unknown>): boolean {
  return 'rates' in block && typeof block['rates'] === 'object' && block['rates'] !== null && !Array.isArray(block['rates'])
}

/** One authored rate → the canonical per-1M rate. */
function canonical(value: number, fromPer1k: boolean): number {
  return roundDecimal(fromPer1k ? value * 1000 : value, 4)
}

/**
 * Normalize one catalog model's pricing for the console.
 * @param value - the raw `pricing` block from the registry projection.
 * @returns per-1M rates with `authoredUnit`, or `undefined` when unpriced.
 */
export function normalizeCatalogPricing(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const block = value as Record<string, unknown>
  const formB = isRatesForm(block)
  const authoredUnit = formB && block['unit'] === 'per1m' ? 'per1m' : 'per1k'
  // Form B names its fields without a unit suffix even when `unit: per1k`;
  // the legacy form always carries the `*Per1k` suffix.
  const suffix = formB ? '' : 'Per1k'
  const fromPer1k = !formB || authoredUnit === 'per1k'
  const source = formB ? block['rates'] as Record<string, unknown> : block
  const result: Record<string, unknown> = {
    unit: 'per1m',
    authoredUnit,
  }
  for (const field of ['input', 'output'] as const) {
    const key = `${field}${suffix}`
    const rate = source[key]
    if (typeof rate === 'number' && Number.isFinite(rate)) result[field] = canonical(rate, fromPer1k)
  }
  for (const [legacy, field] of RATE_FIELDS) {
    const key = formB ? field : legacy
    const rate = source[key]
    if (typeof rate === 'number' && Number.isFinite(rate)) result[field] = canonical(rate, fromPer1k)
  }
  const tiers = source['tiers']
  if (Array.isArray(tiers)) {
    result.tiers = tiers.map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry
      const tier = entry as Record<string, unknown>
      const normalized: Record<string, unknown> = { fromInputTokens: tier['fromInputTokens'] }
      for (const field of ['input', 'output'] as const) {
        const key = `${field}${suffix}`
        const rate = tier[key]
        if (typeof rate === 'number' && Number.isFinite(rate)) normalized[field] = canonical(rate, fromPer1k)
      }
      for (const [legacy, field] of RATE_FIELDS) {
        const key = formB ? field : legacy
        const rate = tier[key]
        if (typeof rate === 'number' && Number.isFinite(rate)) normalized[field] = canonical(rate, fromPer1k)
      }
      return normalized
    })
  }
  if (typeof block['currency'] === 'string') result.currency = block['currency']
  if (typeof block['billingCurrency'] === 'string') result.billingCurrency = block['billingCurrency']
  return result
}

/**
 * Fold a console edit (per-1M) back into the authored registry form.
 *
 * Legacy files keep the `*Per1k` fields; a file authored in form B keeps
 * `unit` + `rates`. The four stored per-1M decimals survive exactly.
 * @param value - the pricing block a publish sent.
 * @returns the block to store in the signed registry generation.
 */
export function registryPricingFromConsole(value: unknown): Record<string, unknown> {
  const block = (value ?? {}) as Record<string, unknown>
  if (isRatesForm(block)) return block
  const authoredUnit = block['authoredUnit'] === 'per1m' ? 'per1m' : 'per1k'
  const source: Record<string, unknown> = {}
  for (const field of PER1M_KEYS) {
    const rate = block[field]
    if (typeof rate !== 'number' || !Number.isFinite(rate)) continue
    source[field] = rate
  }
  if (Object.keys(source).length === 0) return block
  /** Re-key one per-1M rate set into the authored form's field names. */
  const fold = (from: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const field of ['input', 'output'] as const) {
      const rate = from[field]
      if (typeof rate !== 'number') continue
      if (authoredUnit === 'per1m') out[field] = rate
      else out[`${field}Per1k`] = roundDecimal(rate / 1000, 7)
    }
    for (const [key, field] of RATE_FIELDS) {
      const rate = from[field]
      if (typeof rate !== 'number') continue
      if (authoredUnit === 'per1m') out[field] = rate
      else out[key] = roundDecimal(rate / 1000, 7)
    }
    return out
  }
  const folded = fold(source)
  if (Array.isArray(block['tiers'])) {
    folded.tiers = block['tiers'].map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry
      const tier = entry as Record<string, unknown>
      return { fromInputTokens: tier['fromInputTokens'], ...fold(tier) }
    })
  }
  if (authoredUnit === 'per1m') {
    return {
      unit: 'per1m',
      rates: folded,
      ...(typeof block['currency'] === 'string' ? { currency: block['currency'] } : {}),
      ...(typeof block['billingCurrency'] === 'string' ? { billingCurrency: block['billingCurrency'] } : {}),
    }
  }
  return {
    ...folded,
    ...(typeof block['currency'] === 'string' ? { currency: block['currency'] } : {}),
    ...(typeof block['billingCurrency'] === 'string' ? { billingCurrency: block['billingCurrency'] } : {}),
  }
}

/** The keys a publish may carry in a pricing block, including the normalized view. */
export const PUBLISH_PRICING_KEYS = [
  ...LEGACY_KEYS, ...PER1M_KEYS, 'tiers', 'unit', 'rates',
  'authoredUnit', 'currency', 'billingCurrency',
] as const
