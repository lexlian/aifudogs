// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The shell's top-right corner: the theme and session menus, the freshness
 * live region (I5), and the manifest-driven command palette (I2).
 *
 * The two menus are transient surfaces: they open under their trigger, move
 * focus to the first item, and close on Escape (returning focus to that
 * trigger), on a press outside, and on Tab. They are portalled because the top
 * bar is a scroll container on a narrow viewport; an absolute child would be
 * clipped. The palette is a native <dialog>: the browser owns its focus trap
 * and inert background, so only the two open/close transitions are ours.
 */

import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { TopBar } from '../src/components/shell/TopBar.tsx'
import { SessionContext } from '../src/app/session-context.ts'
import { UiLocaleProvider } from '../src/app/locale-context.tsx'
import type { DeployEnv, Session } from '../src/lib/api.ts'

const state = vi.hoisted(() => ({ navigate: vi.fn(), setTheme: vi.fn() }))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { readonly children: ReactNode }) => <a href="#overview">{children}</a>,
  useNavigate: () => state.navigate,
}))

vi.mock('../src/app/appearance.ts', () => ({
  THEMES: [
    { id: 'light', label: 'Paper', canvas: '#EAEEF1', accent: '#0E5A6B' },
    { id: 'light-blue', label: 'Light blue', canvas: '#EDF2F8', accent: '#1554A0' },
    { id: 'light-orange', label: 'Light orange', canvas: '#FBF4EA', accent: '#9A3F12' },
    { id: 'dark', label: 'Night', canvas: '#12181C', accent: '#62B9C7' },
  ],
  useAppearance: () => ({ theme: 'light', setTheme: state.setTheme }),
}))

beforeAll(() => {
  // jsdom has no top-layer dialog; the two methods are all the palette needs.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
  // This jsdom build ships without window.localStorage; recents need a store.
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

const T0 = Date.parse('2026-11-18T12:00:00.000Z')

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

const limited: Session = { ...session, capabilities: ['key:read'], roles: ['auditor'] }

interface BarOverrides {
  readonly session?: Session
  readonly live?: boolean
  readonly onSignOut?: () => void
  readonly signingOut?: boolean
  readonly screenTitle?: string
  readonly deployEnv?: DeployEnv
  readonly deployVersion?: string
  readonly gatewayBundleVersion?: number
}

function bar({ session: s = session, live = true, onSignOut = vi.fn(), signingOut = false, screenTitle = 'Overview', deployEnv, deployVersion, gatewayBundleVersion }: BarOverrides = {}): ReactElement {
  return (
    <UiLocaleProvider>
      <SessionContext.Provider value={s}>
        <TopBar
          session={s}
          refreshedAt={T0}
          live={live}
          lastEventAt={T0}
          onSignOut={onSignOut}
          signingOut={signingOut}
          screenTitle={screenTitle}
          deployEnv={deployEnv}
          deployVersion={deployVersion}
          gatewayBundleVersion={gatewayBundleVersion}
        />
      </SessionContext.Provider>
    </UiLocaleProvider>
  )
}

function renderBar(onSignOut = vi.fn(), signingOut = false): ReturnType<typeof render> {
  return render(bar({ onSignOut, signingOut }))
}

const palette = (): HTMLDialogElement | null => document.querySelector('dialog.modal')
const paletteOpen = (): boolean => palette()?.hasAttribute('open') === true
const pulseText = (): string => document.querySelector('.pulse')?.textContent ?? ''
const PALETTE_NAME = /Search screens|搜索界面/
function openPalette(): void {
  fireEvent.click(screen.getByRole('button', { name: PALETTE_NAME }))
}
function closePalette(): void {
  fireEvent.keyDown(screen.getByRole('combobox', { name: PALETTE_NAME }), { key: 'Escape' })
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.useRealTimers()
  window.localStorage.clear()
})

describe('the brand', () => {
  it('uses the 48px SVG asset, centred beside the product name', () => {
    renderBar()
    const brand = document.querySelector<HTMLElement>('.brand')
    expect(brand).not.toBeNull()
    const mark = brand!.firstElementChild
    expect(mark?.tagName.toLowerCase()).toBe('img')
    expect(mark?.classList.contains('brand__icon')).toBe(true)
    expect(mark?.getAttribute('src')).toMatch(/favicon\.svg$/)
    expect(mark?.getAttribute('width')).toBe('48')
    expect(mark?.getAttribute('height')).toBe('48')
    expect(mark?.getAttribute('alt')).toBe('')
    // The router Link is stubbed in this suite and drops its className, so
    // assert on the brand's text rather than on `.brand__mark` directly.
    expect(brand!.textContent).toContain('aifudogs')
    expect(brand!.textContent).toMatch(/console/i)
  })
})

describe('the deployment environment indicator', () => {
  it('centres a colour-coded icon before the label for each environment', () => {
    for (const env of ['dev', 'test', 'prod'] as const) {
      cleanup()
      render(bar({ deployEnv: env }))
      const badge = document.querySelector<HTMLElement>('.topbar__deploy')
      expect(badge).not.toBeNull()
      expect(badge!.dataset.deployEnv).toBe(env)
      expect(badge!.className).toContain(`topbar__deploy--${env}`)
      expect(badge!.title).toBe('No gateway config bundle channel is configured on this deployment')
      // The icon is the first child; the combined label follows it.
      expect(badge!.firstElementChild?.tagName.toLowerCase()).toBe('svg')
      expect(badge!.textContent?.trim()).toBe(`Env: ${env}, Version: —, Bundle: —`)
    }
  })

  it('shows the deployment version and active bundle revision in the centred label', () => {
    render(bar({ deployEnv: 'prod', deployVersion: '0.0.1', gatewayBundleVersion: 7 }))
    const badge = document.querySelector<HTMLElement>('.topbar__deploy')!
    expect(badge.textContent?.trim()).toBe('Env: prod, Version: 0.0.1, Bundle: 7')
    expect(badge.title).toBe('Active gateway config bundle: version 7')
  })

  it('omits the indicator when an older control plane sends no deployEnv', () => {
    renderBar()
    expect(document.querySelector('.topbar__deploy')).toBeNull()
  })
})

describe('the freshness live region (I5)', () => {
  it('announces transitions, never the ticking age', () => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    const view = renderBar()
    const announcement = screen.getByRole('status')
    expect(announcement.textContent).toBe('')

    act(() => { vi.advanceTimersByTime(1000) })
    expect(pulseText()).toContain('Live')
    expect(pulseText()).not.toContain('as of')
    expect(announcement.textContent).toBe('')
    act(() => { vi.advanceTimersByTime(1000) })
    expect(pulseText()).toContain('Live')
    expect(announcement.textContent).toBe('')

    // The visible pill only names the state; two age ticks leave the live
    // region untouched. The state change announces once, with the age then.
    view.rerender(bar({ live: false }))
    expect(pulseText()).toContain('Snapshot')
    expect(pulseText()).not.toContain('as of')
    expect(announcement.textContent).toBe('Snapshot · as of 2s ago')
  })

})

