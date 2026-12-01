/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useState } from 'react'
import { translate } from '../lib/translate.ts'

// Labels are read at render time (not at module load), so they follow the
// locale the UI provider has made active.
export const THEMES = [
  { id: 'light', get label() { return translate('console.shell.appearance.paper') }, canvas: '#EAEEF1', accent: '#0E5A6B' },
  { id: 'light-blue', get label() { return translate('console.shell.appearance.lightBlue') }, canvas: '#EDF2F8', accent: '#1554A0' },
  { id: 'light-orange', get label() { return translate('console.shell.appearance.lightOrange') }, canvas: '#FBF4EA', accent: '#9A3F12' },
  { id: 'dark', get label() { return translate('console.shell.appearance.night') }, canvas: '#12181C', accent: '#62B9C7' },
] as const

export type Theme = typeof THEMES[number]['id']

const THEME_KEY = 'afd.theme'

/** An unknown or retired value falls back to the shipped paper theme. */
function readTheme(value: string | null | undefined): Theme {
  return THEMES.find(theme => theme.id === value)?.id ?? 'light'
}

/** Apply the saved theme before the first paint, in `main.tsx`. */
export function applyStoredAppearance(): void {
  document.documentElement.dataset.theme = readTheme(window.localStorage.getItem(THEME_KEY))
}

/** The theme control the top bar owns. */
export function useAppearance(): {
  readonly theme: Theme
  readonly setTheme: (theme: Theme) => void
} {
  const [theme, setTheme] = useState<Theme>(() => readTheme(document.documentElement.dataset.theme))

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    window.localStorage.setItem(THEME_KEY, theme)
  }, [theme])

  return { theme, setTheme }
}
