// SPDX-License-Identifier: Apache-2.0
/**
 * The live channel's event handling. A telemetry publish is the only event
 * that carries state in the frame: it must update just that cache slot so a
 * 5 s tick does not invalidate the audit read (and write an audit row) every
 * time. Every other frame stays a notification that triggers a refetch.
 */

import { describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { applyLiveEvent } from '../src/app/live.ts'

describe('applyLiveEvent', () => {
  it('applies a telemetry snapshot without a global refetch', () => {
    const client = new QueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const telemetry = { reportedAt: '2026-11-21T10:00:05.000Z', phases: { auth: { entered: 1 } } }

    applyLiveEvent(client, {
      type: 'telemetry.updated',
      data: JSON.stringify({ telemetry }),
    }, () => { void invalidate() })

    expect(client.getQueryData(['telemetry', 'live'])).toEqual({ telemetry })
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('falls back to a refetch for other events', () => {
    const client = new QueryClient()
    const refetch = vi.fn()

    applyLiveEvent(client, {
      type: 'admin.changed',
      data: JSON.stringify({ method: 'POST', path: '/admin/catalog' }),
    }, refetch)

    expect(refetch).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(['telemetry', 'live'])).toBeUndefined()
  })

  it('refetches on a malformed telemetry frame rather than keeping stale numbers', () => {
    const client = new QueryClient()
    const refetch = vi.fn()

    applyLiveEvent(client, { type: 'telemetry.updated', data: '{not json' }, refetch)
    applyLiveEvent(client, { type: 'telemetry.updated', data: '{}' }, refetch)

    expect(refetch).toHaveBeenCalledTimes(2)
  })
})
