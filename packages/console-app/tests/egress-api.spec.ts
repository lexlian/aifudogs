// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readEgressRecord, searchEgress } from '../src/lib/api.ts'

/**
 * The egress-results client.
 *
 * The screen's URL is the searched state, so the client must send exactly the
 * filters the operator submitted and omit the ones they cleared. The detail
 * path is the `{seq}` template, not a query parameter.
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A JSON response with the given status. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const page = {
  chainId: 'inference',
  entries: [],
  matched: 0,
  scanned: 0,
  limit: 50,
  offset: 0,
  more: false,
}

/** Parse the request URL a mocked fetch saw. */
function urlOf(call: readonly unknown[] | undefined): URL {
  return new URL(String(call?.[0]), 'http://console.test')
}

describe('the egress client', () => {
  it('sends the filters it was given and omits the rest', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(page))
    vi.stubGlobal('fetch', fetchMock)

    await searchEgress({
      q: 'alice',
      status: ['blocked', 'revised'],
      since: '2026-11-17T09:00:00.000Z',
      key: 'key-a',
      limit: 25,
    })

    const url = urlOf(fetchMock.mock.calls[0])
    expect(url.pathname).toBe('/admin/api/admin/egress')
    expect(url.searchParams.get('q')).toBe('alice')
    expect(url.searchParams.get('status')).toBe('blocked,revised')
    expect(url.searchParams.get('since')).toBe('2026-11-17T09:00:00.000Z')
    expect(url.searchParams.get('key')).toBe('key-a')
    expect(url.searchParams.get('limit')).toBe('25')
    expect(url.searchParams.has('until')).toBe(false)
    expect(url.searchParams.has('degraded')).toBe(false)
    expect(url.searchParams.has('offset')).toBe(false)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })

  it('sends degraded only when it is true', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(page))
    vi.stubGlobal('fetch', fetchMock)

    await searchEgress({ degraded: true })
    expect(urlOf(fetchMock.mock.calls[0]).searchParams.get('degraded')).toBe('true')

    await searchEgress({ degraded: false })
    expect(urlOf(fetchMock.mock.calls[1]).searchParams.has('degraded')).toBe(false)
  })

  it('reads one record through the seq template', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({
      chainId: 'inference',
      entry: { seq: 7 },
      record: { seq: 7 },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await readEgressRecord(7)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/admin/api/admin/egress/7')
  })
})
