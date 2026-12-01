/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

/** The four required states plus the two honest variants. */
export type StateVariant = 'empty' | 'error' | 'forbidden' | 'not_configured' | 'stale' | 'loading'

export interface StateBlockProps {
  readonly variant: StateVariant
  readonly title: string
  readonly body?: ReactNode
  /** The stable error code, for `error`. */
  readonly code?: string
  /** The request id the operator can quote, for `error`. */
  readonly requestId?: string
  /** The missing capability, for `forbidden`. */
  readonly capability?: string
  /** The age of the last event, for `stale`. */
  readonly age?: string
  /** A single recovery action. */
  readonly action?: ReactNode
}

/**
 * One component, one skeleton, every state. The styling is shared so an
 * empty panel cannot look like a populated one.
 */
export function StateBlock(props: StateBlockProps): ReactNode {
  const { t } = useUiLocale()
  const icon = ICONS[props.variant]
  return (
    <div className={`state state--${props.variant === 'not_configured' ? 'empty' : props.variant}`} role={props.variant === 'error' ? 'alert' : props.variant === 'loading' ? 'status' : undefined}>
      {icon}
      <div className="state__title">{props.title}</div>
      {props.body !== undefined ? <div className="state__body">{props.body}</div> : null}
      {props.variant === 'error' ? (
        <div className="state__row">
          <span className="state__meta">{props.code ?? 'internal_error'}</span>
          <span className="state__meta">{props.requestId ?? t('console.component.stateblock.requestIdUnavailable')}</span>
        </div>
      ) : null}
      {props.variant === 'forbidden' ? (
        <div className="state__row"><span className="state__meta">{t('console.component.stateblock.needsCapability', { capability: props.capability ?? t('console.component.stateblock.aCapability') })}</span></div>
      ) : null}
      {props.variant === 'stale' ? (
        <div className="state__row"><span className="state__meta">{t('console.component.stateblock.lastEventAge', { age: props.age ?? t('console.lib.format.unknown') })}</span></div>
      ) : null}
      {props.action !== undefined ? <div className="state__row">{props.action}</div> : null}
    </div>
  )
}

const ICONS: Record<StateVariant, ReactNode> = {
  loading: (
    <svg className="spin" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="27 11" /></svg>
  ),
  empty: (
    <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M2.5 6.4h11" stroke="currentColor" strokeWidth="1.3" /></svg>
  ),
  error: (
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5l6 10.5H2z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /><path d="M8 6.5v3.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /><circle cx="8" cy="11.6" r=".8" fill="currentColor" /></svg>
  ),
  forbidden: (
    <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.4" y="7" width="9.2" height="6.4" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
  ),
  not_configured: (
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v3.5M10 2v3.5M4.5 5.5h7v2.2a3.5 3.5 0 0 1-3.5 3.5A3.5 3.5 0 0 1 4.5 7.7z" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M8 11.2V14" stroke="currentColor" strokeWidth="1.3" /></svg>
  ),
  stale: (
    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M8 4.6V8l2.4 1.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
  ),
}
