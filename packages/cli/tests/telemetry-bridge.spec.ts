// SPDX-License-Identifier: Apache-2.0
/**
 * The data-plane → control-plane telemetry bridge. Two seams, both testable
 * without booting a gateway:
 *
 * - `gatewayMetricsOptionsOf` — the resolved retention the constructor gets;
 * - `startTelemetryBridge` — the off-hot-path restore/drain loop, whose fetch
 *   and metrics are injected so an outage is a test case, not a staging run.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { gatewayMetricsOptionsOf, LIVE_TELEMETRY_INTERVAL_MS, startLiveTelemetryPublisher, startTelemetryBridge } from '../src/serve.ts'
import type { TelemetryHourRow, TelemetryMetrics } from '../src/serve.ts'

const hour = (entered: number): TelemetryHourRow => ({
  hourStart: `2026-11-18T${String(entered).padStart(2, '0')}:00:00.000Z`,
  phases: { auth: { entered, refused: 0, faults: 0 } },
})

/** A metrics double that records what it was handed and drains on demand. */
function metricsDouble() {
  let retired: TelemetryHourRow[] = []
  return {
    setHourRows: vi.fn<(rows: readonly TelemetryHourRow[]) => void>(),
    retiredHours: vi.fn<() => TelemetryHourRow[]>(() => {
      const taken = retired
      retired = []
      return taken
    }),
    retire(...rows: TelemetryHourRow[]): void {
      retired.push(...rows)
    },
  }
}

/** A minimal fetch response; the bridge only reads `ok`, `status` and `json`. */
function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('gatewayMetricsOptionsOf', () => {
  it('hands the resolved gate window and both retentions to GatewayMetrics', () => {
    expect(gatewayMetricsOptionsOf({}, '/cfg/gateway.config.yaml')).toEqual({
      windowSeconds: 300,
      minuteBuckets: 60,
      hourBuckets: 168,
    })
    expect(gatewayMetricsOptionsOf({
      console: { gates: { windowSeconds: 120 }, telemetry: { minuteBuckets: 15, hourBuckets: 48 } },
    }, '/cfg/gateway.config.yaml')).toEqual({
      windowSeconds: 120,
      minuteBuckets: 15,
      hourBuckets: 48,
    })
  })
})

describe('startTelemetryBridge', () => {
  it('restores persisted hours and posts the drained rows off the hot path', async () => {
    vi.useFakeTimers()
    const persisted = [hour(10)]
    const posted: TelemetryHourRow[][] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)).hours as TelemetryHourRow[])
        return response({ accepted: 1 })
      }
      return response({ hours: persisted })
    })
    const metrics = metricsDouble()
    const stop = startTelemetryBridge({
      metrics: metrics as unknown as TelemetryMetrics,
      target: { url: 'http://control:9080/admin/api/', token: 'tok' },
      fetch: fetchMock as unknown as typeof fetch,
      intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(metrics.setHourRows).toHaveBeenCalledWith(persisted)
      expect(fetchMock).toHaveBeenCalledWith(
        'http://control:9080/admin/api/admin/telemetry/hours',
        expect.objectContaining({ headers: { authorization: 'Bearer tok' } }),
      )

      metrics.retire(hour(11))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(posted).toEqual([[hour(11)]])
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://control:9080/admin/api/admin/telemetry/hours',
        expect.objectContaining({
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        }),
      )
    } finally {
      stop()
    }
  })

  it('publishes the still-open hour so a mid-hour restart can restore it', async () => {
    vi.useFakeTimers()
    const posted: TelemetryHourRow[][] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)).hours as TelemetryHourRow[])
        return response({ accepted: 1 })
      }
      return response({ hours: [] })
    })
    const metrics = { ...metricsDouble(), openHourRow: vi.fn(() => hour(12)) }
    const stop = startTelemetryBridge({
      metrics: metrics as unknown as TelemetryMetrics,
      target: { url: 'http://control:9080/admin/api', token: 'tok' },
      fetch: fetchMock as unknown as typeof fetch,
      intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(metrics.openHourRow).toHaveBeenCalled()
      expect(posted).toEqual([[hour(12)]])
    } finally {
      stop()
    }
  })

  it('keeps a failed batch in memory and retries it next interval', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const posted: TelemetryHourRow[][] = []
    let posts = 0
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        posts += 1
        if (posts === 1) return response({ error: { code: 'outage' } }, 503)
        posted.push(JSON.parse(String(init.body)).hours as TelemetryHourRow[])
        return response({ accepted: 1 })
      }
      return response({ hours: [] })
    })
    const metrics = metricsDouble()
    const stop = startTelemetryBridge({
      metrics: metrics as unknown as TelemetryMetrics,
      target: { url: 'http://control:9080/admin/api', token: 'tok' },
      fetch: fetchMock as unknown as typeof fetch,
      intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      metrics.retire(hour(12))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(posts).toBe(1)
      expect(posted).toEqual([])
      // The drain returned nothing the second time, but the failed row is still
      // held in memory: no control-plane outage can drop the in-memory hour.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(posts).toBe(2)
      expect(posted).toEqual([[hour(12)]])
    } finally {
      stop()
    }
  })

  it('retries a failed startup restore instead of giving up on history', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const persisted = [hour(9)]
    let gets = 0
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') return response({ accepted: 0 })
      gets += 1
      return gets === 1 ? response({ error: { code: 'outage' } }, 503) : response({ hours: persisted })
    })
    const metrics = metricsDouble()
    const stop = startTelemetryBridge({
      metrics: metrics as unknown as TelemetryMetrics,
      target: { url: 'http://control:9080/admin/api', token: 'tok' },
      fetch: fetchMock as unknown as typeof fetch,
      intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(metrics.setHourRows).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(metrics.setHourRows).toHaveBeenCalledWith(persisted)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(metrics.setHourRows).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }
  })
})

