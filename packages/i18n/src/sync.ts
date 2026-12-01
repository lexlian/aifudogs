// SPDX-License-Identifier: Apache-2.0
/**
 * Browser-safe synchronous translator for the console SPA.
 *
 * `index.ts` uses dynamic `import()` and reads `process.env`, which is right
 * for the CLI but unsuitable for first paint in a browser: the bundle must be
 * resolved before the first render. This entry statically imports both bundles
 * and performs no I/O, so a translator is available synchronously.
 *
 * Keys are stable IDs shared with `en.ts`, never source text.
 */

import type { MessageKey } from './locales/en.ts'
import en from './locales/en.ts'
import zh from './locales/zh.ts'

import type { Locale } from './index.ts'

export type { Locale }

/** A loaded bundle, keyed by stable message ID. */
type Bundle = Readonly<Record<string, string>>

/** The statically bundled locales. */
const BUNDLES: Record<Locale, Bundle> = { en, zh }

/** Substitute `{name}` placeholders — the same rule as `index.ts`. */
export function interpolate(
  text: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (params === undefined) return text
  return text.replace(/\{([A-Za-z0-9_.]+)\}/g, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}

/** Normalize a browser locale tag to a bundled locale, falling back to English. */
function normalize(input: string | undefined): Locale {
  if (input === undefined) return 'en'
  const base = input.split(/[.;,]/)[0]?.trim().replace('_', '-').split('-')[0]?.toLowerCase()
  return base === 'zh' ? 'zh' : 'en'
}

/** A translator bound to one locale, resolved synchronously. */
export interface TranslatorSync {
  /** The resolved locale. */
  readonly locale: Locale
  /**
   * Translate one key.
   * @param key - the stable message ID.
   * @param params - placeholder values, substituted as `{name}`.
   * @returns the message; the key itself when it is missing.
   */
  t(key: MessageKey | string, params?: Readonly<Record<string, string | number>>): string
}

/**
 * Create a translator without awaiting a bundle load.
 * @param locale - a locale tag (`zh-CN`, `zh_Hans`, …); unsupported tags fall back to English.
 * @returns the translator.
 */
export function createTranslatorSync(locale?: string): TranslatorSync {
  const resolved = normalize(locale)
  const bundle = BUNDLES[resolved]
  return {
    locale: resolved,
    t(key: MessageKey | string, params?: Readonly<Record<string, string | number>>): string {
      const template = bundle[key]
      return template === undefined ? key : interpolate(template, params)
    },
  }
}
