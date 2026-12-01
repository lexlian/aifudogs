// SPDX-License-Identifier: Apache-2.0
/**
 * The error-sink branches the broader suites do not reach: the default
 * console writer and Error-valued reports. Every sink is exercised
 * in-process and asserted through the effect it has on its collaborator.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAlertErrorSink,
  createCompositeErrorSink,
  createConsoleErrorSink,
  createMemoryErrorSink,
  createNoopErrorSink,
  createTracingErrorSink,
} from '@aifudogs/gateway-plugin'
import type { ErrorSink, PluginErrorReport, SpanRecord } from '@aifudogs/gateway-plugin'

/** A report with the shape the runtime hands to a sink. */
function report(error: unknown): PluginErrorReport {
  return {
    plugin: 'quote',
    phase: 'route',
    policy: 'fail-open',
    requestId: 'req-77',
    error,
    deliberate: false,
    at: '2026-11-30T00:00:00.000Z',
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('error sink branches', () => {
  it('defaults to console.error and renders an Error as its message', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = report(new Error('upstream exploded'))

    createConsoleErrorSink().report(failed)

    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]?.[0]).toBe(JSON.stringify({
      level: 'error',
      msg: 'gateway plugin failure',
      plugin: 'quote',
      phase: 'route',
      policy: 'fail-open',
      requestId: 'req-77',
      error: 'upstream exploded',
      at: '2026-11-30T00:00:00.000Z',
    }))
  })

  it('renders a non-Error thrown value as a string', () => {
    const lines: string[] = []

    createConsoleErrorSink((line) => { lines.push(line) }).report(report('plain refusal'))

    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      plugin: 'quote',
      phase: 'route',
      error: 'plain refusal',
    })
  })

  it('discards a report without retaining or forwarding it', () => {
    const failed = report('discard me')
    const sink = createNoopErrorSink()

    expect(Object.keys(sink)).toEqual(['report'])
    expect(sink.report(failed)).toBeUndefined()
  })

  it('forwards the report to an alert handler and contains a throwing handler', () => {
    const seen: PluginErrorReport[] = []
    const failed = report('page the operator')
    const sink = createAlertErrorSink((value) => {
      seen.push(value)
      if (seen.length === 1) throw new Error('pager down')
    })

    expect(() => sink.report(failed)).not.toThrow()
    expect(() => sink.report(failed)).not.toThrow()

    expect(seen).toEqual([failed, failed])
  })

  it('records a span carrying the attribution and the classified message', () => {
    const spans: SpanRecord[] = []
    const sink = createTracingErrorSink({ record: (span) => { spans.push(span) } })

    sink.report(report(new Error('fault')))
    sink.report(report('decision'))

    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({
      name: 'gateway.plugin.failure',
      attributes: {
        'gateway.plugin': 'quote',
        'gateway.phase': 'route',
        'gateway.policy': 'fail-open',
        'gateway.request_id': 'req-77',
        'error.message': 'fault',
      },
      at: '2026-11-30T00:00:00.000Z',
    })
    expect(spans[1]?.attributes['error.message']).toBe('decision')
  })

  it('contains a throwing span recorder and keeps recording later reports', () => {
    const spans: SpanRecord[] = []
    const failed = report(new Error('fault'))
    const sink = createTracingErrorSink({
      record: (span) => {
        spans.push(span)
        if (spans.length === 1) throw new Error('exporter down')
      },
    })

    expect(() => sink.report(failed)).not.toThrow()
    expect(() => sink.report(failed)).not.toThrow()

    expect(spans).toHaveLength(2)
    expect(spans[1]).toMatchObject({
      name: 'gateway.plugin.failure',
      attributes: { 'gateway.plugin': 'quote', 'error.message': 'fault' },
    })
  })

  it('fans a report out to every composite sink even when one throws', () => {
    const memory = createMemoryErrorSink()
    const failed = report(new Error('one sink down'))
    const broken: ErrorSink = { report(): void { throw new Error('broken sink') } }
    const sink = createCompositeErrorSink(broken, memory)

    expect(() => sink.report(failed)).not.toThrow()

    expect(memory.reports).toEqual([failed])
  })
})
