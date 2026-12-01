/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'

export interface RegionProps {
  readonly title: string
  /**
   * A short operator-facing prompt beside the title; never an API path or
   * task id. It may also be a marker chip, which sits in the same slot.
   */
  readonly question?: ReactNode
  readonly actions?: ReactNode
  readonly footer?: ReactNode
  readonly flush?: boolean
  /** One class for screens that give every section body the same typography. */
  readonly contentClassName?: string
  readonly children: ReactNode
}

/** The workhorse surface: square, hairline-ruled, no shadow (D49). */
export function Region({ title, question, actions, footer, flush = false, contentClassName, children }: RegionProps): ReactNode {
  return (
    <section className="region" aria-label={title}>
      <div className="region__head">
        <h2 className="region__title">{title}</h2>
        {question !== undefined ? <span className="region__q">{question}</span> : null}
        <span className="region__spacer" />
        {actions}
      </div>
      <div className={`region__body${contentClassName === undefined ? '' : ` ${contentClassName}`}${flush ? ' region__body--flush' : ''}`}>{children}</div>
      {footer !== undefined ? <div className="region__foot">{footer}</div> : null}
    </section>
  )
}
