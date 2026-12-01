// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Dialog } from '../src/components/ui/Dialog.tsx'

/**
 * Nested dialogs (the unit picker inside the New limit dialog) must close
 * independently. React dispatches `close`/`cancel` through the fiber tree even
 * though neither event bubbles in the DOM, so without a target guard the inner
 * dialog would take its owner down with it.
 */

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    if (!this.hasAttribute('open')) return
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
})

afterEach(cleanup)

function renderNested(outer: () => void, inner: () => void): void {
  render(
    <Dialog open onClose={outer} title="Outer">
      <Dialog open onClose={inner} title="Inner"><span>body</span></Dialog>
    </Dialog>,
  )
}

describe('nested dialog close isolation', () => {
  it('does not close the outer dialog when the inner dialog closes', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    renderNested(outer, inner)
    fireEvent(screen.getByRole('dialog', { name: 'Inner' }), new Event('close'))
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })

  it('does not close the outer dialog when Escape cancels the inner dialog', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    renderNested(outer, inner)
    fireEvent(screen.getByRole('dialog', { name: 'Inner' }), new Event('cancel', { cancelable: true }))
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })

  it('still closes a dialog on its own close event', () => {
    const outer = vi.fn()
    render(
      <Dialog open onClose={outer} title="Outer"><span>body</span></Dialog>,
    )
    fireEvent(screen.getByRole('dialog', { name: 'Outer' }), new Event('close'))
    expect(outer).toHaveBeenCalledTimes(1)
  })
})
