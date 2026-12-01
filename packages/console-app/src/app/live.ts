/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The console's live channel.
 *
 * The control plane exposes a cookie-authenticated SSE stream at
 * `/admin/api/admin/events`. The stream is a notification channel, not a state
 * transfer: an event invalidates the queries, and the panels refetch from the
 * routes that own the truth. A missed event costs freshness, not correctness.
 *
 * `EventSource` cannot send the CSRF/`Last-Event-ID` headers and is not used;
 * the stream is read through `fetch` + `ReadableStream`, the same discipline
 * the gateway applies to an upstream stream.
 */

import { useEffect, useRef, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { OPERATIONS } from '../lib/generated/operations.ts'

export interface LiveState {
  readonly connected: boolean
  readonly lastEventAt: number | null
  readonly error: string | null
}

const ENDPOINT = OPERATIONS.readAdminEvents.path

/** Subscribe to control-plane events and call `onEvent` with each one. */
export function useLiveChannel(onEvent: (event: SseEvent) => void): LiveState {
  const handler = useRef(onEvent)
  useEffect(() => { handler.current = onEvent }, [onEvent])
  const [state, setState] = useState<LiveState>({ connected: false, lastEventAt: null, error: null })

  useEffect(() => {
    let stopped = false
    let controller: AbortController | null = null
    let attempt = 0
    let lastEventId = ''
    let retryTimer: number | undefined

    const schedule = (): void => {
      if (stopped) return
      attempt += 1
      const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))
      const delay = base + Math.round(Math.random() * 250)
      retryTimer = window.setTimeout(() => { void connect() }, delay)
    }

    const connect = async (): Promise<void> => {
      if (stopped) return
      controller = new AbortController()
      try {
        const response = await fetch(ENDPOINT, {
          credentials: 'same-origin',
          headers: {
            accept: 'text/event-stream',
            ...(lastEventId.length > 0 ? { 'last-event-id': lastEventId } : {}),
          },
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        if (response.body === null) throw new Error('the event stream has no body')
        attempt = 0
        setState({ connected: true, lastEventAt: Date.now(), error: null })
        // A reconnect refetches; there is no durable replay log. The shell
        // distinguishes this from a named event so a snapshot can be re-read.
        handler.current({ type: 'connected', data: '' })

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!stopped) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const event = parseBlock(block)
            if (event.id !== undefined) lastEventId = event.id
            if (event.data.length > 0) {
              setState({ connected: true, lastEventAt: Date.now(), error: null })
              if (event.type !== 'ready') handler.current(event)
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
        throw new Error('the event stream ended')
      } catch (error) {
        if (stopped) return
        setState(current => ({
          connected: false,
          lastEventAt: current.lastEventAt,
          error: error instanceof Error ? error.message : 'the event stream is unavailable',
        }))
        schedule()
      }
    }

    const onPageHide = (): void => {
      stopped = true
      controller?.abort()
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    }
    const onPageShow = (event: PageTransitionEvent): void => {
      // A bfcache restore resumes a frozen page whose stream was aborted.
      if (event.persisted) window.location.reload()
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)

    void connect()
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      stopped = true
      controller?.abort()
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    }
  }, [])

  return state
}

export interface SseEvent {
  readonly id?: string
  readonly type: string
  readonly data: string
}

/**
 * Apply one live event to the query cache. A telemetry publish carries its
 * snapshot in the frame, so it updates just that cache slot; a 5 s tick must
 * not invalidate every query (an audit refetch writes an audit row). Anything
 * else — including a malformed telemetry frame — falls back to a refetch.
 */
export function applyLiveEvent(queryClient: QueryClient, event: SseEvent, refetch: () => void): void {
  if (event.type === 'telemetry.updated' && event.data.length > 0) {
    try {
      const payload = JSON.parse(event.data) as { telemetry?: unknown }
      if (payload.telemetry !== undefined && typeof payload.telemetry === 'object' && payload.telemetry !== null) {
        queryClient.setQueryData(['telemetry', 'live'], { telemetry: payload.telemetry })
        return
      }
    } catch {
      // A broken frame must not strand the panels on old numbers.
    }
  }
  refetch()
}

/**
 * Parse one SSE block. Unknown fields are ignored, as the event contract
 * requires. CRLF line endings are normalised here, matching the status page's
 * reader: the `\n\n` frame boundary means a CRLF stream is not framed by either
 * reader today, so this changes no shipped value — it keeps the two block
 * parsers identical for the conformance corpus.
 */
export function parseBlock(block: string): SseEvent {
  let id: string | undefined
  let type = 'message'
  const data: string[] = []
  for (const raw of block.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith(':')) continue
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const field = line.slice(0, colon)
    const value = line.slice(colon + 1).replace(/^ /, '')
    if (field === 'id') id = value
    else if (field === 'event') type = value
    else if (field === 'data') data.push(value)
  }
  return { ...(id !== undefined ? { id } : {}), type, data: data.join('\n') }
}
