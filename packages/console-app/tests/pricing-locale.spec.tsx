// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

/**
 * The per-1M rate cell is the one place that decides how a stored number
 * renders. It must show three decimals, keep the stored fourth in the title,
 * and mark a converted value with `≈` rather than pretending it is exact.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { configureLocale, resetLocale } from '../src/lib/format.ts'
import {
  effectiveRate,
  formatRate,
  rateCell,
  rateDate,
  spendCell,
  spendText,
  withCaption,
} from '../src/lib/pricing-catalog.ts'
import type { CatalogItem, PricingSettings } from '../src/lib/pricing-catalog.ts'

const settings: PricingSettings = {
  currency: 'CNY',
  currencies: ['USD', 'CNY'],
  baseCurrency: 'USD',
  exchange: 6.7,
  source: 'console',
  asOf: '2026-11-27T00:00:00.000Z',
}

const priced: CatalogItem = {
  id: 'mock-chat',
  billingCurrency: 'USD',
  state: 'same',
  lists: {
    USD: { currency: 'USD', origin: 'upstream', sourceId: 'upstream@USD', rates: { input: 2.5, output: 5, cacheWrite: 0.0625 } },
  },
}

afterEach(() => resetLocale())

describe('the per-1M rate cell', () => {
  it('shows three decimals with the currency glyph and keeps the stored fourth in the title', () => {
    const cell = formatRate(0.0625, 'USD')
    expect(cell.text).toBe('$0.063')
    expect(cell.title).toBe('0.0625 per 1M stored')
  })

  it('uses the currency code when no symbol is declared', () => {
    expect(formatRate(2.5).text).toBe('2.500')
  })

  it('writes a dash and the unpriced reason for an absent rate', () => {
    expect(formatRate(undefined).text).toBe('—')
    expect(formatRate(undefined).title).toContain('unpriced')
  })

  it('shortens a date to the day and month used in tooltips', () => {
    expect(rateDate(settings.asOf)).toBe('27 Nov')
  })

  it('converts only when the pair has an effective rate', () => {
    expect(effectiveRate(settings, 'USD', 'CNY')).toBe(6.7)
    expect(effectiveRate(settings, 'CNY', 'USD')).toBeCloseTo(1 / 6.7)
    expect(effectiveRate(settings, 'USD', 'USD')).toBe(1)
    expect(effectiveRate({ ...settings, exchange: undefined }, 'USD', 'CNY')).toBeUndefined()
  })

  it('marks a reporting-mode conversion with an approximate sign and names the rate and date', () => {
    const cell = rateCell(priced, 'input', 'reporting', settings)
    expect(cell.text).toBe('≈¥16.750')
    expect(cell.converted).toBe(true)
    expect(cell.title).toContain('1 USD = 6.70 CNY (27 Nov)')
  })

  it('never converts an exact billing-mode cell', () => {
    const cell = rateCell(priced, 'input', 'billing', settings)
    expect(cell.text).toBe('$2.500')
    expect(cell.converted).toBe(false)
  })
})

describe('live spend and budget totals', () => {
  it('converts a total at the effective rate with an approximate sign and a dated caption', () => {
    const cell = spendCell(7_000_000, 'USD', 'CNY', settings)
    expect(cell.converted).toBe(true)
    expect(cell.text).toBe('≈¥46.90')
    expect(cell.caption).toBe('1 USD = 6.70 CNY (27 Nov)')
  })

  it('keeps the exact money format when the total is already in the reporting currency', () => {
    configureLocale({ currency: 'CNY', currencySymbol: '¥' })
    expect(spendCell(7_000_000, 'CNY', 'CNY', settings)).toEqual({ text: '¥7.00', converted: false })
  })

  it('never guesses a rate when settings or the pair are absent', () => {
    expect(spendCell(7_000_000, 'USD', 'CNY', undefined).converted).toBe(false)
    expect(spendCell(7_000_000, 'USD', 'CNY', { ...settings, exchange: undefined }).converted).toBe(false)
  })

  it('appends a caption once, beside the amount it explains', () => {
    expect(withCaption('$7.00', undefined)).toBe('$7.00')
    expect(withCaption('≈¥46.90', '1 USD = 6.70 CNY (27 Nov)'))
      .toBe('≈¥46.90 · 1 USD = 6.70 CNY (27 Nov)')
  })

  it('renders a converted table total without the rate/date label', () => {
    const text = spendText(7_000_000, 'USD', 'CNY', settings)
    expect(text).toBe('≈¥46.90')
    expect(text).not.toContain('1 USD')
    expect(text).not.toContain('27 Nov')
  })
})
