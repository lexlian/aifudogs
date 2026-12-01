/* SPDX-License-Identifier: Apache-2.0 */
import { Children, isValidElement } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { AlertTriangle, Check, Info } from 'lucide-react'

export interface CalloutProps {
  readonly variant?: 'info' | 'warn' | 'danger' | 'ok'
  readonly title?: string
  readonly spaced?: boolean
  /** Raw callouts used role and inline margins; callers can keep both. */
  readonly role?: 'alert' | 'status'
  readonly style?: CSSProperties
  readonly children: ReactNode
}

const ICONS = {
  info: Info,
  warn: AlertTriangle,
  danger: AlertTriangle,
  ok: Check,
} as const

/** A legacy caller passes `<div className="callout__title">…</div>` as a child. */
function isTitleChild(child: ReactNode): boolean {
  return isValidElement<{ className?: unknown }>(child)
    && typeof child.props.className === 'string'
    && child.props.className.split(/\s+/).includes('callout__title')
}

/**
 * One vocabulary for the inline warning/notice blocks that were pasted into
 * screens. The icon and the title share the first row; the message starts on
 * its own, full-width row — the same skeleton the empty-notice state uses.
 *
 * Both call styles lead to that one skeleton: a `title` prop, or a child
 * `callout__title`. In the latter case the child is lifted out of the body so
 * the title is never printed twice.
 */
export function Callout({ variant = 'info', title, spaced = false, role, style, children }: CalloutProps): ReactNode {
  const items = Children.toArray(children)
  const titleChild = items.find(isTitleChild)
  const heading = title ?? (isValidElement<{ children?: ReactNode }>(titleChild) ? titleChild.props.children : undefined)
  const body = items.filter(child => child !== titleChild)
  const Icon = ICONS[variant]
  return (
    <div
      className={`callout${variant === 'info' ? '' : ` callout--${variant}`}${spaced ? ' callout--spaced' : ''}`}
      role={role}
      style={style}
    >
      <div className="callout__head">
        <Icon size={17} aria-hidden="true" />
        {heading === undefined ? null : <div className="callout__title">{heading}</div>}
      </div>
      <div className="callout__body">{body}</div>
    </div>
  )
}
