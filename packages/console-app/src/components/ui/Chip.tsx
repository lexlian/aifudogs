/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { AlertTriangle, Check, Clock, Minus, X } from 'lucide-react'
import { translateValue } from '../../lib/translate.ts'
import { MissingValue } from './MissingValue.tsx'

/** The chip kinds; state is never colour-only. */
export type ChipKind = 'ok' | 'warn' | 'danger' | 'info' | 'mute' | 'accent'

const ICON = {
  ok: Check,
  warn: AlertTriangle,
  danger: X,
  info: Minus,
  mute: Minus,
  accent: Check,
} as const

export interface ChipProps {
  readonly kind: ChipKind
  readonly children: ReactNode
  /** A leading icon that carries the state as well as the colour. */
  readonly icon?: boolean
  /** An optional explanation of what the state means. */
  readonly title?: string
}

/** An inline status pill: colour + icon + word (WCAG 1.4.1). */
export function Chip({ kind, children, icon = true, title }: ChipProps): ReactNode {
  const Icon = ICON[kind]
  return (
    <span className={`chip chip--${kind}`} title={title}>
      {icon ? <Icon aria-hidden="true" /> : null}
      <span>{typeof children === 'string' ? translateValue(children) : children}</span>
    </span>
  )
}

/** A neutral chip for a machine string (tier, capability, role). */
export function Tag({ children, kind = 'mute' }: { readonly children: ReactNode; readonly kind?: ChipKind }): ReactNode {
  return <span className={`chip chip--${kind}`}>{typeof children === 'string' ? translateValue(children) : children}</span>
}

/** A clock-marked chip for an open window. */
export function SinceChip({ children }: { readonly children: ReactNode }): ReactNode {
  return <span className="chip chip--info"><Clock aria-hidden="true" /><span>{children}</span></span>
}

/**
 * Whether an authored artifact is already in the active signed bundle.
 *
 * `drafted` is not a failure: it means the change is saved and staged, and the
 * Gateway bundle screen can publish it. An absent state (no bundle channel) is
 * a dash, never a guessed `active`.
 */
export function PublicationChip({ state }: { readonly state?: string }): ReactNode {
  if (state === 'active') return <Chip kind="ok">active</Chip>
  if (state === 'drafted') return <Chip kind="warn">drafted</Chip>
  // A pending deletion is a destructive bundle change: still live in the
  // active generation, removed by the next publish (and restorable until then).
  if (state === 'deleted') return <Chip kind="danger">deleted</Chip>
  return <MissingValue />
}
