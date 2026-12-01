// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { PulseStrip } from '../src/components/ui/PulseStrip.tsx'

describe('the pulse strip', () => {
  it('buckets only the records it was given, and names its source', () => {
    cleanup()
    render(
      <PulseStrip
        rows={[
          { at: '2026-11-18T10:00:00Z' },
          { at: '2026-11-18T10:00:01Z' },
          { at: '2026-11-18T10:00:02Z' },
        ]}
        onPick={vi.fn()}
        source="the records currently loaded"
        bucketCount={3}
      />,
    )
    const bars = screen.getAllByRole('button')
    expect(bars).toHaveLength(3)
    const counts = bars.map(bar => Number(bar.getAttribute('aria-label')?.split(' ')[0]))
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(3)
    expect(screen.getByText('the records currently loaded')).toBeTruthy()
    expect(screen.getByText('pick a bucket to narrow the table')).toBeTruthy()
  })

  it('names an empty strip instead of drawing a fabricated series', () => {
    cleanup()
    render(<PulseStrip rows={[]} onPick={vi.fn()} source="the records currently loaded" />)
    expect(screen.getByText('no timestamps in the loaded records')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('hands the clicked bucket bounds to the caller', () => {
    cleanup()
    const onPick = vi.fn()
    render(
      <PulseStrip
        rows={[{ at: '2026-11-18T10:00:00Z' }, { at: '2026-11-18T10:01:00Z' }]}
        onPick={onPick}
        source="the records currently loaded"
        bucketCount={2}
      />,
    )
    screen.getAllByRole('button')[0]!.click()
    expect(onPick).toHaveBeenCalledTimes(1)
    const [from, to] = onPick.mock.calls[0] as [string, string]
    expect(Date.parse(from)).toBeLessThan(Date.parse(to))
    expect(from.startsWith('2026-11-18T10:00')).toBe(true)
  })
})
