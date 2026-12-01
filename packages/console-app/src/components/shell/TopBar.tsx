/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Link } from '@tanstack/react-router'
import { AlertTriangle, CheckCircle2, Globe, LogOut, Palette, Search } from 'lucide-react'
import type { DeployEnv, Session } from '../../lib/api.ts'
import { useUiLocale } from '../../app/locale-context.tsx'
import type { UiLocale } from '../../app/locale-context.tsx'
import { initials } from '../../lib/format.ts'
import { can } from '../../lib/manifest.ts'
import { THEMES, useAppearance } from '../../app/appearance.ts'
import type { Theme } from '../../app/appearance.ts'
import { CommandPalette } from './CommandPalette.tsx'

export interface TopBarProps {
  readonly session: Session
  /** When the data behind the shell was last read. */
  readonly refreshedAt: number
  /** Whether the control-plane event stream is connected. */
  readonly live: boolean
  /** When the last event arrived, when one has. */
  readonly lastEventAt: number | null
  readonly onSignOut: () => void
  readonly signingOut: boolean
  /** The title of the screen the route resolved to. */
  readonly screenTitle: string
  /** The deployment environment; absent on older control planes hides the indicator. */
  readonly deployEnv?: DeployEnv
  /** The deployment version, from the same settings read as the environment. */
  readonly deployVersion?: string
  /** The active gateway config bundle revision, when a bundle channel exists. */
  readonly gatewayBundleVersion?: number
}

type MenuName = 'theme' | 'locale' | 'session' | null
type MenuRef = RefObject<HTMLDivElement | null>

/** The two UI languages, labelled in their own script. */
const UI_LANGUAGES: readonly { readonly id: UiLocale; readonly label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'zh', label: '中文' },
]

