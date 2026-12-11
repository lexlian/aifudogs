// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

/**
 * The toast surface.
 *
 * The behaviour under test is the auto-dismiss timer: a toast clears itself
 * after its delay, and — the part that matters — its timer never outlives the
 * provider. A timer that survives the unmount fires against a torn-down
 * jsdom, where React's update path reads `window`; the suite then dies with
 * `ReferenceError: window is not defined` in a file that has nothing to do
 * with the toast.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { ToastProvider, useToast } from '../src/components/ui/Toast.tsx'

/** The toast delay the provider schedules. */
const DISMISS_AFTER_MS = 3600

/** A child that raises one toast on demand. */
function Raiser({ message, kind }: { readonly message: string; readonly kind?: 'ok' | 'warn' | 'danger' }): JSX.Element {
  const { toast } = useToast()
  return (
    <button type="button" onClick={() => toast(message, kind)}>
      raise
    </button>
  )
}

/** Click every raise button inside the rendered tree. */
function raise(): void {
  act(() => {
    for (const button of screen.getAllByRole('button', { name: 'raise' })) button.click()
  })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('the toast surface', () => {
  it('announces raised toasts in a polite live region', () => {
    const view = render(
      <ToastProvider>
        <Raiser message="saved" />
      </ToastProvider>,
    )
    const region = view.container.querySelector('.toasts')
    expect(region?.getAttribute('aria-live')).toBe('polite')
  })

  it('shows the message with its kind', () => {
    render(
      <ToastProvider>
        <Raiser message="saved the draft" kind="ok" />
      </ToastProvider>,
    )
    raise()
    const toast = document.querySelector('.toast')
    expect(toast?.className).toContain('toast--ok')
    expect(toast?.textContent).toContain('saved the draft')
  })

  it('clears the toast after the dismiss delay', () => {
    vi.useFakeTimers()
    render(
      <ToastProvider>
        <Raiser message="saved the draft" />
      </ToastProvider>,
    )
    raise()
    expect(document.querySelector('.toast')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(DISMISS_AFTER_MS)
    })
    expect(document.querySelector('.toast')).toBeNull()
  })

  it('leaves no timer behind when the provider unmounts', () => {
    // The regression: the timer used to survive the unmount and fire later
    // against a torn-down environment.
    vi.useFakeTimers()
    const view = render(
      <ToastProvider>
        <Raiser message="saved the draft" />
      </ToastProvider>,
    )
    raise()
    expect(vi.getTimerCount()).toBe(1)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears every pending timer when several toasts are raised', () => {
    vi.useFakeTimers()
    const view = render(
      <ToastProvider>
        <Raiser message="first" />
        <Raiser message="second" />
      </ToastProvider>,
    )
    raise()
    expect(document.querySelectorAll('.toast')).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(2)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
