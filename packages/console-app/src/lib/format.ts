/* SPDX-License-Identifier: Apache-2.0 */
import { translate } from './translate.ts'

/**
 * Formatting. Money is integer micro-USD end to end; it is never summed as a
 * float. A timestamp is shown only when the endpoint supplied one.
 */

/**
 * The gateway's resolved presentation locale. The control plane
 * is the authority; the console only renders with it. Before settings load the
 * built-in defaults keep first paint stable; no glyph is guessed locally — the
 * currency code is shown until the control plane's symbol arrives.
 */
export interface ConsoleLocale {
  /** IANA zone used by {@link when}; the raw ISO slice is used when absent. */
  readonly timezone?: string
  /** ISO 4217 display unit; amounts stay integer micro-USD (no FX conversion). */
  readonly currency?: 'USD' | 'CNY'
  /** The symbol prefixed to rendered amounts, as sent by the control plane. */
  readonly currencySymbol?: string
}

let activeLocale: ConsoleLocale = {}

/** Apply the resolved gateway locale to all console formatting. */
export function configureLocale(locale: ConsoleLocale = {}): void {
  activeLocale = locale
}

/** Restore the built-in defaults (unit tests and a lost session). */
export function resetLocale(): void {
  activeLocale = {}
}

/**
 * The symbol for the configured display currency.
 *
 * Column headings that name a unit cannot call `usd()` (there is no amount to
 * format), so they read the symbol here. The control plane is the only source
 * of a glyph: before settings load there is no authoritative symbol, so the
 * currency CODE is shown (`USD`/`CNY`) — never a guessed glyph that could
 * disagree with what the Settings screen reads from the same payload.
 * @returns the server-provided symbol, or the currency code before it loads.
 */
export function currencySymbol(): string {
  return activeLocale.currencySymbol ?? activeLocale.currency ?? 'USD'
}

/**
 * Format micro-USD as dollars.
 *
 * The console's only micro-to-decimal conversion: the browser cannot
 * import `@aifudogs/gateway-accounting`, so this is the one deliberate copy,
 * and every screen renders money through it rather than dividing inline.
 * @param micros - integer micro-USD.
 * @param places - decimal places; defaults to 2.
 * @returns the display string, with grouping and a currency symbol.
 */
export function usd(micros: number, places = 2): string {
  return `${currencySymbol()}${(micros / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places })}`
}

/** Format micro-USD as dollars, at the ledger's cent precision. */
export function money(micros: number): string {
  return usd(micros, 2)
}

/** Format an integer with grouping. */
export function num(value: number): string {
  return value.toLocaleString('en-US')
}

/** Format a byte count as a readable storage size. */
export function bytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`
  return `${(value / 1024 ** 3).toFixed(1)} GB`
}

/** Format a per-million rate in the configured display unit. */
export function usdPerMillion(value: number): string {
  return `${currencySymbol()}${value.toFixed(2)}`
}

/**
 * A pinned model address: `<provider>/<model>`.
 *
 * The only model address the console composes. A virtual model is its own
 * address, and `<virtual_model>/<model>` is not an address, so no caller
 * may build one by joining a virtual-model id to a model id.
 * @param provider - the provider id.
 * @param model - the gateway-local model id.
 * @returns the pinned address.
 */
export function modelAddress(provider: string, model: string): string {
  return `${provider}/${model}`
}

/** Format a fraction as a percentage. */
export function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

/**
 * A 1 KiB-safe ISO timestamp, or an em dash when absent.
 *
 * The default is minute precision (`2026-11-18 09:00`); `second` keeps the
 * full second (`2026-11-18 09:00:00`) for the plugin inventory's reported-at
 * readout. Both precisions share this one formatter and the one absence rule,
 * so no screen hand-rolls `slice(...).replace('T', ' ')` again.
 *
 * With no gateway timezone configured the ISO string is sliced as before, so
 * every existing screen and test keeps its exact output. Once `configureLocale`
 * supplies an IANA zone, the instant is rendered in that zone through
 * `Intl.DateTimeFormat`, still producing `YYYY-MM-DD HH:mm[:ss]`.
 */
export function when(iso: string | undefined | null, precision: 'minute' | 'second' = 'minute'): string {
  if (iso === undefined || iso === null || iso.length === 0) return '—'
  const width = precision === 'second' ? 19 : 16
  const raw = (): string => iso.slice(0, width).replace('T', ' ')
  const zone = activeLocale.timezone
  if (zone === undefined || zone.length === 0) return raw()
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return raw()
  const parts = formatterFor(zone).formatToParts(date)
  const part = (type: string): string => parts.find(entry => entry.type === type)?.value ?? ''
  const stamp = `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`
  return precision === 'second' ? `${stamp}:${part('second')}` : stamp
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>()

/** en-CA + h23 yields zero-padded 24-hour parts in the requested zone. */
function formatterFor(zone: string): Intl.DateTimeFormat {
  let formatter = zoneFormatters.get(zone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    zoneFormatters.set(zone, formatter)
  }
  return formatter
}

/** How old an instant is, in operator language. */
export function ago(iso: string | number | undefined | null, now = Date.now()): string {
  if (iso === undefined || iso === null) return translate('console.lib.format.never')
  const at = typeof iso === 'number' ? iso : Date.parse(iso)
  if (Number.isNaN(at)) return translate('console.lib.format.unknown')
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 5) return translate('console.lib.format.justNow')
  if (seconds < 60) return translate('console.lib.format.nSAgo', { n: seconds })
  if (seconds < 3600) return translate('console.lib.format.mMSSAgo', { m: Math.floor(seconds / 60), s: seconds % 60 })
  if (seconds < 86_400) return translate('console.lib.format.nHAgo', { n: Math.floor(seconds / 3600) })
  return translate('console.lib.format.nDAgo', { n: Math.floor(seconds / 86_400) })
}

/** A micro-USD amount as an editable USD string. */
export function usdFromMicros(micros: number | undefined): string {
  return ((micros ?? 0) / 1_000_000).toFixed(2)
}

/** A USD string as integer micro-USD. */
export function microsFromUsd(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? Math.round(parsed * 1_000_000) : 0
}

/** The initials of a display name. */
export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map(word => word[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}