describe('the theme menu', () => {
  it('offers the four themes and checks the active one', () => {
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Change theme' }))
    const options = screen.getAllByRole('menuitemradio')
    expect(options.map(option => option.textContent?.trim())).toEqual(['Paper', 'Light blue', 'Light orange', 'Night'])
    expect(options[0]?.getAttribute('aria-checked')).toBe('true')
    expect(options[1]?.getAttribute('aria-checked')).toBe('false')
    expect(document.activeElement).toBe(options[0])
    expect(options[0]?.closest('.topbar')).toBeNull()
  })

  it('selects a theme and closes', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: 'Change theme' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Light orange' }))
    expect(state.setTheme).toHaveBeenCalledWith('light-orange')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('closes on Escape and on an outside press', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: 'Change theme' })
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('moves between themes with the arrow keys', () => {
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Change theme' }))
    const options = screen.getAllByRole('menuitemradio')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[1])
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'End' })
    expect(document.activeElement).toBe(options[3])
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[0])
  })

  it('never shows two menus at once', () => {
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Change theme' }))
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toBeDefined()
  })
})

describe('the language menu', () => {
  it('sits left of the avatar and lists the two switchable UI languages', () => {
    renderBar()
    const avatar = screen.getByRole('button', { name: 'Session menu' })
    const language = screen.getByRole('button', { name: 'Change language' })
    expect(avatar.compareDocumentPosition(language) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(language.getAttribute('aria-haspopup')).toBe('menu')
    expect(language.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(language)
    const options = screen.getAllByRole('menuitemradio')
    expect(options.map(option => option.textContent?.trim())).toEqual(['English', '中文'])
    expect(options[0]?.getAttribute('aria-checked')).toBe('true')
    expect(options[1]?.getAttribute('aria-checked')).toBe('false')
    expect(document.activeElement).toBe(options[0])
    expect(options[0]?.closest('.topbar')).toBeNull()
  })

  it('switches the language, persists it and returns focus to the trigger', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: 'Change language' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: '中文' }))
    expect(window.localStorage.getItem('afd.uiLocale')).toBe('zh')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // The selection is remembered on the next open and survives a reload.
    fireEvent.click(trigger)
    const options = screen.getAllByRole('menuitemradio')
    expect(options[1]?.getAttribute('aria-checked')).toBe('true')
    expect(options[0]?.getAttribute('aria-checked')).toBe('false')
  })

  it('closes on Escape and never shows two menus at once', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: 'Change language' })
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Change theme' }))
    const visible = screen.getAllByRole('menuitemradio')
    expect(visible[0]?.textContent?.trim()).toBe('Paper')
    expect(screen.queryByRole('menuitemradio', { name: '中文' })).toBeNull()
  })
})

