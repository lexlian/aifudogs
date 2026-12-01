// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The screen error boundary.
 *
 * A lazy screen is a separate request. This proves the two failure shapes —
 * a chunk that rejects and a component that throws — become the named error
 * state with a recovery action, not a blank console.
 */

import { Suspense, lazy } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ScreenErrorBoundary } from '../src/components/shell/ScreenErrorBoundary.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** React reports a caught render error to console.error; the test does not need it. */
function quiet(): void {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
}

describe('the screen error boundary', () => {
  it('renders the named error state when a lazy chunk rejects', async () => {
    quiet()
    const Broken = lazy(() => Promise.reject(new Error(
      'Failed to fetch dynamically imported module: http://127.0.0.1:9080/console/assets/Pricing-abc123.js',
    )))
    render(
      <ScreenErrorBoundary title="Pricing" id="pricing">
        <Suspense fallback={<div>Loading…</div>}>
          <Broken />
        </Suspense>
      </ScreenErrorBoundary>,
    )

    await waitFor(() => expect(screen.getByText('This screen could not be loaded')).toBeDefined())
    // The route is named, so the operator knows which module failed.
    expect(screen.getByText('screen module · /console/pricing')).toBeDefined()
    // The stable code, not a stack trace.
    expect(screen.getByText('screen_chunk_failed')).toBeDefined()
    expect(screen.queryByText('Loading…')).toBeNull()
  })

  it('names a render throw as a screen defect, not a stale build', async () => {
    quiet()
    const reload = vi.fn()
    function Boom(): never {
      throw new Error('boom')
    }
    render(
      <ScreenErrorBoundary title="Keys" id="keys" reload={reload}>
        <Boom />
      </ScreenErrorBoundary>,
    )

    // The chunk loaded; blaming a deploy would send the operator to reload a
    // screen that throws again.
    expect(screen.getByText('This screen stopped rendering')).toBeDefined()
    expect(screen.getByText('screen_render_failed')).toBeDefined()
    expect(screen.getByText(/console defect, not a stale build/)).toBeDefined()
    expect(screen.getByText('boom')).toBeDefined()
    expect(screen.queryByText('This screen could not be loaded')).toBeNull()
    const button = screen.getByRole('button', { name: 'Reload the console' })
    fireEvent.click(button)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('renders its children untouched while nothing has failed', () => {
    render(
      <ScreenErrorBoundary title="Overview" id="overview">
        <div>the screen</div>
      </ScreenErrorBoundary>,
    )
    expect(screen.getByText('the screen')).toBeDefined()
    expect(screen.queryByText('This screen could not be loaded')).toBeNull()
  })
})
