/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The console's UI translator.
 *
 * Messages live in `@aifudogs/gateway-i18n` as stable `console.*` keys with
 * matching `en` and `zh` bundles; this module binds one locale to the shared
 * synchronous translator so the SPA can resolve text before first paint.
 * A missing key renders the key itself — never a blank label.
 */
import { createTranslatorSync, interpolate } from '@aifudogs/gateway-i18n/sync'
import type { Locale } from '@aifudogs/gateway-i18n/sync'
import en from '../../../i18n/src/locales/en.ts'

export type UiLocale = Locale
export type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string

export { interpolate }

/** Build a translator for one locale. */
export function createTranslate(locale: UiLocale): Translate {
  return createTranslatorSync(locale).t
}

const ENGLISH = createTranslate('en')
let active: Translate = ENGLISH

/**
 * The translator for code outside React (formatters, validation rules, notice
 * constants). The locale provider keeps it in step with the active context, so
 * a plain module renders the same language as the surrounding screen.
 */
export function setActiveTranslate(next: Translate): void {
  active = next
}

/** Translate a key outside React; see {@link setActiveTranslate}. */
export const translate: Translate = (key, params) => active(key, params)

/**
 * Translate a wire value (status, capability, window, role) shown as a chip or
 * tag. The original value stays the key in the API; only its rendering changes.
 * Values without a declared message are returned unchanged.
 */
const VALUE_PREFIX = 'console.value.'
const VALUE_KEYS = new Map(
  Object.keys(en)
    .filter(key => key.startsWith(VALUE_PREFIX))
    .map(key => [key.slice(VALUE_PREFIX.length).split('.').at(-1) ?? '', key]),
)

export function translateValue(value: string): string {
  const key = VALUE_KEYS.get(value)
  return key === undefined ? value : translate(key)
}

export { ENGLISH }
