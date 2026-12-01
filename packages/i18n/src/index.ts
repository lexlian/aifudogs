// SPDX-License-Identifier: Apache-2.0
/**
 * Locale-driven message bundles.
 *
 * Every user-facing string comes from a bundle selected by locale. English and
 * Simplified Chinese ship today: adding a locale means adding
 * `locales/<locale>.ts` and one loader entry. A missing or unsupported locale
 * falls back to English, never to a raw key in the UI.
 */

import type { MessageKey } from './locales/en.ts'

export type { MessageKey }

/** The locales with a bundle. */
export type Locale = 'en' | 'zh'

/** The fallback locale. */
export const DEFAULT_LOCALE: Locale = 'en'

/** Every supported locale. */
export const SUPPORTED_LOCALES: readonly Locale[] = ['en', 'zh']

/** A loaded message bundle. */
export type MessageBundle = Readonly<Record<string, string>>

/** A translator bound to one locale. */
export interface Translator {
  /** The resolved locale. */
  readonly locale: Locale
  /**
   * Translate one key.
   * @param key - the message key.
   * @param params - placeholder values, substituted as `{name}`.
   * @returns the message; the key itself when it is missing.
   */
  t(key: MessageKey | string, params?: Readonly<Record<string, string | number>>): string
}

/** The bundle loaders, keyed by locale. */
const LOADERS: Record<Locale, () => Promise<{ default: MessageBundle }>> = {
  en: () => import('./locales/en.ts'),
  zh: () => import('./locales/zh.ts'),
}

/** Loaded bundles, cached per locale. */
const CACHE = new Map<Locale, MessageBundle>()

/**
 * Normalize a locale tag to a supported locale.
 *
 * `en`, `en-US`, and `en_US.UTF-8` all resolve to `en`; `zh`, `zh-CN`, and
 * `zh_Hans` resolve to `zh`; anything else falls back to the default.
 * @param input - the tag.
 * @returns the supported locale.
 */
export function normalizeLocale(input: string | undefined): Locale {
  if (input === undefined) return DEFAULT_LOCALE
  const base = input.split(/[.;,]/)[0]?.trim().replace('_', '-').split('-')[0]?.toLowerCase()
  if (base === 'en' || base === 'zh') return base
  return DEFAULT_LOCALE
}

/**
 * Resolve the process locale from the environment.
 * @param env - the environment, injected for tests.
 * @returns the locale.
 */
export function resolveLocale(env: NodeJS.ProcessEnv = process.env): Locale {
  return normalizeLocale(env.AIFUDOGS_LOCALE ?? env.LC_ALL ?? env.LANG)
}

/**
 * Resolve an `Accept-Language` header.
 *
 * The highest-q supported language wins; an absent or unsupported header falls
 * back to English. Quality values are parsed but only ordering matters.
 * @param header - the header value.
 * @returns the locale.
 */
export function resolveAcceptLanguage(header: string | undefined): Locale {
  if (header === undefined || header.trim().length === 0) return DEFAULT_LOCALE
  const ranked = header
    .split(',')
    .map((entry, index) => {
      const [tag, ...params] = entry.trim().split(';')
      const quality = params
        .map(param => /^q=([0-9.]+)$/.exec(param.trim()))
        .find(match => match !== null)
      return { tag: tag ?? '', q: quality !== null && quality !== undefined ? Number(quality[1]) : 1, index }
    })
    .sort((left, right) => right.q - left.q || left.index - right.index)
  for (const entry of ranked) {
    const locale = normalizeLocale(entry.tag)
    if (SUPPORTED_LOCALES.includes(locale)) return locale
  }
  return DEFAULT_LOCALE
}

/**
 * Load a locale's bundle, with English as the fallback.
 * @param locale - the requested locale.
 * @returns the bundle.
 */
export async function loadBundle(locale: Locale | string = DEFAULT_LOCALE): Promise<MessageBundle> {
  const normalized = normalizeLocale(locale)
  const cached = CACHE.get(normalized)
  if (cached !== undefined) return cached
  try {
    const loaded = await LOADERS[normalized]()
    CACHE.set(normalized, loaded.default)
    return loaded.default
  } catch {
    // A bundle that fails to load must not blank the UI; fall back to English.
    const fallback = await LOADERS[DEFAULT_LOCALE]()
    CACHE.set(normalized, fallback.default)
    return fallback.default
  }
}

/** Substitute `{name}` placeholders. */
function interpolate(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (params === undefined) return template
  return template.replace(/\{([A-Za-z0-9_.]+)\}/g, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}

/**
 * Create a translator for a locale.
 * @param locale - the locale; defaults to the process locale.
 * @returns the translator.
 */
export async function createTranslator(locale: Locale | string = resolveLocale()): Promise<Translator> {
  const normalized = normalizeLocale(locale)
  const bundle = await loadBundle(normalized)
  return {
    locale: normalized,
    t(key: MessageKey | string, params?: Readonly<Record<string, string | number>>): string {
      const template = bundle[key]
      return template === undefined ? key : interpolate(template, params)
    },
  }
}

/** The process-wide translator, initialized by an entry point. */
let active: Translator | undefined

/**
 * Initialize the process-wide translator.
 * @param locale - the locale; defaults to the process locale.
 * @returns the translator.
 */
export async function initI18n(locale: Locale | string = resolveLocale()): Promise<Translator> {
  active = await createTranslator(locale)
  return active
}

/**
 * Translate with the process-wide translator.
 * @param key - the message key.
 * @param params - placeholder values.
 * @returns the message, or the key when no translator is initialized.
 */
export function t(key: MessageKey | string, params?: Readonly<Record<string, string | number>>): string {
  return active?.t(key, params) ?? key
}

/**
 * The process-wide locale.
 * @returns the locale, or the default before initialization.
 */
export function currentLocale(): Locale {
  return active?.locale ?? DEFAULT_LOCALE
}
