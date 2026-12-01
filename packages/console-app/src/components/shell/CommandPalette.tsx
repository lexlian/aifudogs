/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useSession } from '../../app/session-context.ts'
import { useUiLocale } from '../../app/locale-context.tsx'
import type { Session } from '../../lib/api.ts'
import { screenOf, visibleScreens } from '../../lib/manifest.ts'
import type { ScreenDefinition } from '../../lib/manifest.ts'

/** Namespaced so a host app's own `recent` key cannot collide with ours. */
const RECENT_KEY = 'aifudogs.console.recent'
const RECENT_MAX = 5

export interface CommandPaletteProps {
  readonly open: boolean
  readonly onClose: () => void
  /** The top-bar button (or whatever opened the palette) gets focus on close. */
  readonly returnFocus: RefObject<HTMLButtonElement | null>
}

interface Entry {
  readonly screen: ScreenDefinition
  readonly group: 'Recent' | 'Screens'
  /** A unique DOM id: a screen can appear in both groups. */
  readonly domId: string
}

/**
 * A ⌘K / Ctrl-K screen switcher over the manifest.
 *
 * It is part of the shell chunk (no lazy boundary, no dependency): the screen
 * list is `visibleScreens(capabilities)`, so a palette can never offer a route
 * the session's capability gate would refuse. It reuses the console's existing
 * primitives — `.modal`, `.field`, `.input`, `.menu__head` and `.menu__item` —
 * rather than introducing a second visual language.
 *
 * The native `<dialog>` (implicit `role="dialog"`, named by `aria-label`) owns
 * the focus trap and inert background; we only drive open/close and keep focus
 * in the search input while `aria-activedescendant` tracks the active option.
 */
export function CommandPalette({ open, onClose, returnFocus }: CommandPaletteProps): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const navigate = useNavigate()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [recentIds, setRecentIds] = useState<readonly string[]>(readRecent)

  // The browser owns focus trapping; we own the two transitions in and out.
  useEffect(() => {
    const node = dialog.current
    if (node === null) return
    if (open && !node.open) {
      setQuery('')
      setActive(0)
      setRecentIds(readRecent())
      node.showModal()
      input.current?.focus()
    } else if (!open && node.open) {
      node.close()
      // Do this after `close()`: a still-modal dialog makes the page inert and
      // would swallow focus() on the button behind it.
      returnFocus.current?.focus()
    }
  }, [open, returnFocus])

  // A press on the backdrop (target === the dialog) or anywhere outside it is
  // a close. Presses inside the list are selection/arrow navigation, not exits.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const node = dialog.current
      if (node === null) return
      const target = event.target as Node
      if (target !== node && node.contains(target)) return
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => { document.removeEventListener('pointerdown', onPointerDown) }
  }, [open, onClose])

  const all = visibleScreens(session.capabilities)
  const recent = recentScreens(session, recentIds)
  const needle = query.trim().toLowerCase()
  // Typing searches the whole manifest; the Recent group is for the empty
  // query only, so a match is never shown twice with two different ids.
  const matches = needle === ''
    ? all
    : all.filter(screen => screen.title.toLowerCase().includes(needle))

  const entries: Entry[] = []
  if (needle === '') {
    for (const screen of recent) entries.push({ screen, group: 'Recent', domId: `cmd-recent-${screen.id}` })
  }
  for (const screen of matches) entries.push({ screen, group: 'Screens', domId: `cmd-screen-${screen.id}` })

  const activeIndex = entries.length === 0 ? -1 : Math.min(active, entries.length - 1)
  const activeId = activeIndex < 0 ? undefined : entries[activeIndex]?.domId

  const select = (id: string): void => {
    remember(id)
    onClose()
    void navigate({ to: '/$screen', params: { screen: id } })
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      // The native `cancel` path also closes in a real browser; handling it
      // here keeps the behaviour identical under a test DOM without one.
      event.preventDefault()
      onClose()
      return
    }
    if (entries.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive(index => (index + 1) % entries.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive(index => (index <= 0 ? entries.length - 1 : index - 1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setActive(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      setActive(entries.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const chosen = entries[activeIndex]
      if (chosen !== undefined) select(chosen.screen.id)
    }
  }

  const group = (name: Entry['group']): ReactNode => {
    const items = entries.filter(entry => entry.group === name)
    if (items.length === 0) return null
    return (
      <div role="group" aria-labelledby={`cmd-head-${name}`}>
        <div className="menu__head" id={`cmd-head-${name}`} role="presentation">{t(name === 'Recent' ? 'console.component.commandpalette.recent' : 'console.component.commandpalette.screens')}</div>
        {items.map((entry) => {
          const index = entries.indexOf(entry)
          const chosen = index === activeIndex
          return (
            <button
              key={entry.domId}
              id={entry.domId}
              className="menu__item"
              type="button"
              role="option"
              aria-selected={chosen}
              // The existing `.menu__item[aria-current="true"]` rule is the
              // highlight for the keyboard-active option; aria-selected above
              // is the semantic state. No new stylesheet rule is needed.
              aria-current={chosen ? 'true' : undefined}
              onClick={() => select(entry.screen.id)}
              onMouseEnter={() => setActive(index)}
            >
              <span>{t(entry.screen.titleKey)}</span>
              <span className="u-label">{t(entry.screen.groupKey)}</span>
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <dialog
      ref={dialog}
      className="modal"
      aria-label={t('console.component.topbar.searchScreens')}
      onCancel={(event) => { event.preventDefault(); onClose() }}
    >
      <div className="modal__body">
        <div className="field">
          <input
            ref={input}
            className="input"
            type="text"
            role="combobox"
            aria-label={t('console.component.topbar.searchScreens')}
            aria-autocomplete="list"
            aria-controls="cmd-listbox"
            aria-expanded="true"
            aria-activedescendant={activeId}
            autoComplete="off"
            placeholder={t('console.component.commandpalette.searchScreens')}
            value={query}
            onChange={(event) => { setQuery(event.currentTarget.value); setActive(0) }}
            onKeyDown={onKeyDown}
          />
          <div id="cmd-listbox" role="listbox" aria-label={t('console.component.commandpalette.screens')}>
            {entries.length === 0 ? <div className="menu__head">{t('console.component.commandpalette.noMatchingScreens')}</div> : null}
            {group('Recent')}
            {group('Screens')}
          </div>
        </div>
      </div>
    </dialog>
  )
}

/**
 * Recent ids that still resolve to a screen this session may enter. Legacy
 * aliases and unknown ids fail `screenOf(id).id === id` and are dropped; so is
 * anything the capability filter hides. Stored order (most recent first) wins.
 */
function recentScreens(session: Session, ids: readonly string[]): readonly ScreenDefinition[] {
  const byId = new Map(visibleScreens(session.capabilities).map(screen => [screen.id, screen]))
  const seen = new Set<string>()
  const result: ScreenDefinition[] = []
  for (const id of ids) {
    if (screenOf(id).id !== id || seen.has(id)) continue
    const screen = byId.get(id)
    if (screen === undefined) continue
    seen.add(id)
    result.push(screen)
  }
  return result
}

function readRecent(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []
  } catch {
    // Storage can be disabled or hold junk; recents are a convenience only.
    return []
  }
}

function remember(id: string): void {
  try {
    const next = [id, ...readRecent().filter(value => value !== id)].slice(0, RECENT_MAX)
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Never let a storage failure break navigation.
  }
}
