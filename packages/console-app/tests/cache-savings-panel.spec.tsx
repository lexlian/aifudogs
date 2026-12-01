// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { Cache } from '../src/screens/Cache.tsx'
import { ApiError } from '../src/lib/api.ts'
import { configureLocale, resetLocale } from '../src/lib/format.ts'
import type { CompressionTelemetry, DataPlaneTelemetry, Session } from '../src/lib/api.ts'

/**
 * The Cache screen's cache-stat panel.
 *
 * It is the first section, driven by the same five live windows Overview
 * offers. A window paints the data plane's counters; an absent block and a
 * refused read render their named states instead of zeros.
 */

const hoisted = vi.hoisted(() => ({
  getCacheEconomics: vi.fn(),
  getCatalog: vi.fn(),
  lintCachePrompt: vi.fn(),
  getLiveTelemetry: vi.fn(),
  spendBreakdown: vi.fn(),
}))

hoisted.getCatalog.mockImplementation(async () => ({
  generatedAt: '2026-11-15T09:00:00.000Z',
  models: [],
  rateCard: null,
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getCacheEconomics: hoisted.getCacheEconomics,
    getCatalog: hoisted.getCatalog,
    lintCachePrompt: hoisted.lintCachePrompt,
    getLiveTelemetry: hoisted.getLiveTelemetry,
    spendBreakdown: hoisted.spendBreakdown,
  }
})

afterEach(() => {
  cleanup()
  resetLocale()
  vi.clearAllMocks()
})

