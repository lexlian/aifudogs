// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The rail is a context consumer, so a locale change from anywhere in
 * the console must retitle its group labels without a reload. Assert on the
 * rail's text content: at a narrow viewport the compact rail hides its group
 * labels with CSS, but the translated text is still in the DOM and is what a
 * structural i18n check must read.
 */

import type { ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { UiLocaleProvider, useUiLocale } from '../src/app/locale-context.tsx'
import { Rail } from '../src/components/shell/Rail.tsx'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { readonly children?: ReactNode }) => <a href="#screen">{children}</a>,
}))

/** A stand-in for the Settings language select, which calls the same setter. */
function LanguageSwitch(): ReactNode {
  const { setLocale } = useUiLocale()
  return (
    <>
      <button type="button" onClick={() => setLocale('zh')}>中文</button>
      <button type="button" onClick={() => setLocale('en')}>English</button>
    </>
  )
}

function renderRail(): void {
  render(
    <UiLocaleProvider>
      <Rail capabilities={['*']} current="overview" />
      <LanguageSwitch />
    </UiLocaleProvider>,
  )
}

function railText(): string {
  return document.querySelector('.rail')?.textContent ?? ''
}

beforeAll(() => {
  const stored = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, String(value)) },
      removeItem: (key: string) => { stored.delete(key) },
      clear: () => stored.clear(),
    },
  })
})

afterEach(() => {
  cleanup()
  window.localStorage.removeItem('afd.uiLocale')
  document.documentElement.lang = ''
})

describe('the rail follows the UI locale', () => {
  it('renders 观测 after switching to zh and restores Observe after switching back', () => {
    renderRail()
    expect(railText()).toContain('Observe')
    expect(railText()).not.toContain('观测')
    expect(document.documentElement.lang).toBe('en')

    fireEvent.click(screen.getByRole('button', { name: '中文' }))

    expect(railText()).toContain('观测')
    expect(railText()).not.toContain('Observe')
    expect(document.documentElement.lang).toBe('zh')
    expect(window.localStorage.getItem('afd.uiLocale')).toBe('zh')

    fireEvent.click(screen.getByRole('button', { name: 'English' }))

    expect(railText()).toContain('Observe')
    expect(railText()).not.toContain('观测')
    expect(document.documentElement.lang).toBe('en')
    expect(window.localStorage.getItem('afd.uiLocale')).toBe('en')
  })
})
