/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId, useRef } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { X } from 'lucide-react'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface DialogProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly children: ReactNode
  readonly footer?: ReactNode
  readonly variant?: 'modal' | 'drawer'
  /** An opt-in inline width; dialogs that omit it keep the stylesheet default. */
  readonly width?: string
}

/**
 * A modal or drawer on the native `<dialog>` element.
 *
 * The browser owns the focus trap, Escape, inertness of the page behind, and
 * focus restoration. That is more reliable than a hand-rolled trap, and it
 * keeps the component small.
 *
 * A modal can be moved by dragging its title bar (and is re-centred on the
 * next open). The drag pins the dialog to its current rect first, because the
 * native element is centred by `margin: auto`; without that step the first
 * pointer move would jump it by half the viewport.
 */
export function Dialog({ open, onClose, title, children, footer, variant = 'modal', width }: DialogProps): ReactNode {
  const { t } = useUiLocale()
  const ref = useRef<HTMLDialogElement>(null)
  const programmatic = useRef(false)
  const drag = useRef<{ readonly dx: number; readonly dy: number; readonly width: number; readonly height: number } | null>(null)

  useEffect(() => {
    const dialog = ref.current
    if (dialog === null) return
    if (open && !dialog.open) {
      resetPosition(dialog)
      dialog.showModal()
    }
    if (!open && dialog.open) {
      programmatic.current = true
      dialog.close()
    }
  }, [open])

  // A dragged dialog keeps its offset across a viewport change, so a shrink
  // could strand it outside the viewport. Clamp it back into view.
  useEffect(() => {
    if (!open || variant !== 'modal') return
    const clamp = (): void => {
      const dialog = ref.current
      if (dialog === null || dialog.style.left === '') return
      const rect = dialog.getBoundingClientRect()
      const left = Math.min(Math.max(0, rect.left), Math.max(0, window.innerWidth - rect.width))
      const top = Math.min(Math.max(0, rect.top), Math.max(0, window.innerHeight - rect.height))
      dialog.style.left = `${left}px`
      dialog.style.top = `${top}px`
    }
    window.addEventListener('resize', clamp)
    return () => { window.removeEventListener('resize', clamp) }
  }, [open, variant])

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const dialog = ref.current
    if (variant !== 'modal' || dialog === null || event.button !== 0) return
    // The close button lives in the title bar; a press on it is a click, not a drag.
    if ((event.target as HTMLElement).closest('button, a, input, select, textarea') !== null) return
    const rect = dialog.getBoundingClientRect()
    dialog.style.inset = 'auto'
    dialog.style.margin = '0'
    dialog.style.left = `${rect.left}px`
    dialog.style.top = `${rect.top}px`
    drag.current = {
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    dialog.dataset.dragging = 'true'
  }

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const dialog = ref.current
    const state = drag.current
    if (dialog === null || state === null) return
    const maxLeft = Math.max(0, window.innerWidth - state.width)
    const maxTop = Math.max(0, window.innerHeight - state.height)
    const left = Math.min(Math.max(0, event.clientX - state.dx), maxLeft)
    const top = Math.min(Math.max(0, event.clientY - state.dy), maxTop)
    dialog.style.left = `${left}px`
    dialog.style.top = `${top}px`
  }

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (drag.current === null) return
    drag.current = null
    const dialog = ref.current
    if (dialog !== null) delete dialog.dataset.dragging
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const prefix = variant === 'drawer' ? 'drawer' : 'modal'
  // Several dialogs can be mounted on one screen (Budgets renders nine), so
  // the title id must be per instance — a shared id makes every dialog's
  // accessible name resolve to the first one.
  const titleId = `${prefix}-title-${useId()}`
  // A backdrop click is a convenience, not an affordance: Escape (onCancel)
  // and the Close button are the keyboard path, and the native <dialog>
  // already owns the focus trap. config/lint/eslint.config.mjs turns the two rules off for
  // this file rather than inline, so the general linter stays quiet.
  return (
    <dialog
      ref={ref}
      className={prefix}
      aria-labelledby={titleId}
      style={width === undefined ? undefined : { width, maxWidth: 'calc(100vw - 2rem)' }}
      onCancel={(event) => {
        // React walks the fiber tree for these native events even though they
        // do not bubble in the DOM, so a nested dialog's cancel would otherwise
        // close the dialog that owns it. Only this element's own cancel counts.
        if (event.target !== ref.current) return
        event.preventDefault()
        onClose()
      }}
      onClose={(event) => {
        // Same non-bubbling caveat as cancel: a nested dialog closing must not
        // reach the outer dialog that contains it.
        if (event.target !== ref.current) return
        // A controlled close is not an operator close; the parent already
        // knows the dialog is shut and must not clear its selection.
        if (programmatic.current) { programmatic.current = false; return }
        onClose()
      }}
      onClick={(event) => { if (event.target === ref.current) onClose() }}
    >
      <div
        className={`${prefix}__head`}
        {...(variant === 'modal' ? { title: t('console.component.dialog.dragToMove') } : {})}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <h2 className={`${prefix}__title`} id={titleId}>{title}</h2>
        <div style={{ flex: 1 }} />
        <button className="iconbtn" type="button" aria-label={t('console.common.close')} onClick={onClose}><X size={14} /></button>
      </div>
      <div className={`${prefix}__body`}>{children}</div>
      {footer !== undefined ? <div className={`${prefix}__foot`}>{footer}</div> : null}
    </dialog>
  )
}

/** Drop the inline geometry so the browser centres the dialog again. */
function resetPosition(dialog: HTMLDialogElement): void {
  for (const property of ['inset', 'margin', 'left', 'top', 'right', 'bottom']) {
    dialog.style.removeProperty(property)
  }
  delete dialog.dataset.dragging
}