describe('the session menu', () => {
  it('opens under the avatar and moves focus to the first item', () => {
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
    const item = screen.getByRole('menuitem', { name: 'Sign out' })
    expect(item).toBeDefined()
    expect(document.activeElement).toBe(item)
    expect(item.closest('.topbar')).toBeNull()
  })

  it('closes on Escape and returns focus to the trigger', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: 'Session menu' })
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('closes when a press lands outside it', () => {
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on Tab so the next stop is the page behind it', () => {
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('locks the sign-out item while a sign-out is in flight', () => {
    renderBar(vi.fn(), true)
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
    const item = screen.getByRole('menuitem', { name: 'Signing out…' })
    expect((item as HTMLButtonElement).disabled).toBe(true)
  })

  it('signs out through the item and leaves the menu closed', () => {
    const onSignOut = vi.fn()
    renderBar(onSignOut)
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    expect(onSignOut).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('the command palette (I2)', () => {
  it('opens from anywhere with ⌘K / Ctrl-K and from the top-bar button', () => {
    renderBar()
    expect(paletteOpen()).toBe(false)

    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    expect(paletteOpen()).toBe(true)
    expect(screen.getByRole('dialog', { name: 'Search screens' })).toBeDefined()
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Search screens' }))
    closePalette()

    fireEvent.keyDown(document.body, { key: 'K', ctrlKey: true })
    expect(paletteOpen()).toBe(true)
    closePalette()

    openPalette()
    expect(paletteOpen()).toBe(true)
  })

  it('escapes back to the trigger it opened from', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: 'Search screens' })
    trigger.focus()
    openPalette()
    expect(document.activeElement).toBe(screen.getByRole('combobox'))

    closePalette()
    expect(paletteOpen()).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('lists only the screens the session can enter', () => {
    render(bar({ session: limited }))
    openPalette()
    const options = screen.getAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual(['OverviewObserve', 'API KeysGovern'])
    expect(screen.queryByRole('option', { name: /Budgets/ })).toBeNull()
  })

  it('filters by title and navigates through the router on Enter', () => {
    renderBar()
    openPalette()
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'budget' } })
    const matches = screen.getAllByRole('option')
    expect(matches).toHaveLength(1)
    expect(matches[0]?.textContent).toContain('Budgets')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(state.navigate).toHaveBeenCalledWith({ to: '/$screen', params: { screen: 'budgets' } })
    expect(paletteOpen()).toBe(false)
  })

  it('walks the options with arrow, Home and End keys', () => {
    renderBar()
    openPalette()
    const input = screen.getByRole('combobox')
    expect(input.getAttribute('aria-activedescendant')).toBe('cmd-screen-overview')

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.getAttribute('aria-activedescendant')).toBe('cmd-screen-egress')
    fireEvent.keyDown(input, { key: 'End' })
    expect(input.getAttribute('aria-activedescendant')).toBe('cmd-screen-settings')
    expect(screen.getByRole('option', { name: /Settings/ }).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'Home' })
    expect(input.getAttribute('aria-activedescendant')).toBe('cmd-screen-overview')
  })

  it('closes on a backdrop or outside press', () => {
    renderBar()
    openPalette()
    fireEvent.pointerDown(palette()!)
    expect(paletteOpen()).toBe(false)
    openPalette()
    fireEvent.pointerDown(document.body)
    expect(paletteOpen()).toBe(false)
  })

  it('drops stale and capability-hidden ids from the recent group', () => {
    window.localStorage.setItem('aifudogs.console.recent', JSON.stringify(['keys', 'pricing', 'groups', 'not-a-screen']))
    render(bar({ session: limited }))
    openPalette()
    const recent = screen.getByRole('group', { name: 'Recent' })
    const items = within(recent).getAllByRole('option')
    expect(items.map(item => item.textContent)).toEqual(['API KeysGovern'])
  })

  it('remembers a selection and shows it under Recent next time', () => {
    renderBar()
    openPalette()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'cache' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    expect(JSON.parse(window.localStorage.getItem('aifudogs.console.recent') ?? '[]')).toEqual(['cache'])

    openPalette()
    const recent = screen.getByRole('group', { name: 'Recent' })
    expect(within(recent).getByRole('option', { name: /Cache/ })).toBeDefined()
  })

  it('translates titles and their rail group under zh, like the rail does', () => {
    window.localStorage.setItem('afd.uiLocale', 'zh')
    renderBar()
    openPalette()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'budget' } })
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['预算治理'])
  })
})
