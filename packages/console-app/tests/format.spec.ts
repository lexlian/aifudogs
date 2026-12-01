// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import { configureLocale, currencySymbol, modelAddress, money, microsFromUsd, num, resetLocale, usd, usdFromMicros, usdPerMillion, when } from '../src/lib/format.ts'

afterEach(() => {
  resetLocale()
})

describe('the money formatting', () => {
  it('keeps integer micro-USD end to end', () => {
    // Before settings load the display unit is a code, never a guessed glyph.
    expect(money(1_234_567_890)).toBe('USD1,234.57')
    expect(microsFromUsd('80.00')).toBe(80_000_000)
    expect(microsFromUsd('0.125')).toBe(125_000)
    expect(usdFromMicros(80_000_000)).toBe('80.00')
    expect(usdPerMillion(2.5)).toBe('USD2.50')
  })

  it('formats counts and refuses a NaN conversion', () => {
    expect(num(1_234_567)).toBe('1,234,567')
    expect(microsFromUsd('not a number')).toBe(0)
  })

  it('composes only the pinned model address, never a virtual-model namespace', () => {
    expect(modelAddress('azure-us', 'gpt-4o')).toBe('azure-us/gpt-4o')
  })

  it('formats one timestamp at both precisions with one absence rule', () => {
    const iso = '2026-11-18T09:05:07.123Z'
    expect(when(iso)).toBe('2026-11-18 09:05')
    expect(when(iso, 'second')).toBe('2026-11-18 09:05:07')
    expect(when(undefined)).toBe('—')
    expect(when(null, 'second')).toBe('—')
    expect(when('')).toBe('—')
  })
})

describe('the configured locale', () => {
  it('switches only the displayed symbol, never the stored micro-USD', () => {
    expect(usd(1_234_567_890)).toBe('USD1,234.57')
    expect(usdPerMillion(2.5)).toBe('USD2.50')

    configureLocale({ currency: 'CNY', currencySymbol: '¥' })
    expect(money(1_234_567_890)).toBe('¥1,234.57')
    expect(usdPerMillion(2.5)).toBe('¥2.50')
    expect(usd(1_000_000, 0)).toBe('¥1')
    // The editable amount stays a plain numeric string in either unit.
    expect(usdFromMicros(80_000_000)).toBe('80.00')
  })

  it('exposes the configured symbol for unit-only column headings', () => {
    expect(currencySymbol()).toBe('USD')
    configureLocale({ currency: 'CNY', currencySymbol: '¥' })
    expect(currencySymbol()).toBe('¥')
    resetLocale()
    expect(currencySymbol()).toBe('USD')
  })

  it('shows the currency code, never a guessed glyph, until the symbol loads', () => {
    configureLocale({ currency: 'CNY' })
    expect(currencySymbol()).toBe('CNY')
    expect(money(1_000_000)).toBe('CNY1.00')
    expect(usdPerMillion(2.5)).toBe('CNY2.50')
  })

  it('renders timestamps in the configured IANA zone at both precisions', () => {
    const iso = '2026-11-18T09:05:07.123Z'
    configureLocale({ timezone: 'Asia/Shanghai' })
    expect(when(iso)).toBe('2026-11-18 17:05')
    expect(when(iso, 'second')).toBe('2026-11-18 17:05:07')

    // A zone behind UTC keeps the same shape even across the date boundary.
    configureLocale({ timezone: 'America/Los_Angeles' })
    expect(when(iso)).toBe('2026-11-18 01:05')
    expect(when(iso, 'second')).toBe('2026-11-18 01:05:07')

    // Absence keeps its one rule regardless of the zone.
    expect(when(undefined)).toBe('—')
    expect(when(null, 'second')).toBe('—')
    expect(when('')).toBe('—')
  })

  it('falls back to the raw ISO slice for an unparseable timestamp', () => {
    configureLocale({ timezone: 'UTC' })
    expect(when('not-a-date')).toBe('not-a-date')
  })

  it('restores the built-in defaults on reset', () => {
    configureLocale({ currency: 'CNY', currencySymbol: '¥', timezone: 'Asia/Shanghai' })
    resetLocale()
    expect(money(1_000_000)).toBe('USD1.00')
    expect(when('2026-11-18T09:05:07.123Z')).toBe('2026-11-18 09:05')
  })
})
