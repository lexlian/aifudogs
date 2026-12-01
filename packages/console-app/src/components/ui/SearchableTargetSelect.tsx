/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

/**
 * Pick one target from a potentially long list of tags or keys. The visible
 * label points at the search box; the select is bound to the current search
 * results and always keeps the current value as an option, so a valid
 * selection never renders blank as the query narrows — even if that value has
 * since vanished from `items` after a data refresh.
 *
 * `showId={false}` drops the ` · <id>` suffix from option labels; search still
 * matches either field. An optional `action` shares the dropdown's row.
 */
export function SearchableTargetSelect({ items, value, onChange, id, kind, showId = true, action, keepSelected = true, emptyLabel }: {
  readonly items: readonly { id: string; name: string }[]
  readonly value: string
  readonly onChange: (id: string) => void
  readonly id: string
  readonly kind: string
  readonly showId?: boolean
  readonly action?: ReactNode
  /** Strict pickers drop the old value when the query hides it, and follow the results. */
  readonly keepSelected?: boolean
  /** When present, a leading empty option lets the operator choose "any". */
  readonly emptyLabel?: string
}): ReactNode {
  const { t } = useUiLocale()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const labelOf = (item: { id: string; name: string }): string => showId ? `${item.name} · ${item.id}` : item.name
  // Recomputed on every render, so the option list tracks the query and any
  // change to `items` — not a stale snapshot taken when the dialog opened.
  const matches = items
    .filter(item => item.name.toLowerCase().includes(needle) || item.id.toLowerCase().includes(needle))
    .map(item => ({ id: item.id, label: labelOf(item) }))
  const current = items.find(item => item.id === value)
  const selected = value.length === 0
    ? undefined
    : { id: value, label: current === undefined ? value : labelOf(current) }
  // Most pickers keep the selected value visible even when the query hides it.
  // A strict picker (Bound API keys) instead shows only what matched and moves
  // its selection to the first result, so Add never binds a hidden key.
  const others = matches.filter(option => option.id !== value)
  const matched = keepSelected ? (selected === undefined ? others : [selected, ...others]) : matches
  // The empty option is always available, whatever the query matches.
  const options = emptyLabel === undefined ? matched : [{ id: '', label: emptyLabel }, ...matched]
  const effectiveValue = !keepSelected && !matches.some(option => option.id === value)
    ? (emptyLabel === undefined ? matches[0]?.id ?? '' : '')
    : value
  useEffect(() => {
    if (effectiveValue !== value) onChange(effectiveValue)
  }, [effectiveValue, value, onChange])
  // Explicit widths keep the controls from resizing as the option text changes
  // while the operator types; the search box stays above the dropdown row.
  const select = (
    <select
      className="input"
      aria-label={t('console.component.searchabletargetselect.kindTarget', { kind })}
      value={effectiveValue}
      onChange={event => onChange(event.target.value)}
      style={{ width: '100%', ...(action === undefined ? {} : { flex: '1 1 auto', minWidth: 0 }) }}
    >
      {options.length === 0
        ? <option value="" disabled>{t('console.component.searchabletargetselect.noMatchingKind', { kind })}</option>
        : options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
  )
  return (
    <div className="stack">
      <input
        className="input"
        type="search"
        id={id}
        value={query}
        placeholder={t('console.component.searchabletargetselect.searchKindNameOrId', { kind })}
        onChange={event => setQuery(event.target.value)}
        style={{ width: '100%' }}
      />
      {action === undefined
        ? select
        : <div className="filterbar" style={{ flexWrap: 'nowrap' }}>{select}{action}</div>}
    </div>
  )
}
