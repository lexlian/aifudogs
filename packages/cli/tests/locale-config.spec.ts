// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { isValidTimeZone, systemTimezone } from '@aifudogs/gateway-budget'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  DEFAULT_CONFIG_PATH,
  defaultConfig,
  loadConfig,
  redactConfig,
  resolveLocale,
} from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * Gateway-level timezone and currency.
 *
 * Both fields are presentation facts over unchanged integer micro-USD amounts:
 * the timezone where the host clock would be read, the currency as a display
 * label. A bad value is a named StartupError, never a silent fallback.
 */

beforeAll(async () => {
  await initI18n('en')
})

/** Capture the startup error a call raised. */
function failure(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

/** A config file at the repository root, addressed from this test file. */
function repoConfig(name: string): string {
  return fileURLToPath(new URL(`../../../${name}`, import.meta.url))
}

describe('the gateway locale configuration', () => {
  it('resolves the OS timezone and USD when both fields are absent', () => {
    expect(resolveLocale({})).toEqual({
      timezone: systemTimezone(),
      currency: 'USD',
      currencySymbol: '$',
    })
    // `config dump` shows the effective defaults, so they must resolve the same.
    const defaults = defaultConfig()
    expect(defaults).toMatchObject({ timezone: systemTimezone(), currency: 'USD' })
    expect(resolveLocale(defaults)).toEqual({
      timezone: systemTimezone(),
      currency: 'USD',
      currencySymbol: '$',
    })
  })

  it('resolves an explicit IANA zone and CNY', () => {
    expect(resolveLocale({ timezone: 'Europe/Berlin', currency: 'CNY' })).toEqual({
      timezone: 'Europe/Berlin',
      currency: 'CNY',
      currencySymbol: '¥',
    })
    expect(resolveLocale({ timezone: 'Asia/Shanghai', currency: 'USD' }).currencySymbol)
      .toBe('$')
  })

  it('falls back to the OS timezone for an empty string', () => {
    expect(resolveLocale({ timezone: '' })).toEqual({
      timezone: systemTimezone(),
      currency: 'USD',
      currencySymbol: '$',
    })
  })

  it('refuses an invalid IANA timezone with a structured startup error', () => {
    const error = failure(() => resolveLocale({ timezone: 'Mars/Olympus' }))
    expect(error.diagnostic).toMatchObject({
      stage: 'config',
      path: DEFAULT_CONFIG_PATH,
      expected: 'an IANA timezone name (e.g. Asia/Shanghai)',
      received: 'Mars/Olympus',
      resolvedConfig: DEFAULT_CONFIG_PATH,
    })
    expect(error.diagnostic.next).toContain('timezone')
    // The caller's path reaches the diagnostic, not the default.
    const custom = 'config/examples/dev/gateway.config.yaml'
    expect(failure(() => resolveLocale({ timezone: 'Mars/Olympus' }, custom)).diagnostic.path)
      .toBe(custom)
    // One shared validity rule: every rejected zone is rejected by the budget helper.
    for (const zone of ['Mars/Olympus', 'Not/AZone', 'GMT+99', 'undefined']) {
      expect(isValidTimeZone(zone)).toBe(false)
      expect(() => resolveLocale({ timezone: zone })).toThrow()
    }
    for (const zone of ['UTC', 'America/New_York', 'Asia/Shanghai', 'Australia/Lord_Howe']) {
      expect(isValidTimeZone(zone)).toBe(true)
      expect(resolveLocale({ timezone: zone }).timezone).toBe(zone)
    }
  })

  it('refuses a currency other than USD or CNY with a structured startup error', () => {
    const error = failure(() => resolveLocale({ currency: 'EUR' as 'USD' }))
    expect(error.diagnostic).toMatchObject({
      stage: 'config',
      path: DEFAULT_CONFIG_PATH,
      expected: '"USD" or "CNY"',
      received: 'EUR',
      resolvedConfig: DEFAULT_CONFIG_PATH,
    })
    expect(error.diagnostic.next).toContain('currency')
  })

  it('resolves a config loaded from the shipped dev example', () => {
    const loaded = loadConfig(repoConfig('config/examples/dev/gateway.config.yaml'))
    expect(loaded.found).toBe(true)
    expect(loaded.config.timezone).toBe('UTC')
    expect(loaded.config.currency).toBe('USD')
    expect(resolveLocale(loaded.config, loaded.path)).toEqual({
      timezone: 'UTC',
      currency: 'USD',
      currencySymbol: '$',
    })
  })

  it('resolves the committed config to the OS zone and USD (the documented default)', () => {
    const loaded = loadConfig(repoConfig('config/gateway.config.yaml'))
    expect(loaded.found).toBe(true)
    expect(resolveLocale(loaded.config, loaded.path)).toEqual({
      timezone: systemTimezone(),
      currency: 'USD',
      currencySymbol: '$',
    })
  })

  it('keeps both fields visible through redaction', () => {
    const redacted = redactConfig({
      ...defaultConfig(),
      timezone: 'Asia/Shanghai',
      currency: 'CNY',
      apiKey: 'sk-gw-topsecret',
    })
    expect(redacted.timezone).toBe('Asia/Shanghai')
    expect(redacted.currency).toBe('CNY')
    // The recursion still redacts real secrets around them.
    expect(redacted.apiKey).toBe('[redacted]')
  })
})
