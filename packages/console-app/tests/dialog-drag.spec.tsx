// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * Every modal shares Dialog, so one drag test covers all of them — including
 * the key issue, organisation, routing, budget and virtual-model dialogs.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Dialog } from '../src/components/ui/Dialog.tsx'

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
  for (const method of ['setPointerCapture', 'releasePointerCapture'] as const) {
    Object.defineProperty(HTMLElement.prototype, method, { configurable: true, value: () => undefined })
  }
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the modal dialog', () => {
  it('moves by its title bar and is centred again on the next open', () => {
    const view = render(<Dialog open title="Issue a key" onClose={() => undefined}>body</Dialog>)
    const dialog = document.querySelector<HTMLDialogElement>('dialog.modal')!
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(420, 54, 600, 600))

    const head = screen.getByText('Issue a key').parentElement!
    fireEvent.pointerDown(head, { button: 0, clientX: 540, clientY: 76, pointerId: 1 })
    expect(dialog.dataset.dragging).toBe('true')
    fireEvent.pointerMove(head, { clientX: 520, clientY: 70, pointerId: 1 })
    fireEvent.pointerMove(head, { clientX: 500, clientY: 64, pointerId: 1 })
    fireEvent.pointerUp(head, { pointerId: 1 })

    // Pointer offset from the top-left corner is 120/22; the dialog follows.
    expect(dialog.style.left).toBe('380px')
    expect(dialog.style.top).toBe('42px')
    expect(dialog.dataset.dragging).toBeUndefined()

    view.rerender(<Dialog open={false} title="Issue a key" onClose={() => undefined}>body</Dialog>)
    view.rerender(<Dialog open title="Issue a key" onClose={() => undefined}>body</Dialog>)
    expect(document.querySelector<HTMLDialogElement>('dialog.modal')!.style.left).toBe('')
    expect(document.querySelector<HTMLDialogElement>('dialog.modal')!.style.inset).toBe('')
  })

  it('never drags a drawer, which stays anchored to the edge', () => {
    render(<Dialog open variant="drawer" title="Key details" onClose={() => undefined}>body</Dialog>)
    const dialog = document.querySelector<HTMLDialogElement>('dialog.drawer')!
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(880, 0, 560, 900))
    const head = screen.getByText('Key details').parentElement!
    fireEvent.pointerDown(head, { button: 0, clientX: 900, clientY: 20, pointerId: 1 })
    fireEvent.pointerMove(head, { clientX: 800, clientY: 20, pointerId: 1 })
    expect(dialog.style.left).toBe('')
  })
})
