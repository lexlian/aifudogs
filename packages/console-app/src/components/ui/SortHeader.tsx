/* SPDX-License-Identifier: Apache-2.0 */
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import type { ReactNode } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

/** The active column and the direction the next click would apply. */
export interface SortState<C extends string = string> {
  readonly column: C
  readonly dir: 'asc' | 'desc'
}

/**
 * A column header with a sort control immediately after its label. The icon
 * names the direction the next click applies; `aria-sort` names the direction
 * currently rendered. An unsorted header shows the neutral `↕` glyph and
 * declares `aria-sort="none"`, the one convention every console table uses.
 */
export function SortHeader<C extends string>({ label, column, sort, onSort, numeric }: {
  readonly label: string
  readonly column: C
  readonly sort: SortState<C> | null
  readonly onSort: (column: C) => void
  readonly numeric?: boolean
}): ReactNode {
  const { t } = useUiLocale()
  const active = sort?.column === column
  const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown
  const next = active && sort.dir === 'asc'
    ? t('console.screen.keys.descending')
    : t('console.screen.keys.ascending')
  return (
    <th scope="col" className={numeric ? 'num' : undefined} aria-sort={!active ? 'none' : sort.dir === 'asc' ? 'ascending' : 'descending'}>
      <button
        className={`sortbtn${active ? ' sortbtn--active' : ''}`}
        type="button"
        aria-label={t('console.screen.keys.sortByLabelNext', { label, next })}
        title={t('console.screen.keys.sortByLabel', { label })}
        onClick={() => onSort(column)}
      >{label}<Icon size={12} aria-hidden="true" /></button>
    </th>
  )
}

/** A three-state toggle: unsorted → ascending → descending → ascending. */
export function toggleSort<C extends string>(current: SortState<C> | null, column: C): SortState<C> {
  return { column, dir: current?.column === column && current.dir === 'asc' ? 'desc' : 'asc' }
}