describe('startLiveTelemetryPublisher', () => {
  it('republishes the current snapshot every five seconds by default', async () => {
    vi.useFakeTimers()
    let version = 0
    const posted: unknown[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      posted.push(JSON.parse(String(init?.body)))
      return response({ accepted: true })
    })
    const stop = startLiveTelemetryPublisher({
      target: { url: 'http://control:9080/admin/api/', token: 'tok' },
      snapshot: () => ({ reportedAt: `t${++version}`, phases: {} }),
      fetch: fetchMock as unknown as typeof fetch,
    })
    try {
      expect(LIVE_TELEMETRY_INTERVAL_MS).toBe(5_000)
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://control:9080/admin/api/admin/telemetry/live',
        expect.objectContaining({
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        }),
      )
      expect(posted).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(LIVE_TELEMETRY_INTERVAL_MS)
      expect(posted).toHaveLength(2)
      expect((posted[1] as { telemetry: { reportedAt: string } }).telemetry.reportedAt).toBe('t2')
    } finally {
      stop()
    }
  })

  it('logs a failed publish and republishes on the next tick', async () => {
    vi.useFakeTimers()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let posts = 0
    const fetchMock = vi.fn(async (): Promise<Response> => {
      posts += 1
      return posts === 1 ? response({ error: 'outage' }, 503) : response({ accepted: true })
    })
    const stop = startLiveTelemetryPublisher({
      target: { url: 'http://control:9080/admin/api', token: 'tok' },
      snapshot: () => ({ reportedAt: 't1', phases: {} }),
      fetch: fetchMock as unknown as typeof fetch,
      intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(errorLog).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(errorLog.mock.calls[0]?.[0]))).toMatchObject({
        type: 'telemetry', event: 'live-publish-failed',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(posts).toBe(2)
    } finally {
      stop()
    }
  })

  it('stops publishing after its cleanup runs', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async (): Promise<Response> => response({ accepted: true }))
    const stop = startLiveTelemetryPublisher({
      target: { url: 'http://control:9080/admin/api', token: 'tok' },
      snapshot: () => ({ reportedAt: 't1', phases: {} }),
      fetch: fetchMock as unknown as typeof fetch,
      intervalMs: 1_000,
    })
    await vi.advanceTimersByTimeAsync(1)
    stop()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
