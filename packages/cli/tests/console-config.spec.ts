// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { StartupError } from '../src/diagnostics.ts'
import { consoleGatesOf, defaultConfig } from '../src/config.ts'

/**
 * The console's gate-line knobs (D-C10-8).
 *
 * Four deployment choices: the window, the verdict basis, the bands in percent,
 * and the sample guard. The defaults are the shipped intent; the guard ships at
 * 2 so a quiet development gateway can exercise the element.
 */

function failure(config: Parameters<typeof consoleGatesOf>[0]): StartupError {
  try {
    consoleGatesOf(config)
  } catch (error) {
    if (error instanceof StartupError) return error
    throw error
  }
  throw new Error('expected consoleGatesOf to refuse the configuration')
}

describe('the console gate configuration', () => {
  it('ships the documented defaults', () => {
    expect(consoleGatesOf({})).toEqual({
      windowSeconds: 300,
      basis: 'fault',
      thresholds: { healthyMax: 0.1, watchMax: 1 },
      minSamples: 2,
    })
    expect(defaultConfig().console?.gates).toMatchObject({ minSamples: 2, basis: 'fault' })
  })

  it('resolves a partial section without dropping the defaults', () => {
    expect(consoleGatesOf({ console: { gates: { minSamples: 50 } } })).toEqual({
      windowSeconds: 300,
      basis: 'fault',
      thresholds: { healthyMax: 0.1, watchMax: 1 },
      minSamples: 50,
    })
    expect(consoleGatesOf({
      console: { gates: { basis: 'refusal', thresholds: { watchMax: 2 } } },
    })).toEqual({
      windowSeconds: 300,
      basis: 'refusal',
      thresholds: { healthyMax: 0.1, watchMax: 2 },
      minSamples: 2,
    })
  })

  it('refuses a knob that cannot mean what it says', () => {
    expect(failure({ console: { gates: { windowSeconds: 0 } } }).diagnostic.stage).toBe('config')
    expect(failure({ console: { gates: { windowSeconds: 1.5 } } }).message).toContain('windowSeconds')
    expect(failure({ console: { gates: { basis: 'rate' as 'fault' } } }).message).toContain('basis')
    expect(failure({ console: { gates: { thresholds: { healthyMax: 2, watchMax: 1 } } } }).message)
      .toContain('thresholds')
    expect(failure({ console: { gates: { minSamples: 0 } } }).message).toContain('minSamples')
  })
})
