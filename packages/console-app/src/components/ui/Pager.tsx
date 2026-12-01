/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

/** Every console table pages at ten rows unless its screen documents an exception. */
export const PAGE_SIZE = 10

/** Page state that resets when the list changes and clamps when it shrinks. */
export function usePage(signature: string, length: number, initialPage = 0): {
  readonly page: number
  readonly setPage: (update: (current: number) => number) => void
} {
  const [page, setPage] = useState(initialPage)
  const initial = useRef(true)
  const pageCount = Math.max(1, Math.ceil(length / PAGE_SIZE))
  // A deep-linked seed is a valid starting page; only a later change of the
  // filter/sort signature resets the page.
  useEffect(() => {
    if (initial.current) { initial.current = false; return }
    setPage(0)
  }, [signature])
  useEffect(() => { setPage(current => Math.min(current, pageCount - 1)) }, [pageCount])
  return { page, setPage }
}

/**
 * The page numbers to draw, bounded around the current page.
 *
 * A short list draws every page; a long one draws the first, last and a window
 * around the current page, with an ellipsis where pages are skipped. The result
 * always names real page indexes (0-based), never an off-by-one display value.
 */
function pageWindow(current: number, count: number): readonly (number | 'gap')[] {
  if (count <= 7) return Array.from({ length: count }, (_, index) => index)
  const start = Math.max(1, Math.min(current - 2, count - 6))
  const end = Math.min(count - 2, Math.max(current + 2, 5))
  const pages: (number | 'gap')[] = [0]
  if (start > 1) pages.push('gap')
  for (let page = start; page <= end; page++) pages.push(page)
  if (end < count - 2) pages.push('gap')
  pages.push(count - 1)
  return pages
}

/**
 * The row count, Previous/Next and the numbered pages between them.
 *
 * The range sits first, then the controls after a fixed gap: Previous, the page
 * numbers (each a real navigation target, with the current page marked
 * `aria-current="page"`), then Next.
 */
export function Pager({ page, total, onPrevious, onNext, onPage, pageSize = PAGE_SIZE }: {
  readonly page: number
  readonly total: number
  readonly onPrevious: () => void
  readonly onNext: () => void
  readonly onPage: (page: number) => void
  /** Rows per page; a server-side paged screen passes its own limit. */
  readonly pageSize?: number
}): ReactNode {
  const { t } = useUiLocale()
  const first = page * pageSize + 1
  const last = Math.min(first + pageSize - 1, total)
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const pages = pageWindow(page, pageCount)
  return (
    <div className="pager u-label">
      <span className="pager__range">{t('console.component.pager.firstLastOfTotal', { first, last, total })}</span>
      <div className="pager__controls">
        <button className="btn" type="button" disabled={page === 0} onClick={onPrevious}>{t('console.common.previous')}</button>
        <span className="pager__pages">
          {pages.map((entry, index) => entry === 'gap'
            ? <span key={`gap-${index}`} className="pager__gap" aria-hidden="true">…</span>
            : (
              <button
                key={entry}
                className="btn pager__page"
                type="button"
                aria-label={t('console.component.pager.pagePage', { page: entry + 1 })}
                aria-current={entry === page ? 'page' : undefined}
                onClick={() => onPage(entry)}
              >
                {entry + 1}
              </button>
            ))}
        </span>
        <button className="btn" type="button" disabled={last >= total} onClick={onNext}>{t('console.common.next')}</button>
      </div>
    </div>
  )
}

/** Slice a list for the current page. */
export function pageRows<T>(rows: readonly T[], page: number): readonly T[] {
  return rows.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
}

/**
 * The one page contract: sliced rows and a pager drawn whenever the table has
 * rows. `signature` is the filter/sort key that resets the page; build it the
 * same way on every screen so a changed query never leaves an empty page.
 * `initialPage` lets a screen seed a deep-linked offset into the same state.
 */
export function usePagedRows<T>(signature: string, rows: readonly T[], initialPage = 0): {
  readonly page: number
  readonly rows: readonly T[]
  readonly pager: ReactNode
} {
  const { page, setPage } = usePage(signature, rows.length, initialPage)
  return {
    page,
    rows: pageRows(rows, page),
    pager: (
      <Pager
        page={page}
        total={rows.length}
        onPrevious={() => setPage(current => Math.max(0, current - 1))}
        onNext={() => setPage(current => current + 1)}
        onPage={target => setPage(() => target)}
      />
    ),
  }
}
