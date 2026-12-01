/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { searchOrgUnits } from '../../lib/api.ts'
import type { OrgUnit, OrgUnitSearchResult } from '../../lib/api.ts'
import { displayPath } from '../../lib/org-path.ts'
import { StateBlock } from './StateBlock.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'

/** The server rejects shorter keywords; the console never sends one. */
export const UNIT_SEARCH_MIN = 3
export const UNIT_SEARCH_DEBOUNCE_MS = 250
export const UNIT_SEARCH_LIMIT = 20
export const UNIT_SEARCH_HINT = 'console.common.typeAtLeast3CharactersToSearch'

const EMPTY: OrgUnitSearchResult = { units: [], total: 0 }

/** One search page tagged with the keyword that produced it, for stale guards. */
interface TaggedResult {
  readonly q: string
  readonly result: OrgUnitSearchResult
}

export interface UnitSearch {
  /** The raw text in the box. */
  readonly query: string
  /** Whether the keyword is long enough for the server. */
  readonly ready: boolean
  /** A request is in flight (or the debounce is still running). */
  readonly searching: boolean
  readonly results: readonly OrgUnit[]
  readonly total: number
  readonly error: Error | null
  readonly highlight: number
  readonly setHighlight: (index: number) => void
  readonly setQuery: (value: string) => void
  readonly clear: () => void
  readonly retry: () => void
  readonly optionId: (index: number) => string
  /** Arrow/Home/End/Enter navigation, shared by every consumer. */
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>, onChoose: (unit: OrgUnit) => void) => void
}

/**
 * The one keyword search over organization units.
 *
 * A short keyword produces no request at all (default state: no results and a
 * hint). A long enough keyword is debounced, then read through the shared
 * `['org','units','search',q]` key so an `invalidateQueries(['org'])` refreshes
 * it with the rest of the organization data. The query function passes its
 * AbortSignal to the request, and the result carries the keyword that produced
 * it: a late answer for an older keyword is dropped even if it wins the race.
 */
export function useUnitSearch(enabled = true): UnitSearch {
  const [query, setQueryText] = useState('')
  const [debounced, setDebounced] = useState('')
  const [highlight, setHighlight] = useState(0)
  const current = useRef('')
  const id = useId()

  const setQuery = useCallback((value: string) => {
    setQueryText(value)
    setHighlight(0)
  }, [])
  const clear = useCallback(() => {
    setQueryText('')
    current.current = ''
    setDebounced('')
    setHighlight(0)
  }, [])

  useEffect(() => {
    if (!enabled) return
    const timer = setTimeout(() => {
      const keyword = query.trim()
      current.current = keyword
      setDebounced(keyword)
    }, UNIT_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, enabled])

  const ready = enabled && query.trim().length >= UNIT_SEARCH_MIN
  const search = useQuery({
    queryKey: ['org', 'units', 'search', debounced],
    enabled: ready && debounced.length >= UNIT_SEARCH_MIN,
    queryFn: async ({ signal }): Promise<TaggedResult> => ({
      q: debounced,
      result: await searchOrgUnits(debounced, { limit: UNIT_SEARCH_LIMIT, signal }),
    }),
    select: (tagged: TaggedResult): OrgUnitSearchResult => tagged.q === current.current ? tagged.result : EMPTY,
  })

  const isCurrent = debounced === query.trim()
  const visible = ready && isCurrent
  const results = visible ? search.data?.units.slice(0, UNIT_SEARCH_LIMIT) ?? [] : []
  const total = visible ? search.data?.total ?? 0 : 0
  const error = visible && search.isError ? search.error : null
  const searching = ready && (!isCurrent || search.isFetching)

  const optionId = useCallback((index: number): string => `${id}-option-${index}`, [id])
  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>, onChoose: (unit: OrgUnit) => void): void => {
    if (results.length === 0) return
    if (event.key === 'ArrowDown') { event.preventDefault(); setHighlight(index => Math.min(index + 1, results.length - 1)) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setHighlight(index => Math.max(index - 1, 0)) }
    else if (event.key === 'Home') { event.preventDefault(); setHighlight(0) }
    else if (event.key === 'End') { event.preventDefault(); setHighlight(results.length - 1) }
    else if (event.key === 'Enter') { event.preventDefault(); onChoose(results[Math.min(highlight, results.length - 1)]!) }
  }, [results, highlight])

  return {
    query, ready, searching, results, total, error, highlight, setHighlight,
    setQuery, clear, retry: () => { void search.refetch() }, optionId, onKeyDown,
  }
}

export interface UnitSearchResultsProps {
  readonly search: UnitSearch
  readonly onPick: (unit: OrgUnit) => void
  /** Id of the visible label that names this list. */
  readonly labelId: string
  readonly listId: string
}

/**
 * The single rendering of a keyword search: hint, pending, error, empty or a
 * listbox of name-first rows. Path is secondary context; an id is never shown.
 */
export function UnitSearchResults({ search, onPick, labelId, listId }: UnitSearchResultsProps): ReactNode {
  const { t } = useUiLocale()
  if (!search.ready) {
    return <StateBlock variant="empty" title={t(UNIT_SEARCH_HINT)} body={t('console.component.unitsearch.searchMatchesUnitNamesAndOrgPaths')} />
  }
  if (search.error !== null) {
    return (
      <StateBlock
        variant="error"
        title={t('console.component.unitsearch.orgUnitSearchCouldNotBeRead')}
        body={search.error.message}
        action={<button className="btn" type="button" onClick={search.retry}>{t('console.common.retry')}</button>}
      />
    )
  }
  if (search.results.length === 0) {
    return search.searching
      ? <div className="org-search__status u-label" aria-busy="true">{t('console.component.unitsearch.searchingOrgUnits')}</div>
      : <StateBlock variant="empty" title={t('console.component.unitsearch.noUnitMatchesThatSearch')} body={t('console.component.unitsearch.tryAnotherNameOrOrgPath')} />
  }
  return (
    <>
      <div role="listbox" aria-labelledby={labelId} id={listId} className="org-search__results">
        {search.results.map((unit, index) => (
          <div
            key={unit.id}
            role="option"
            id={search.optionId(index)}
            aria-selected={index === search.highlight}
            tabIndex={-1}
            className="org-search__row"
            onClick={() => onPick(unit)}
            onMouseEnter={() => search.setHighlight(index)}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPick(unit) } }}
          >
            <span className="org-search__name">{unit.name}</span>
            <span className="u-mono u-label">{displayPath(unit.path)}</span>
          </div>
        ))}
      </div>
      {search.total > UNIT_SEARCH_LIMIT
        ? <p className="org-search__summary u-label">{t('console.component.unitsearch.showingFirstLimitOfTotal', { limit: UNIT_SEARCH_LIMIT, total: search.total })}</p>
        : null}
    </>
  )
}
