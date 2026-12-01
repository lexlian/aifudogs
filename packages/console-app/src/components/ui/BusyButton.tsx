/* SPDX-License-Identifier: Apache-2.0 */
import { Loader2 } from 'lucide-react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'

export interface BusyButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** Whether the action is in flight. */
  readonly busy: boolean
  /** Visible text while busy; defaults to the same label as the idle state. */
  readonly busyLabel?: string
  /** A leading icon, rendered only while idle. */
  readonly icon?: ReactNode
  readonly children: ReactNode
}

/**
 * One busy vocabulary for every action button: `aria-busy` for assistive
 * technology, disabled while in flight, and a spinner with a visible label
 * instead of a bare `…` that could also mean "opens a dialog".
 */
export function BusyButton({ busy, busyLabel, icon, children, disabled, className, type = 'button', ...rest }: BusyButtonProps): ReactNode {
  return (
    <button
      type={type}
      {...rest}
      className={className ?? 'btn'}
      disabled={disabled === true || busy}
      aria-busy={busy}
    >
      {busy
        ? <><Loader2 size={12} className="spin" aria-hidden="true" /> {busyLabel ?? children}</>
        : <>{icon}{icon === undefined ? null : ' '}{children}</>}
    </button>
  )
}