/** Product, tenant, freshness, theme menu and the session menu. */
export function TopBar({ session, refreshedAt, live, lastEventAt, onSignOut, signingOut, screenTitle, deployEnv, deployVersion, gatewayBundleVersion }: TopBarProps): ReactNode {
  const { theme, setTheme } = useAppearance()
  const { locale: uiLocale, setLocale: setUiLocale, t } = useUiLocale()
  const [openMenu, setOpenMenu] = useState<MenuName>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [now, setNow] = useState(Date.now())
  const themeTrigger = useRef<HTMLButtonElement>(null)
  const localeTrigger = useRef<HTMLButtonElement>(null)
  const sessionTrigger = useRef<HTMLButtonElement>(null)
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const themeMenu = useRef<HTMLDivElement>(null)
  const localeMenu = useRef<HTMLDivElement>(null)
  const sessionMenu = useRef<HTMLDivElement>(null)

  // Every transient menu shares the same open/close, focus and placement rules.
  const parts = (which: Exclude<MenuName, null>): { trigger: RefObject<HTMLButtonElement | null>; menu: MenuRef } => {
    if (which === 'theme') return { trigger: themeTrigger, menu: themeMenu }
    if (which === 'locale') return { trigger: localeTrigger, menu: localeMenu }
    return { trigger: sessionTrigger, menu: sessionMenu }
  }

  const at = live ? lastEventAt ?? refreshedAt : refreshedAt
  const seconds = Math.max(0, Math.round((now - at) / 1000))

  // I5: the visible pill keeps ticking, but a live region that ticked with it
  // would make a screen reader announce the age every second. Only the
  // Live ↔ Snapshot state change is announced, with the age at that moment.
  const [announcement, setAnnouncement] = useState('')
  const announcedLive = useRef(live)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (announcedLive.current === live) return
    announcedLive.current = live
    setAnnouncement(t('console.component.topbar.stateAsOfSecondsSAgo', { state: t(live ? 'Live' : 'Snapshot'), seconds }))
  }, [live, seconds, t])

  // ⌘K / Ctrl-K opens the manifest palette from anywhere in the console.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      event.preventDefault()
      setOpenMenu(null)
      setPaletteOpen(true)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [])

  // A menu is a transient surface: a press anywhere else, or Escape, closes it.
  // Escape returns focus to that menu's trigger so the keyboard path is reversible.
  useEffect(() => {
    if (openMenu === null) return
    const { trigger, menu } = parts(openMenu)
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (menu.current?.contains(target) === true || trigger.current?.contains(target) === true) return
      setOpenMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setOpenMenu(null)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu])

  // The top bar can scroll horizontally on a narrow viewport, and a scroll
  // container clips an absolutely positioned child (and scrolls it into view
  // when focus lands). Both menus are portalled and pinned to their trigger.
  useLayoutEffect(() => {
    if (openMenu === null) return
    const { trigger, menu } = parts(openMenu)
    const place = (): void => {
      const anchor = trigger.current?.getBoundingClientRect()
      const node = menu.current
      if (anchor === undefined || node === null) return
      node.style.top = `${anchor.bottom + 8}px`
      node.style.right = `${Math.max(8, window.innerWidth - anchor.right)}px`
    }
    place()
    window.addEventListener('resize', place)
    // Capture catches the top bar's own horizontal scroll on a narrow screen.
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [openMenu])

  // Opening moves focus into the menu; its trigger keeps the accessible name.
  useEffect(() => {
    if (openMenu === null) return
    parts(openMenu).menu.current?.querySelector<HTMLElement>(SELECTABLE)?.focus()
  }, [openMenu])

  const toggle = (which: Exclude<MenuName, null>) => (): void => {
    setOpenMenu(current => current === which ? null : which)
  }

  const closePalette = useCallback((): void => { setPaletteOpen(false) }, [])

  const chooseTheme = (choice: Theme): void => {
    setTheme(choice)
    setOpenMenu(null)
    themeTrigger.current?.focus()
  }

  const chooseLocale = (choice: UiLocale): void => {
    setUiLocale(choice)
    setOpenMenu(null)
    localeTrigger.current?.focus()
  }

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, menu: MenuRef): void => {
    if (event.key === 'Tab') {
      // Tab leaves the menu; closing it avoids a hidden surface in the tab order.
      setOpenMenu(null)
      return
    }
    const list = items(menu)
    if (list.length === 0) return
    const at = list.indexOf(document.activeElement as HTMLElement)
    const focus = (index: number): void => { event.preventDefault(); list[index]?.focus() }
    if (event.key === 'ArrowDown') focus((at + 1) % list.length)
    else if (event.key === 'ArrowUp') focus((at <= 0 ? list.length - 1 : at - 1))
    else if (event.key === 'Home') focus(0)
    else if (event.key === 'End') focus(list.length - 1)
  }

  const scope = [session.scope.orgId, session.scope.departmentId, session.scope.teamId, session.scope.projectId].filter(Boolean)
  const capabilities = can(session.capabilities, '*')
    ? t('console.component.topbar.allCapabilities')
    : t('console.component.topbar.nCapabilities', { n: session.capabilities.length })

  return (
    <header className="topbar">
      <div className="brand">
        <img className="brand__icon" src={`${import.meta.env.BASE_URL}favicon.svg`} width={48} height={48} alt="" />
        <Link to="/$screen" params={{ screen: 'overview' }} className="brand__mark">aifudogs</Link>
        <span className="brand__mod">{t('console.component.topbar.brandConsole')}</span>
      </div>

      <div className="topbar__context">
        <span className="tenant" title={t('console.component.topbar.theTenantIsDerivedFromTheSessionNeverFromAHeader')}>
          <span className="tenant__name">{session.scope.orgId}</span>
        </span>

        <div className="crumbs crumbs--bar">
          <span>{t('console.component.topbar.console')}</span>
          <span className="crumbs__sep">/</span>
          <span aria-current="page">{screenTitle}</span>
        </div>
      </div>

      {deployEnv === undefined ? null : (
        <span
          className={`topbar__deploy topbar__deploy--${deployEnv}`}
          data-deploy-env={deployEnv}
          title={gatewayBundleVersion === undefined
            ? t('console.component.topbar.noGatewayConfigBundleChannelIsConfiguredOnThisDeployment')
            : t('console.component.topbar.activeGatewayConfigBundleVersionVersion', { version: gatewayBundleVersion })}
        >
          {deployEnv === 'prod'
            ? <CheckCircle2 size={13} aria-hidden="true" />
            : <AlertTriangle size={13} aria-hidden="true" />}
          <span>
            {t('console.component.topbar.envEnvVersionVersionBundleBundle', { env: deployEnv, version: deployVersion ?? '—', bundle: gatewayBundleVersion ?? '—' })}
          </span>
        </span>
      )}

      <div className="topbar__spacer" />

      <div className="topbar__group">
        {/* Announce only Live ↔ Snapshot transitions; the ticking age below is
            visual only, so a screen reader is not read a new age every second. */}
        <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
        <span className={live ? 'pulse pulse--live' : 'pulse pulse--stale'} title={live ? t('console.component.topbar.theControlPlaneEventStreamIsConnectedAChangeRefetchesThePanels') : t('console.component.topbar.theEventStreamIsDownValuesAreASnapshotTheAgeIsShown')}>
          <span className="pulse__dot" aria-hidden="true" />
          <span>{live ? t('console.component.topbar.live') : t('console.screen.budgets.snapshot')}</span>
        </span>

        <button
          className="iconbtn"
          id="paletteBtn"
          ref={searchTrigger}
          type="button"
          aria-label={t('console.component.topbar.searchScreens')}
          aria-keyshortcuts="Meta+K Control+K"
          title={t('console.component.topbar.searchScreensK')}
          onClick={() => { setOpenMenu(null); setPaletteOpen(true) }}
        >
          <Search size={15} />
        </button>

        <button
          className="iconbtn"
          id="themeBtn"
          ref={themeTrigger}
          type="button"
          aria-haspopup="menu"
          aria-controls="themeMenu"
          aria-expanded={openMenu === 'theme'}
          aria-label={t('console.component.topbar.changeTheme')}
          title={t('console.component.topbar.changeTheme')}
          onClick={toggle('theme')}
        >
          <Palette size={15} />
        </button>
        {openMenu === 'theme' ? createPortal(
          <div className="menu menu--inline" id="themeMenu" role="menu" aria-labelledby="themeBtn" tabIndex={-1} ref={themeMenu} onKeyDown={event => onMenuKeyDown(event, themeMenu)}>
            <div className="menu__head" role="presentation">{t('console.component.topbar.appearance')}</div>
            {THEMES.map(option => (
              <button
                className="menu__item"
                key={option.id}
                type="button"
                role="menuitemradio"
                aria-checked={theme === option.id}
                onClick={() => chooseTheme(option.id)}
              >
                <span
                  className="theme-swatch"
                  style={{ '--swatch-bg': option.canvas, '--swatch-accent': option.accent } as CSSProperties}
                  aria-hidden="true"
                />
                <span>{option.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        ) : null}

        <button
          className="iconbtn"
          id="localeBtn"
          ref={localeTrigger}
          type="button"
          aria-haspopup="menu"
          aria-controls="localeMenu"
          aria-expanded={openMenu === 'locale'}
          aria-label={t('console.component.topbar.changeLanguage')}
          title={t('console.component.topbar.changeLanguage')}
          onClick={toggle('locale')}
        >
          <Globe size={15} />
        </button>
        {openMenu === 'locale' ? createPortal(
          <div className="menu menu--inline" id="localeMenu" role="menu" aria-labelledby="localeBtn" tabIndex={-1} ref={localeMenu} onKeyDown={event => onMenuKeyDown(event, localeMenu)}>
            <div className="menu__head" role="presentation">{t('console.component.topbar.language')}</div>
            {UI_LANGUAGES.map(option => (
              <button
                className="menu__item"
                key={option.id}
                type="button"
                role="menuitemradio"
                aria-checked={uiLocale === option.id}
                onClick={() => chooseLocale(option.id)}
              >
                <span>{option.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        ) : null}

        <button
          className="avatar"
          ref={sessionTrigger}
          id="sessionMenuBtn"
          type="button"
          aria-haspopup="menu"
          aria-controls="sessionMenu"
          aria-expanded={openMenu === 'session'}
          aria-label={t('console.component.topbar.sessionMenu')}
          title={session.subject.principalId}
          onClick={toggle('session')}
        >
          {initials(session.subject.principalId)}
        </button>
        {openMenu === 'session' ? createPortal(
          <div className="menu menu--inline" id="sessionMenu" role="menu" aria-labelledby="sessionMenuBtn" tabIndex={-1} ref={sessionMenu} onKeyDown={event => onMenuKeyDown(event, sessionMenu)}>
            <div className="menu__id" role="presentation">
              <div className="menu__name">{session.subject.principalId}</div>
              <div className="menu__scope u-mono">{scope.join('/') || session.scope.orgId}</div>
            </div>
            <div className="menu__sep" role="separator" />
            <div className="menu__head" role="presentation">{capabilities}</div>
            <div className="menu__sep" role="separator" />
            <button className="menu__item" type="button" role="menuitem" disabled={signingOut} onClick={() => { setOpenMenu(null); onSignOut() }}>
              <LogOut size={14} aria-hidden="true" />
              <span>{signingOut ? t('console.component.topbar.signingOut') : t('console.component.topbar.signOut')}</span>
            </button>
          </div>,
          document.body,
        ) : null}
      </div>

      <CommandPalette open={paletteOpen} onClose={closePalette} returnFocus={searchTrigger} />
    </header>
  )
}

const SELECTABLE = '[role="menuitem"], [role="menuitemradio"]'

/** Only enabled items are reachable by the arrow keys. */
function items(menu: MenuRef): HTMLElement[] {
  const found = menu.current?.querySelectorAll<HTMLElement>(SELECTABLE)
  return found === undefined ? [] : [...found].filter(item => !item.hasAttribute('disabled'))
}
