// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { retryConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * The retry section's validation (D67).
 *
 * The retry budget is configuration, so a typo must be a startup diagnostic
 * rather than a silently ignored number. A non-retry class (`server`, `auth`,
 * …) is rejected too: the table decides *what* retries, the config decides
 * *how much*.
 */

beforeAll(async () => {
  await initI18n('en')
})

/** The smallest config that carries a retry section. */
function config(retry: CliConfig['retry']): CliConfig {
  return { host: '127.0.0.1', port: 0, ...(retry !== undefined ? { retry } : {}) }
}

describe('the retry config (D67)', () => {
  it('accepts the shipped shape', () => {
    const retry = {
      attempts: 3,
      totalTimeoutMs: 10_000,
      maxRetryAfterMs: 5_000,
      classes: { 'rate-limited': { attempts: 2, initialDelayMs: 100, maxDelayMs: 1_000, jitterRatio: 0.2 } },
    }
    expect(retryConfig(config(retry))).toEqual(retry)
  })

  it('returns undefined when the section is absent', () => {
    expect(retryConfig(config(undefined))).toBeUndefined()
  })

  it('rejects an attempt count above the cap', () => {
    expect(() => retryConfig(config({ attempts: 21 }))).toThrow(StartupError)
  })

  it('rejects a negative attempt count', () => {
    expect(() => retryConfig(config({ attempts: -1 }))).toThrow(StartupError)
  })

  it('rejects a non-retry failure class', () => {
    expect(() => retryConfig(config({ classes: { server: { attempts: 2 } } }))).toThrow(StartupError)
  })

  it('rejects a jitter ratio outside 0–1', () => {
    expect(() => retryConfig(config({ classes: { 'rate-limited': { jitterRatio: 2 } } }))).toThrow(StartupError)
  })

  it('rejects a non-boolean enabled flag', () => {
    expect(() => retryConfig(config({ enabled: 'yes' as unknown as boolean }))).toThrow(StartupError)
  })
})
