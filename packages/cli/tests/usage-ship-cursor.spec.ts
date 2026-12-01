// SPDX-License-Identifier: Apache-2.0
/** The restart filter: a cursor skips the shipped prefix without dropping rows at the boundary. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { USAGE_CURSOR_TIMEOUT_MS, rowAfterCursor, usageCursorOf } from '../src/usage-ship-cursor.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('usage ship replay cursor', () => {
  it('ships everything when no cursor was read', () => {
    expect(rowAfterCursor('2026-11-18T01:00:00.000Z', undefined)).toBe(true)
  })

  it('skips rows strictly older than the watermark minus the overlap', () => {
    const cursor = '2026-11-18T13:00:00.000Z'
    expect(rowAfterCursor('2026-11-18T12:59:30.000Z', cursor, 60_000)).toBe(true)
    expect(rowAfterCursor('2026-11-18T12:59:00.000Z', cursor, 60_000)).toBe(true)
    expect(rowAfterCursor('2026-11-18T12:58:00.000Z', cursor, 60_000)).toBe(false)
    expect(rowAfterCursor('2026-11-18T12:30:00.000Z', cursor, 60_000)).toBe(false)
  })

  it('never drops a row with an unparseable instant', () => {
    expect(rowAfterCursor('not-a-date', '2026-11-18T13:00:00.000Z')).toBe(true)
    expect(rowAfterCursor(undefined, '2026-11-18T13:00:00.000Z')).toBe(true)
  })
})

describe('usageCursorOf', () => {
  it('bounds the control-plane read so a stalled server cannot hold the shipper open', async () => {
    const seen: RequestInit[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      seen.push(init)
      return new Response(JSON.stringify({ completedAt: '2026-11-18T13:00:00.000Z' }), { status: 200 })
    })
    await expect(usageCursorOf({ url: 'http://cp.test', token: 't' }))
      .resolves.toBe('2026-11-18T13:00:00.000Z')
    expect(seen).toHaveLength(1)
    // A bound is a fact about the request, not a comment: the init carries an
    // aborted-on-timeout signal, with the default as the constant.
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(USAGE_CURSOR_TIMEOUT_MS).toBe(10_000)
  })

  it('honours a caller override and rejects when the timeout expires', async () => {
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
    }))
    await expect(usageCursorOf({ url: 'http://cp.test', token: 't', timeoutMs: 5 }))
      .rejects.toThrow()
  })
})
