/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { useMemo } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface PulseRow {
  readonly at: string
}

export interface PulseStripProps {
  /** The records this screen has already loaded — never an invented series. */
  readonly rows: readonly PulseRow[]
  /** Fired with the ISO bounds of the clicked bucket. */
  readonly onPick: (from: string, to: string) => void
  /** Names the source so the strip cannot be mistaken for all traffic. */
  readonly source: string
  /** Says what picking a bucket does, in this screen's terms. */
  readonly hint?: string
  readonly bucketCount?: number
}

interface Bucket {
  readonly from: string
  readonly to: string
  readonly count: number
}

/**
 * A no-query drilldown over the records a screen already holds (H2).
 *
 * The height uses a square-root scale: a spike stays readable without flattening
 * the base load. The strip is explicitly scoped to the loaded window — it is a
 * lens on the table below, never a claim about traffic this screen did not read.
 */
export function PulseStrip({ rows, onPick, source, hint, bucketCount = 24 }: PulseStripProps): ReactNode {
  const { t } = useUiLocale()
  const resolvedHint = hint ?? t('console.component.pulsestrip.pickABucketToNarrowTheTable')
  const buckets = useMemo<readonly Bucket[]>(() => {
    if (rows.length === 0) return []
    const times = rows
      .map(row => Date.parse(row.at))
      .filter(time => Number.isFinite(time))
      .sort((a, b) => a - b)
    if (times.length === 0) return []
    const first = times[0]!
    const last = times[times.length - 1]!
    const width = Math.max(1, Math.ceil((last - first) / bucketCount))
    const counts = new Array<number>(bucketCount).fill(0)
    for (const time of times) {
      const index = Math.min(bucketCount - 1, Math.floor((time - first) / width))
      counts[index] = (counts[index] ?? 0) + 1
    }
    return counts.map((count, index) => ({
      from: new Date(first + index * width).toISOString(),
      to: new Date(first + (index + 1) * width).toISOString(),
      count,
    }))
  }, [rows, bucketCount])

  const max = Math.max(1, ...buckets.map(bucket => bucket.count))

  return (
    <div>
      <div className="pulse-strip">
        {buckets.length === 0
          ? <span className="pulse-strip__empty">{t('console.component.pulsestrip.noTimestampsInTheLoadedRecords')}</span>
          : buckets.map(bucket => (
            <button
              className="pulse-strip__bar"
              key={bucket.from}
              type="button"
              aria-label={t('console.component.pulsestrip.nRecordsFromFromToTo', { n: bucket.count, from: bucket.from, to: bucket.to })}
              title={t('console.component.pulsestrip.nRecords', { n: bucket.count })}
              disabled={bucket.count === 0}
              style={{ height: `${Math.max(2, Math.sqrt(bucket.count / max) * 100)}%` }}
              onClick={() => onPick(bucket.from, bucket.to)}
            />
          ))}
      </div>
      <div className="region__foot">
        <span>{source}</span>
        <span>{resolvedHint}</span>
      </div>
    </div>
  )
}
