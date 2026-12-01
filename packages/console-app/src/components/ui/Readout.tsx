/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'

export interface ReadoutProps {
  readonly label: string
  readonly value: ReactNode
  readonly unit?: string
  readonly delta?: ReactNode
  readonly spark?: ReactNode
  /**
   * Stack the label and source line as two statements instead of a label over a
   * large number: the label carries the total and the delta carries its parts.
   */
  readonly lines?: boolean
}

/** One instrument value in a readout strip. */
export function Readout({ label, value, unit, delta, spark, lines = false }: ReadoutProps): ReactNode {
  return (
    <div className={lines ? 'readout readout--lines' : 'readout'}>
      <div className="readout__label">{label}</div>
      {lines ? null : <div className="readout__value">{value}{unit !== undefined ? <span className="readout__unit">{unit}</span> : null}</div>}
      {delta !== undefined ? <div className="readout__delta">{delta}</div> : null}
      {spark}
    </div>
  )
}

/** A hairline-separated strip of readouts. */
export function Readouts({ children }: { readonly children: ReactNode }): ReactNode {
  return <div className="readouts">{children}</div>
}

/** A sparkline drawn from values the endpoint supplied; never synthesised. */
export function Sparkline({
  points,
  width = 132,
  height = 22,
}: {
  readonly points: readonly number[]
  readonly width?: number
  readonly height?: number
}): ReactNode {
  if (points.length < 2) return null
  const max = Math.max(...points)
  const min = Math.min(...points)
  const span = max - min || 1
  const coordinates = points
    .map((point, index) => `${(index / (points.length - 1)) * width},${height - ((point - min) / span) * (height - 3) - 1.5}`)
    .join(' ')
  return (
    <svg className="readout__spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <polyline points={coordinates} fill="none" stroke="var(--afd-accent)" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}
