/* SPDX-License-Identifier: Apache-2.0 */
import { Fragment } from 'react'
import type { ReactNode } from 'react'
import { money } from '../../lib/format.ts'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface MeterProps {
  readonly used?: number
  readonly warn?: number
  readonly hard?: number
  /** The label beside the bar; defaults to USD. */
  readonly format?: (value: number) => string
}

/**
 * Budget consumption. A meter with no hard threshold is not a zero meter: it
 * says the limit is absent rather than drawing an empty bar.
 */
export function Meter({ used, warn, hard, format = money }: MeterProps): ReactNode {
  const { t } = useUiLocale()
  if (used === undefined || hard === undefined || hard <= 0) {
    return <div className="meter"><div className="meter__legend"><span>{t('console.lib.gates.notConfigured')}</span></div></div>
  }
  const ratio = (value: number): number => Math.min(100, Math.max(0, (value / hard) * 100))
  const kind = used >= hard ? 'danger' : warn !== undefined && used >= warn ? 'warn' : ''
  return (
    <div className="meter">
      <div className="meter__bar">
        <div className={`meter__fill${kind ? ` meter__fill--${kind}` : ''}`} style={{ width: `${ratio(used)}%` }} />
        {warn !== undefined ? <div className="meter__mark" style={{ left: `${ratio(warn)}%` }} title={t('console.component.meter.warnThreshold')} /> : null}
        <div className="meter__mark" style={{ left: '100%' }} title={t('console.component.meter.hardThreshold')} />
      </div>
      <div className="meter__legend"><span>{format(used)}</span><span>{t('console.component.meter.hardValue', { value: format(hard) })}</span></div>
    </div>
  )
}

/** A definition list for a metadata panel. */
export function DefinitionList({ items, mono = false }: {
  readonly items: ReadonlyArray<readonly [string, ReactNode]>
  /** Render every value in the monospace face (ids, hashes, counts). */
  readonly mono?: boolean
}): ReactNode {
  return (
    <dl className="dl">
      {items.map(([term, value]) => (
        <Fragment key={term}>
          <dt>{term}</dt>
          <dd className={mono ? 'u-mono' : undefined}>{value}</dd>
        </Fragment>
      ))}
    </dl>
  )
}
