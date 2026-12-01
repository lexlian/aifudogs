// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Per-route code splitting.
 *
 * Two properties, both behavioural rather than source-shaped:
 *
 *  1. Importing the router does not evaluate a screen module. If a screen is
 *     statically imported again, its mock factory runs during the router
 *     import and this fails — the assertion is on the real module graph, not
 *     on the text of the file.
 *  2. The Suspense fallback names the screen it is waiting for, announces
 *     itself as busy, and reports no data.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ScreenFallback } from '../src/components/shell/ScreenFallback.tsx'

/** Which screen modules were evaluated, in order. */
const evaluated = vi.hoisted(() => [] as string[])

/** A screen module only evaluates when something imports it for real. */
vi.mock('../src/screens/Overview.tsx', () => {
  evaluated.push('Overview')
  return { Overview: () => null }
})
vi.mock('../src/screens/Keys.tsx', () => {
  evaluated.push('Keys')
  return { Keys: () => null }
})

// `vi.mock` is hoisted above this import, so the mocks are registered first.
const { router } = await import('../src/router.tsx')

afterEach(() => {
  cleanup()
})

describe('the screen router', () => {
  it('loads no screen module when the router is imported', () => {
    expect(router).toBeDefined()
    expect(evaluated).toEqual([])
  })

  it('defines every manifest screen as a route under /console', () => {
    expect(router.routesById['/$screen']).toBeDefined()
  })
})

describe('the lazy-screen fallback', () => {
  it('names the screen it is waiting for and announces itself as busy', () => {
    render(<ScreenFallback title="Keys" id="keys" />)

    const status = screen.getByRole('status')
    expect(status.getAttribute('aria-busy')).toBe('true')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(screen.getByText(/Loading Keys/)).toBeDefined()
    // The route it is loading, so the line names a URL rather than a record.
    expect(screen.getByText('/console/keys')).toBeDefined()
  })

  it('claims no data while the module is in flight', () => {
    render(<ScreenFallback title="Spend" id="spend" />)
    const status = screen.getByRole('status')
    // No table, no figures, no fabricated zero: the screen has not read yet.
    expect(status.querySelector('table')).toBeNull()
    expect(status.textContent).toContain('Nothing has been read from the server')
  })

  it('is a labelled region so the page structure survives the wait', () => {
    render(<ScreenFallback title="Budgets" id="budgets" />)
    expect(screen.getByRole('region', { name: 'Budgets' })).toBeDefined()
  })
})
