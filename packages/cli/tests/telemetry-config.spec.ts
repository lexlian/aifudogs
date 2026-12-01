// SPDX-License-Identifier: Apache-2.0
/**
 * The request-path retention resolver.
 *
 * Two numbers, two consumers: the data plane sizes its in-memory minute ring
 * with `minuteBuckets`, the control plane prunes its persisted hour rows with
 * `hourBuckets`. They resolve together so neither side can drift into a silent
 * different retention.
 */

import { describe, expect, it } from 'vitest'
import { consoleTelemetryOf } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/** Refuse a configuration and hand back the structured diagnostic. */
function failure(config: Parameters<typeof consoleTelemetryOf>[0], path?: string): StartupError {
  try {
    consoleTelemetryOf(config, path)
  } catch (error) {
    if (error instanceof StartupError) return error
    throw error
  }
  throw new Error('expected consoleTelemetryOf to refuse the configuration')
}

describe('consoleTelemetryOf', () => {
  it('ships the documented defaults', () => {
    expect(consoleTelemetryOf({})).toEqual({ minuteBuckets: 60, hourBuckets: 168 })
    expect(consoleTelemetryOf({ console: {} })).toEqual({ minuteBuckets: 60, hourBuckets: 168 })
  })

  it('resolves a partial section without dropping the other default', () => {
    expect(consoleTelemetryOf({ console: { telemetry: { hourBuckets: 24 } } })).toEqual({
      minuteBuckets: 60,
      hourBuckets: 24,
    })
    expect(consoleTelemetryOf({ console: { telemetry: { minuteBuckets: 30 } } })).toEqual({
      minuteBuckets: 30,
      hourBuckets: 168,
    })
  })

  it('accepts the boundary values', () => {
    expect(consoleTelemetryOf({ console: { telemetry: { minuteBuckets: 1, hourBuckets: 1 } } }))
      .toEqual({ minuteBuckets: 1, hourBuckets: 1 })
    expect(consoleTelemetryOf({ console: { telemetry: { minuteBuckets: 7 * 24 * 60, hourBuckets: 365 * 24 } } }))
      .toEqual({ minuteBuckets: 7 * 24 * 60, hourBuckets: 365 * 24 })
  })

  it('refuses a bucket count that cannot mean what it says', () => {
    for (const minuteBuckets of [0, -1, 1.5, Number.NaN, 7 * 24 * 60 + 1]) {
      expect(failure({ console: { telemetry: { minuteBuckets } } }).message).toContain('minuteBuckets')
    }
    for (const hourBuckets of [0, -1, 1.5, Number.NaN, 365 * 24 + 1]) {
      expect(failure({ console: { telemetry: { hourBuckets } } }).message).toContain('hourBuckets')
    }
  })

  it('names the source file in the diagnostic', () => {
    const error = failure({ console: { telemetry: { hourBuckets: 0 } } }, '/deploy/gateway.config.yaml')
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.path).toBe('/deploy/gateway.config.yaml')
  })
})