// The live console always applies the server-provided locale before rendering;
// this fixture must do the same or it renders the pre-settings currency code.
beforeEach(() => {
  configureLocale({ currency: 'USD', currencySymbol: '$' })
  hoisted.spendBreakdown.mockResolvedValue({
    window: '5m',
    computedAt: '2026-11-15T09:00:00.000Z',
    orgUnits: [], budgetTags: [], apiKeys: [],
    models: [
      { id: 'chat-large', name: 'chat-large', requests: 10, costMicros: 1_000_000, inputTokens: 0, outputTokens: 0 },
      { id: 'chat-small', name: 'chat-small', requests: 10, costMicros: 500_000, inputTokens: 0, outputTokens: 0 },
    ],
  })
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <Cache />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

const counters: CompressionTelemetry = {
  requests: 120,
  applied: 100,
  skipped: 15,
  degraded: 5,
  tokensBefore: 200_000,
  tokensAfter: 140_000,
  savedRatio: 0.3,
}

const telemetry: DataPlaneTelemetry = {
  reportedAt: '2026-11-15T09:00:00.000Z',
  startedAt: '2026-11-15T08:00:00.000Z',
  windowSeconds: 300,
  windowsCache: {
    '1m': { hits: 2, misses: 8, hitRatio: 0.2, l1: { hits: 1, misses: 9, hitRatio: 0.1 } },
    '5m': { hits: 40, misses: 10, hitRatio: 0.8, l1: { hits: 20, misses: 30, hitRatio: 0.4 } },
    '1h': { hits: 600, misses: 100, hitRatio: 0.9, l1: { hits: 300, misses: 200, hitRatio: 0.6 } },
    '1d': { hits: 40, misses: 10, hitRatio: 0.8, l1: { hits: 20, misses: 30, hitRatio: 0.4 } },
    '1w': { hits: 40, misses: 10, hitRatio: 0.8, l1: { hits: 20, misses: 30, hitRatio: 0.4 } },
  },
  retention: { minuteBuckets: 60, hourBuckets: 24 },
  phases: {},
  providers: {},
  latency: { p50Ms: null, samples: 0 },
  plugins: { failures: 0 },
  fleet: { instances: 1, inFlight: 0 },
  cache: { hits: 999, misses: 1, hitRatio: 0.999 },
  compression: counters,
}

describe('the Cache stat panel', () => {
  it('comes first and shows only cache-related numbers', async () => {
    hoisted.getLiveTelemetry.mockResolvedValueOnce({ telemetry })
    renderScreen()

    const panel = await screen.findByTestId('cache-stats')
    await waitFor(() => expect(panel.textContent).toContain('80.0%'))
    const regions = [...document.querySelectorAll('section.region')].map(section => section.getAttribute('aria-label'))
    expect(regions[0]).toBe('L0 / L1 cache')

    const periods = screen.getByRole('group', { name: 'Cache time window' })
    expect(within(periods).getAllByRole('button').map(button => button.textContent))
      .toEqual(['1 min', '5 min', '1 hr', '1 day', '1 week'])
    expect(within(periods).getByRole('button', { name: '5 min' }).getAttribute('aria-pressed')).toBe('true')

    for (const label of ['Total saved (est.)', 'Saved — L0 (est.)', 'Saved — L1 gateway (est.)', 'L0 lookups', 'L0 hits', 'L0 hit ratio', 'L1 lookups', 'L1 hits', 'L1 hit ratio']) {
      expect(panel.textContent).toContain(label)
    }
    // Three rows of three: savings, L0 counts, L1 counts.
    const rows = panel.querySelectorAll('.readouts')
    expect(rows).toHaveLength(3)
    expect([...rows].map(row => row.querySelectorAll('.readout').length)).toEqual([3, 3, 3])
    expect([...rows[0]!.querySelectorAll('.readout__label')].map(node => node.textContent))
      .toEqual(['Total saved (est.)', 'Saved — L0 (est.)', 'Saved — L1 gateway (est.)'])
    // Average settled request cost is $0.075: 40 L0 hits -> $3.00, 20 L1 hits -> $4.50 total.
    expect(panel.textContent).toContain('$4.50')
    expect(panel.textContent).toContain('$3.00')
    expect(panel.textContent).toContain('$1.50')
    expect(panel.textContent).toContain('never a billed amount')
    expect(panel.textContent).toContain('80.0%')
    expect(panel.textContent).toContain('40.0%')
    // No compression counters or billing rows belong on this card.
    for (const label of ['Compression', 'Applied', 'Skipped', 'Degraded', 'Tokens before', 'Tokens after', 'Billed cost', 'By model']) {
      expect(panel.textContent).not.toContain(label)
    }
  })

  it('changes the counters when another window is selected', async () => {
    hoisted.getLiveTelemetry.mockResolvedValueOnce({ telemetry })
    renderScreen()
    const panel = await screen.findByTestId('cache-stats')
    await waitFor(() => expect(panel.textContent).toContain('40'))

    fireEvent.click(screen.getByRole('button', { name: '1 hr' }))
    expect(screen.getByRole('button', { name: '1 hr' }).getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(within(panel).getByText('600')).toBeDefined())
    expect(panel.textContent).toContain('300')
    expect(panel.textContent).toContain('90.0%')
  })

  it('names the lifetime fallback when a window is not published', async () => {
    hoisted.getLiveTelemetry.mockResolvedValueOnce({
      telemetry: { ...telemetry, windowsCache: undefined },
    })
    renderScreen()
    const panel = await screen.findByTestId('cache-stats')
    expect(await within(panel).findByText(/window not reported/)).toBeTruthy()
    expect(panel.textContent).toContain('999')
  })

  it('names an empty window instead of drawing zeros', async () => {
    hoisted.getLiveTelemetry.mockResolvedValueOnce({
      telemetry: { ...telemetry, windowsCache: undefined, cache: undefined },
    })
    renderScreen()
    const panel = await screen.findByTestId('cache-stats')
    expect(await within(panel).findByText('No cache facts in this window')).toBeTruthy()
  })

  it('renders unobserved cache counts as dashes instead of throwing', async () => {
    hoisted.getLiveTelemetry.mockResolvedValueOnce({
      telemetry: { ...telemetry, windowsCache: undefined, cache: { hits: null, misses: null, hitRatio: null } },
    })
    renderScreen()
    const panel = await screen.findByTestId('cache-stats')
    await waitFor(() => expect(panel.textContent).toContain('L0 lookups'))
    // `num(null)` used to throw and take the whole screen down.
    expect([...panel.querySelectorAll('.readout__value')].map(node => node.textContent))
      .toEqual(['—', '—', '—', '—', '—', '—', '—', '—', '—'])
  })

  it('names a forbidden read rather than an empty panel', async () => {
    hoisted.getLiveTelemetry.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'nope'))
    renderScreen()

    const panel = await screen.findByTestId('cache-stats')
    await waitFor(() => expect(panel.textContent).toContain('not available to your session'))
    expect(panel.textContent).toContain('observability:read')
  })

  it('prices through a name-only model picker with strict filtering', async () => {
    hoisted.getCatalog.mockResolvedValueOnce({
      generatedAt: '2026-11-15T09:00:00.000Z',
      models: [{ id: 'chat-large' }, { id: 'chat-small' }],
      rateCard: null,
    })
    hoisted.getCacheEconomics.mockResolvedValueOnce({
      model: 'chat-small',
      prefixTokens: 10000,
      calls: 5,
      inputPer1M: 1,
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      noCacheMicros: 1000,
      cachedMicros: 500,
      savingsMicros: 500,
      worthwhile: true,
      breakEven: { exact: 3, reads: 3 },
    })
    renderScreen()

    const search = await screen.findByLabelText('Search models')
    const select = screen.getByLabelText('Model') as HTMLSelectElement
    // Both controls are the shared input in the same field, so their width is
    // owned by the CSS stretch rule instead of two matching inline widths.
    expect(search.classList.contains('input')).toBe(true)
    expect(select.classList.contains('input')).toBe(true)
    expect(search.closest('.field')).toBe(select.closest('.field'))
    expect(search.style.width).toBe('')
    expect(select.style.width).toBe('')
    await waitFor(() => expect(Array.from(select.options).map(option => option.textContent)).toEqual(['chat-large', 'chat-small']))
    expect(select.value).toBe('chat-large')

    fireEvent.change(search, { target: { value: 'small' } })
    expect(Array.from(select.options).map(option => option.textContent)).toEqual(['chat-small'])
    expect(select.value).toBe('chat-small')

    fireEvent.click(screen.getByRole('button', { name: 'Advise' }))
    await waitFor(() => expect(hoisted.getCacheEconomics).toHaveBeenCalledWith({ model: 'chat-small', prefixTokens: 10000, calls: 5 }))
    const advice = await screen.findByTestId('cache-advice')
    expect(within(advice).getByText('3 reads').classList.contains('u-mono')).toBe(false)
    // The priced saving is explicitly scoped to L0 and marked as an estimate.
    expect(within(advice).getByText('Saving (L0 est.)')).toBeDefined()
    expect(screen.getByText(/L0 = the provider's native prompt cache/)).toBeDefined()
  })

  it('pages the prefix findings at ten with one neutral chip kind', async () => {
    hoisted.lintCachePrompt.mockResolvedValueOnce({
      clean: false,
      findings: Array.from({ length: 12 }, (_, index) => ({
        kind: 'timestamp',
        text: `{{ts${index}}}`,
        line: index + 1,
        column: 1,
        message: 'volatile',
      })),
    })
    renderScreen()
    fireEvent.change(await screen.findByLabelText('Prompt template'), { target: { value: 'prefix {{ts}}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lint prefix' }))

    const table = await screen.findByTestId('cache-lint-findings')
    await waitFor(() => expect(within(table).getAllByRole('row').length).toBe(11))
    expect(screen.getByText('1 - 10 of 12')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('11 - 12 of 12')).toBeTruthy()
    expect(within(table).getAllByText('timestamp')[0]!.closest('.chip')?.classList.contains('chip--mute')).toBe(true)
  })
})
