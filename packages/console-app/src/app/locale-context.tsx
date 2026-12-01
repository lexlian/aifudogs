/* SPDX-License-Identifier: Apache-2.0 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { createTranslate, setActiveTranslate } from '../lib/translate.ts'
import type { Translate, UiLocale } from '../lib/translate.ts'

export type { UiLocale } from '../lib/translate.ts'

export interface UiLocaleValue {
  readonly locale: UiLocale
  readonly setLocale: (locale: UiLocale) => void
  /** Translate a source string; untranslated strings stay in English. */
  readonly t: Translate
}

const LOCALE_KEY = 'afd.uiLocale'

/** Components rendered without a provider (and first paint) stay English. */
const ENGLISH: UiLocaleValue = {
  locale: 'en',
  setLocale: () => undefined,
  t: createTranslate('en'),
}

export const UiLocaleContext = createContext<UiLocaleValue>(ENGLISH)

function readLocale(value: string | null | undefined): UiLocale {
  return value === 'zh' ? 'zh' : 'en'
}

function storedLocale(): string | null {
  try {
    return window.localStorage.getItem(LOCALE_KEY)
  } catch {
    return null
  }
}

function persistLocale(locale: UiLocale): void {
  try {
    window.localStorage.setItem(LOCALE_KEY, locale)
  } catch {
    // Storage can be disabled; the in-memory language still changes at once.
  }
}

/**
 * A synchronous locale provider: the saved language is read before the first
 * render, and a change is both applied to React and written to storage in the
 * same call, so the whole console retitles immediately and survives a reload.
 *
 * The translator is also published to plain modules (formatters, notice
 * constants) so text they produce renders in the same language as the screens.
 */
export function UiLocaleProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const [locale, setLocaleState] = useState<UiLocale>(() => readLocale(storedLocale()))
  const translator = useMemo(() => createTranslate(locale), [locale])
  setActiveTranslate(translator)
  // The document language travels with the React state: assistive tech and
  // the E2E suite both wait on this attribute rather than on CSS-visible text
  // (the compact rail hides its group labels below 860px).
  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])
  const setLocale = useCallback((next: UiLocale) => {
    setLocaleState(next)
    persistLocale(next)
  }, [])
  const value: UiLocaleValue = { locale, setLocale, t: translator }
  return <UiLocaleContext.Provider value={value}>{children}</UiLocaleContext.Provider>
}

/** The active console language and its translator. */
export function useUiLocale(): UiLocaleValue {
  return useContext(UiLocaleContext)
}
