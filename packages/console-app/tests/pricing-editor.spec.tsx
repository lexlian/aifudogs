// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

/**
 * The authored price catalog screen.
 *
 * The behaviour under test is the three-section reading order and the rule that a
 * mode changes what you see, never what you store. Every mutation lands in a
 * draft, so a test that "changes the numbers" must also prove that no write
 * went out until Publish.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import type { CatalogSnapshot, Session } from '../src/lib/api.ts'
import { resetLocale } from '../src/lib/format.ts'
import { reset as resetWorkspace } from '../src/lib/provider-workspace.ts'
import type { CatalogDocument, PricingSettings, SourceRow } from '../src/lib/pricing-catalog.ts'
import { MATRIX_WIDTHS, Pricing, SOURCE_READ_TIMEOUT_MS } from '../src/screens/Pricing.tsx'

// jsdom has no native <dialog>; the shared Dialog primitive calls showModal().
HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }

const hoisted = vi.hoisted(() => ({
  getCatalog: vi.fn(),
  getPriceCatalog: vi.fn(),
  getRegistryBundle: vi.fn(),
  getRegistryDraft: vi.fn(),
  publishRegistry: vi.fn(),
  publishCatalog: vi.fn(),
  listVirtualModels: vi.fn(),
  readPricingSettings: vi.fn(),
  writePricingSettings: vi.fn(),
  listPriceSources: vi.fn(),
  readPriceCatalogDocument: vi.fn(),
  readPriceSourceRates: vi.fn(),
  activatePriceSource: vi.fn(),
  syncPriceCatalog: vi.fn(),
  saveCatalogDraft: vi.fn(),
  search: {} as Record<string, string>,
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getCatalog: hoisted.getCatalog,
    getPriceCatalog: hoisted.getPriceCatalog,
    getRegistryBundle: hoisted.getRegistryBundle,
    getRegistryDraft: hoisted.getRegistryDraft,
    publishRegistry: hoisted.publishRegistry,
    listVirtualModels: hoisted.listVirtualModels,
  }
})

vi.mock('../src/lib/pricing-catalog-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/pricing-catalog-api.ts')>()
  return {
    ...actual,
    readPricingSettings: hoisted.readPricingSettings,
    writePricingSettings: hoisted.writePricingSettings,
    listPriceSources: hoisted.listPriceSources,
    readPriceCatalogDocument: hoisted.readPriceCatalogDocument,
    publishCatalog: hoisted.publishCatalog,
    readPriceSourceRates: hoisted.readPriceSourceRates,
    activatePriceSource: hoisted.activatePriceSource,
    syncPriceCatalog: hoisted.syncPriceCatalog,
    saveCatalogDraft: hoisted.saveCatalogDraft,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => (options: { readonly search?: (previous: Record<string, string>) => Record<string, string> }) => {
      if (typeof options.search === 'function') hoisted.search = options.search(hoisted.search)
    },
    useSearch: () => hoisted.search,
  }
})

const catalog: CatalogSnapshot = {
  generatedAt: '2026-11-18T00:00:00.000Z',
  models: [
    { id: 'gpt-4o', state: 'active', priceSource: 'catalog', targets: [{ provider: 'openai', weight: 1 }] },
    { id: 'claude-3', state: 'active', priceSource: 'catalog', targets: [{ provider: 'anthropic', weight: 1 }] },
    { id: 'local-chat', state: 'active', targets: [{ provider: 'omlx', weight: 1 }] },
  ],
  providers: [
    { id: 'openai', baseUrl: 'https://api.openai.com/v1', credentialRef: 'OPENAI_API_KEY' },
    { id: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', credentialRef: 'ANTHROPIC_KEY' },
    { id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1', credentialRef: 'OMLX_KEY' },
  ],
  rateCard: null,
}

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

const settings: PricingSettings = {
  currency: 'CNY',
  currencies: ['USD', 'CNY'],
  baseCurrency: 'USD',
  exchange: 6.7,
  source: 'console',
  asOf: '2026-11-27T00:00:00.000Z',
}

const sources: readonly SourceRow[] = [
  { id: 'upstream', kind: 'website', loader: 'website', currency: 'USD', state: 'active', health: 'live', selected: true, models: 182, prices: 364, lastUpdate: '2026-11-27T06:00:00.000Z', comment: 'live' },
  { id: 'contract-2026', kind: 'file', loader: 'file', currency: 'CNY', state: 'inactive', health: 'never', selected: false, models: null, prices: null },
  { id: 'genai-prices', kind: 'file', loader: 'genai-prices', currency: 'USD', state: 'inactive', health: 'never', selected: false, models: null, prices: null },
]

/** Two priced models, one with a stale calculated list, plus one unpriced row. */
const document: CatalogDocument = {
  generation: 12,
  source: 'upstream',
  author: 'ada',
  publishedAt: '2026-11-27T00:00:00.000Z',
  digest: 'abc123def456',
  totalModels: 3,
  items: [
    {
      id: 'gpt-4o',
      sku: 'openai/gpt-4o/standard',
      billingCurrency: 'USD',
      state: 'draft',
      lists: {
        USD: { currency: 'USD', origin: 'upstream', sourceId: 'upstream@USD', version: 'v42', digest: 'abc123def4567890', rates: { input: 2.5, output: 10, cacheRead: 0.125, cacheWrite: 1.25 } },
        CNY: {
          currency: 'CNY', origin: 'calculated', sourceId: 'upstream@USD', rates: { input: 16.75, output: 67 },
          calculatedFrom: { from: 'USD', rate: 6.7, asOf: '2026-11-20T00:00:00.000Z', generation: 10 },
        },
      },
    },
    {
      id: 'claude-3',
      billingCurrency: 'CNY',
      state: 'same',
      lists: {
        CNY: { currency: 'CNY', origin: 'contract', sourceId: 'contract-2026', rates: { input: 16.1, output: 64.4 } },
        USD: { currency: 'USD', origin: 'registry', sourceId: 'registry (v42)', rates: { input: 24, output: 96 } },
      },
    },
    { id: 'local-chat', billingCurrency: 'USD', state: 'unpriced', lists: {} },
  ],
}

function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <Pricing />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

async function ready(): Promise<HTMLElement> {
  const region = screen.getByRole('region', { name: 'Model prices' })
  await within(region).findByRole('table')
  return region
}

beforeEach(() => {
  hoisted.search = {}
  hoisted.getCatalog.mockImplementation(async () => catalog)
  hoisted.getPriceCatalog.mockImplementation(async () => ({ source: 'bundle', stale: false }))
  hoisted.getRegistryBundle.mockImplementation(async () => ({ generation: 12 }))
  hoisted.getRegistryDraft.mockImplementation(async () => null)
  hoisted.publishRegistry.mockImplementation(async () => ({ generation: 13 }))
  hoisted.publishCatalog.mockImplementation(async () => ({ activeGeneration: 13, loadedGeneration: 13 }))
  hoisted.listVirtualModels.mockImplementation(async () => ({ virtualModels: [] }))
  hoisted.readPricingSettings.mockImplementation(async () => settings)
  hoisted.writePricingSettings.mockImplementation(async () => settings)
  hoisted.listPriceSources.mockImplementation(async () => ({ sources }))
  hoisted.readPriceCatalogDocument.mockImplementation(async () => document)
  hoisted.readPriceSourceRates.mockImplementation(async () => ({
    sourceId: 'contract-2026', sku: 'openai/gpt-4o/standard', currency: 'CNY', state: 'priced', kind: 'file',
    rates: { input: 17.5, output: 70, cacheRead: 1, cacheWrite: 8 },
  }))
  hoisted.activatePriceSource.mockImplementation(async () => ({ sourceId: 'contract-2026', generation: 12 }))
  hoisted.syncPriceCatalog.mockImplementation(async () => ({ converted: 1 }))
  hoisted.saveCatalogDraft.mockImplementation(async () => ({ generation: 12, count: 3 }))
})

afterEach(() => {
  cleanup()
  resetLocale()
  resetWorkspace()
  vi.clearAllMocks()
})

describe('the three-section pricing reading order', () => {
  it('draws overview, sources and matrix — with no rate region, rate cards or rate tile', async () => {
    renderScreen()
    expect(await screen.findByRole('region', { name: 'Price catalog overview' })).toBeDefined()
    expect(screen.queryByRole('region', { name: 'Rate' })).toBeNull()
    const sourcesRegion = screen.getByRole('region', { name: 'Price sources' })
    expect(screen.getByRole('region', { name: 'Model prices' })).toBeDefined()
    // The exchange rate is a table prompt inside Price sources, not a section,
    // and editing it is that section's action.
    expect(within(sourcesRegion).getByText(/^Exchange rate: /).className).toContain('table-prompt')
    expect(within(sourcesRegion).getByRole('button', { name: 'Edit rate' })).toBeDefined()
    expect(screen.queryByText('Rate cards')).toBeNull()
    const overview = screen.getByRole('region', { name: 'Price catalog overview' })
    expect(within(overview).queryByText('Generation')).toBeNull()
    expect(within(overview).queryByRole('button', { name: /generation/i })).toBeNull()
    // Four stat cards use the shared bordered `.readouts` container, styled
    // exactly like Budgets: plain divs, 1px dividers, no button chrome.
    const stats = overview.querySelector('.readouts') as HTMLElement
    expect(within(overview).queryAllByRole('button').length).toBe(0)
    expect(stats.style.border).toBe('')
    expect(stats.querySelectorAll(':scope > .readout').length).toBe(4)
    for (const tile of stats.querySelectorAll(':scope > .readout')) {
      expect(tile.tagName).toBe('DIV')
      expect((tile as HTMLElement).style.border).toBe('')
    }
    expect(overview.querySelector('p.table-prompt')).not.toBeNull()
  })

  it('keeps overview tiles non-interactive', async () => {
    renderScreen()
    await screen.findByRole('region', { name: 'Model prices' })
    const overview = screen.getByRole('region', { name: 'Price catalog overview' })
    const tiles = overview.querySelectorAll('.readout')
    expect(tiles.length).toBe(4)
    fireEvent.click(tiles[1])
    expect(hoisted.search.sourceType).toBeUndefined()
    expect(hoisted.search.q).toBeUndefined()
    expect(hoisted.search.mode).toBeUndefined()
  })
})

describe('the price sources table', () => {
  it('opens in name order, marks only the selected source as default, counts missing numbers as zero and keeps the last update', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    const table = await within(region).findByRole('table')
    const upstream = within(table).getByRole('row', { name: /upstream/ })
    const contract = within(table).getByRole('row', { name: /contract-2026/ })
    const cell = (row: HTMLElement, index: number): HTMLElement => within(row).getAllByRole('cell')[index] as HTMLElement
    // First paint is name ascending, whatever order the control plane reported.
    expect(within(table).getAllByRole('row').slice(1).map(row => within(row).getAllByRole('cell')[0]?.textContent)).toEqual([
      'contract-2026', 'genai-prices', 'upstream',
    ])
    expect(within(table).getByRole('columnheader', { name: 'Currency' })).toBeDefined()
    expect(cell(upstream, 0).textContent).toBe('upstream')
    expect(cell(upstream, 1).textContent).toBe('USD')
    expect(cell(upstream, 3).textContent).toBe('default')
    expect(cell(upstream, 3).querySelector('.chip--mute')).not.toBeNull()
    // The shared MissingValue marker keeps the dash but names what it means.
    expect(cell(contract, 3).textContent).toBe('—')
    expect(cell(contract, 3).querySelector('.u-muted')?.getAttribute('title')).toBe('not reported')
    expect(within(region).queryByText(/Active|never acquired/)).toBeNull()
    expect(cell(upstream, 4).textContent).toBe('182')
    expect(cell(upstream, 5).textContent).toBe('364')
    expect(cell(contract, 4).textContent).toBe('0')
    expect(cell(contract, 5).textContent).toBe('0')
    expect(within(table).getByRole('columnheader', { name: 'Last update' })).toBeDefined()
    expect(cell(upstream, 6).textContent).toContain('2026-11-27 06:00')
    expect(cell(upstream, 6).textContent).not.toContain('T06:00')
    // The default row carries no redundant label in the action column;
    // other rows keep the button that switches the default.
    expect(cell(upstream, 7).textContent).toBe('')
    expect(within(cell(contract, 7)).getByRole('button', { name: 'Default' })).toBeDefined()
  })

  it('sets the default with the Default button without syncing or publishing', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    const table = await within(region).findByRole('table')
    expect(within(region).queryByRole('button', { name: 'Activate' })).toBeNull()
    const contractRow = within(table).getByRole('row', { name: /contract-2026/ })
    fireEvent.click(within(contractRow).getByRole('button', { name: 'Default' }))
    await waitFor(() => expect(hoisted.activatePriceSource).toHaveBeenCalledWith('contract-2026'))
    expect(hoisted.syncPriceCatalog).not.toHaveBeenCalled()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('sorts every labelled column, toggling direction on a second click', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    const table = await within(region).findByRole('table')
    const names = (): string[] => within(table).getAllByRole('row').slice(1)
      .map(row => within(row).getAllByRole('cell')[0]?.textContent ?? '')
    const sourceHead = within(table).getByRole('columnheader', { name: 'Source' })
    expect(sourceHead.getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(within(sourceHead).getByRole('button'))
    expect(sourceHead.getAttribute('aria-sort')).toBe('descending')
    expect(names()).toEqual(['upstream', 'genai-prices', 'contract-2026'])
    for (const label of ['Currency', 'Type', 'State', 'Models', 'Prices', 'Last update']) {
      const head = within(table).getByRole('columnheader', { name: label })
      const button = within(head).getByRole('button', { name: new RegExp(`Sort by ${label}`) })
      fireEvent.click(button)
      expect(head.getAttribute('aria-sort')).toBe('ascending')
      fireEvent.click(button)
      expect(head.getAttribute('aria-sort')).toBe('descending')
    }
    // Numeric columns order by the number, not its formatted text.
    const modelsHead = within(table).getByRole('columnheader', { name: 'Models' })
    fireEvent.click(within(modelsHead).getByRole('button')) // ascending again
    expect(names()[0]).toBe('contract-2026')
  })

  it('draws a pager even for a short list and pages a long list at ten rows', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    const table = await within(region).findByRole('table')
    expect(within(region).getByText('1 - 3 of 3')).toBeDefined()
    expect(within(table).getAllByRole('row').length).toBe(4)
  })

  it('shows ten sources per page with working Next and numbered pages', async () => {
    const many: SourceRow[] = Array.from({ length: 12 }, (_, index) => ({
      ...sources[0]!,
      id: `source-${String(index).padStart(2, '0')}`,
      selected: index === 0,
    }))
    hoisted.listPriceSources.mockImplementationOnce(async () => ({ sources: many }))
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    const table = await within(region).findByRole('table')
    expect(within(region).getByText('1 - 10 of 12')).toBeDefined()
    expect(within(table).getAllByRole('row').length).toBe(11)
    expect(within(table).getAllByRole('row')[1]?.textContent).toContain('source-00')
    fireEvent.click(within(region).getByRole('button', { name: 'Next' }))
    expect(within(region).getByText('11 - 12 of 12')).toBeDefined()
    expect(within(table).getAllByRole('row').length).toBe(3)
    expect(within(table).getAllByRole('row')[1]?.textContent).toContain('source-10')
    fireEvent.click(within(region).getByRole('button', { name: 'Page 1' }))
    expect(within(table).getAllByRole('row')[1]?.textContent).toContain('source-00')
  })
})

describe('the exchange-rate prompt in the price sources section', () => {
  it('reads the effective rate as a table prompt with its short date and source, and persists an edit through PUT', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    const prompt = within(region).getByText('Exchange rate: 1 USD = 6.7 CNY, 27 Nov. by console')
    expect(prompt.className).toContain('table-prompt')
    fireEvent.click(within(region).getByRole('button', { name: 'Edit rate' }))
    const input = within(region).getByRole('spinbutton') as HTMLInputElement
    expect(input.closest('label')?.textContent).toContain('USD → CNY rate')
    expect(input.className).toContain('input--short')
    expect(input.step).toBe('0.0001')
    fireEvent.change(input, { target: { value: '7.1' } })
    fireEvent.click(within(region).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(hoisted.writePricingSettings).toHaveBeenCalledWith({ exchange: 7.1 }))
  })

  it('reports an unset rate as a disabled table prompt', async () => {
    const previous = settings.exchange
    ;(settings as { exchange?: number }).exchange = undefined
    try {
      renderScreen()
      const region = await screen.findByRole('region', { name: 'Price sources' })
      const prompt = within(region).getByText(/No rate set/)
      expect(prompt.className).toContain('table-prompt')
      expect(prompt.textContent).toContain('Reporting-currency conversion is disabled')
      expect(within(region).queryByText(/^Exchange rate: /)).toBeNull()
    } finally {
      ;(settings as { exchange?: number }).exchange = previous
    }
  })

  it('shows a localized validation message beside Save for an empty or invalid rate', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Price sources' })
    fireEvent.click(within(region).getByRole('button', { name: 'Edit rate' }))
    const input = within(region).getByRole('spinbutton')
    const save = within(region).getByRole('button', { name: 'Save' })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(save)
    expect(within(region).getByRole('status').textContent).toBe('The exchange rate must be a positive number.')
    expect(hoisted.writePricingSettings).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.click(save)
    expect(within(region).getByRole('status').textContent).toBe('The exchange rate must be a positive number.')
    fireEvent.change(input, { target: { value: '7.1' } })
    expect(within(region).queryByRole('status')).toBeNull()
    fireEvent.click(save)
    await waitFor(() => expect(hoisted.writePricingSettings).toHaveBeenCalledWith({ exchange: 7.1 }))
  })
})

describe('the model price matrix', () => {
  it('offers one primary sync action, two secondary ones and a prompt explaining each', async () => {
    renderScreen()
    const region = await ready()
    expect(within(region).queryByRole('menu')).toBeNull()
    expect(within(region).getByRole('button', { name: 'Sync all' }).className).toContain('btn--primary')
    for (const name of ['Sync + convert', 'Overwrite protected']) {
      const button = within(region).getByRole('button', { name })
      expect(button.className).not.toContain('btn--primary')
    }
    expect(within(region).getByRole('button', { name: /Revert/ }).className).toContain('btn--primary')
    const prompt = within(region).getByText(/nothing bills until Publish/)
    expect(prompt.className).toContain('table-prompt')
    expect(prompt.textContent).toContain('Sync all refreshes source-currency prices and leaves manual, registry, calculated and pinned lists untouched')
    expect(prompt.textContent).toContain('Sync + convert also recomputes calculated prices and points billing at the global currency')
    expect(prompt.textContent).toContain('Overwrite protected also replaces those protected lists')
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(hoisted.syncPriceCatalog).toHaveBeenCalledWith({ convert: false, overwriteProtected: false }))
    fireEvent.click(within(region).getByRole('button', { name: 'Sync + convert' }))
    await waitFor(() => expect(hoisted.syncPriceCatalog).toHaveBeenCalledWith({ convert: true, overwriteProtected: false }))
    fireEvent.click(within(region).getByRole('button', { name: 'Overwrite protected' }))
    await waitFor(() => expect(hoisted.syncPriceCatalog).toHaveBeenCalledWith({ convert: true, overwriteProtected: true }))
  })

  it('marks only changed prices drafted after Sync all, leaving unchanged rows active', async () => {
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [
        {
          modelId: 'gpt-4o', sku: 'openai/gpt-4o/standard', billingCurrency: 'USD',
          // Wire origins ('website' -> console 'upstream'); rates differ from
          // the loaded document, so this row must show as drafted.
          lists: { USD: { currency: 'USD', origin: 'website', sourceId: 'upstream@USD', rates: { input: 3, output: 10 } } },
        },
        {
          modelId: 'claude-3', sku: 'claude-3', billingCurrency: 'CNY',
          // Wire origin 'file' maps to console 'contract'. After
          // normalisation these lists equal the loaded document, so the row
          // keeps its reported 'active' bundle state.
          lists: {
            CNY: { currency: 'CNY', origin: 'file', sourceId: 'contract-2026', rates: { input: 16.1, output: 64.4 } },
            USD: { currency: 'USD', origin: 'registry', sourceId: 'registry (v42)', rates: { input: 24, output: 96 } },
          },
        },
      ],
      converted: 0,
    })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row').find(row => within(row).queryByText(id) !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(within(rowFor('gpt-4o')).getByText('drafted')).toBeDefined())
    expect(within(rowFor('claude-3')).getByText('active')).toBeDefined()
  })

  it('keeps a synced row drafted when the same sync runs twice', async () => {
    const synced = {
      items: [{
        modelId: 'gpt-4o', sku: 'openai/gpt-4o/standard', billingCurrency: 'USD',
        lists: { USD: { currency: 'USD', origin: 'website', sourceId: 'upstream@USD', rates: { input: 3, output: 10 } } },
      }],
      converted: 0,
    }
    hoisted.syncPriceCatalog.mockResolvedValueOnce(synced).mockResolvedValueOnce(synced)
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row').find(row => within(row).queryByText(id) !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(within(rowFor('gpt-4o')).getByText('drafted')).toBeDefined())
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(hoisted.syncPriceCatalog).toHaveBeenCalledTimes(2))
    // A second, identical sync must not revert the row to the active bundle.
    expect(within(rowFor('gpt-4o')).getByText('drafted')).toBeDefined()
    expect(within(rowFor('gpt-4o')).queryByText('active')).toBeNull()
  })

  it('Sync all adds the source-currency list without rewriting the manual billing list', async () => {
    const cny = { currency: 'CNY', origin: 'manual', sourceId: 'manual', rates: { input: 1, output: 2 } }
    hoisted.getCatalog.mockImplementation(async () => ({
      ...catalog,
      models: [{ id: 'highspeed', state: 'active', priceSource: 'catalog', targets: [] }],
    }))
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      totalModels: 1,
      items: [{
        id: 'highspeed', sku: 'minimax:m2.7-highspeed', billingCurrency: 'CNY',
        state: 'same', bundleState: 'active', lists: { CNY: cny },
      }],
    }))
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [{
        sku: 'minimax:m2.7-highspeed', modelId: 'highspeed', billingCurrency: 'CNY',
        lists: {
          CNY: { ...cny },
          USD: { currency: 'USD', origin: 'website', sourceId: 'genai-prices@USD', rates: { input: 0.6, output: 1.2 } },
        },
      }],
      kept: 1, converted: 0,
    })
    renderScreen()
    const region = await ready()
    const rowFor = (): HTMLElement => within(within(region).getByRole('table')).getAllByRole('row')
      .find(row => within(row).queryByText('highspeed') !== null) as HTMLElement
    expect(within(rowFor()).getByText('active')).toBeDefined()
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(within(rowFor()).getByText('drafted')).toBeDefined())
    // The row is drafted because the USD list arrived; the matrix still names
    // the *billing* list's origin and id, which is still the manual CNY list.
    expect(rowFor().querySelectorAll('td')[1]?.textContent).toBe('manual')
    expect(rowFor().querySelectorAll('td')[2]?.textContent).toBe('—')
    fireEvent.click(within(rowFor()).getByRole('button', { name: 'Edit prices for highspeed' }))
    expect((within(region).getByRole('spinbutton', { name: 'input CNY for highspeed' }) as HTMLInputElement).value).toBe('1')
    expect((within(region).getByRole('spinbutton', { name: 'input USD for highspeed' }) as HTMLInputElement).value).toBe('0.6')
    expect((within(region).getByRole('combobox', { name: 'Pricing source for CNY' }) as HTMLSelectElement).value).toBe('manual')
    expect((within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement).value).toBe('genai-prices')
    expect(hoisted.saveCatalogDraft).not.toHaveBeenCalled()
    expect(hoisted.publishCatalog).not.toHaveBeenCalled()
  })

  it('Sync + convert shows the refreshed calculated billing list beside the protected source list', async () => {
    hoisted.getCatalog.mockImplementation(async () => ({
      ...catalog,
      models: [{ id: 'converted', state: 'active', priceSource: 'catalog', targets: [] }],
    }))
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      totalModels: 1,
      items: [{
        id: 'converted', sku: 'minimax:m3', billingCurrency: 'CNY', state: 'same', bundleState: 'active',
        lists: {
          USD: { currency: 'USD', origin: 'website', sourceId: 'genai-prices@USD', rates: { input: 0.3 } },
          CNY: {
            currency: 'CNY', origin: 'calculated', sourceId: 'genai-prices@USD', rates: { input: 2.01 },
            calculatedFrom: { from: 'USD', rate: 6.7, asOf: '2026-11-27T00:00:00.000Z' },
          },
        },
      }],
    }))
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [{
        sku: 'minimax:m3', modelId: 'converted', billingCurrency: 'CNY',
        lists: {
          USD: { currency: 'USD', origin: 'website', sourceId: 'genai-prices@USD', rates: { input: 0.4 } },
          CNY: {
            currency: 'CNY', origin: 'calculated', sourceId: 'genai-prices@USD', rates: { input: 2.68 },
            calculatedFrom: { sourceId: 'genai-prices', currency: 'USD', rate: 6.7, asOf: '2026-11-27T00:00:00.000Z' },
          },
        },
      }],
      converted: 1,
    })
    renderScreen()
    const region = await ready()
    const row = within(within(region).getByRole('table')).getAllByRole('row')
      .find(r => within(r).queryByText('converted') !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync + convert' }))
    await waitFor(() => expect(hoisted.syncPriceCatalog).toHaveBeenCalledWith({ convert: true, overwriteProtected: false }))
    expect(row.textContent).toContain('drafted')
    expect(row.querySelectorAll('td')[1]?.textContent).toBe('calculated')
    expect(row.querySelectorAll('td')[2]?.textContent).toBe('genai-prices@USD')
    fireEvent.click(within(row).getByRole('button', { name: 'Edit prices for converted' }))
    expect((within(region).getByRole('spinbutton', { name: 'input CNY for converted' }) as HTMLInputElement).value).toBe('2.68')
    expect((within(region).getByRole('spinbutton', { name: 'input USD for converted' }) as HTMLInputElement).value).toBe('0.4')
    expect((within(region).getByRole('combobox', { name: 'Pricing source for CNY' }) as HTMLSelectElement).value).toBe('calculate')
    expect((within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement).value).toBe('genai-prices')
  })

  it('Revert after a sync restores the loaded price document and writes no draft', async () => {
    const cny = { currency: 'CNY', origin: 'manual', sourceId: 'manual', rates: { input: 1 } }
    hoisted.getCatalog.mockImplementation(async () => ({
      ...catalog,
      models: [{ id: 'highspeed', state: 'active', priceSource: 'catalog', targets: [] }],
    }))
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      totalModels: 1,
      items: [{
        id: 'highspeed', sku: 'minimax:m2.7-highspeed', billingCurrency: 'CNY',
        state: 'same', bundleState: 'active', lists: { CNY: cny },
      }],
    }))
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [{
        sku: 'minimax:m2.7-highspeed', modelId: 'highspeed', billingCurrency: 'CNY',
        lists: {
          CNY: { ...cny },
          USD: { currency: 'USD', origin: 'website', sourceId: 'genai-prices@USD', rates: { input: 0.6 } },
        },
      }],
    })
    renderScreen()
    const region = await ready()
    const rowFor = (): HTMLElement => within(within(region).getByRole('table')).getAllByRole('row')
      .find(row => within(row).queryByText('highspeed') !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(within(rowFor()).getByText('drafted')).toBeDefined())
    fireEvent.click(within(region).getByRole('button', { name: /Revert/ }))
    await waitFor(() => expect(within(rowFor()).getByText('active')).toBeDefined())
    fireEvent.click(within(rowFor()).getByRole('button', { name: 'Edit prices for highspeed' }))
    expect((within(region).getByRole('spinbutton', { name: 'input CNY for highspeed' }) as HTMLInputElement).value).toBe('1')
    expect((within(region).getByRole('spinbutton', { name: 'input USD for highspeed' }) as HTMLInputElement).value).toBe('')
    expect(hoisted.saveCatalogDraft).not.toHaveBeenCalled()
    expect(hoisted.publishCatalog).not.toHaveBeenCalled()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('names first-priced models in the sync toast instead of the generic message', async () => {
    hoisted.syncPriceCatalog.mockResolvedValueOnce({ items: [], firstPrice: ['alpha', 'beta'] })
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    expect(await screen.findByText(/First price from alpha, beta/)).toBeDefined()
  })

  it('reports the server reason when a sync fails and changes no row', async () => {
    hoisted.syncPriceCatalog.mockRejectedValueOnce(new Error('no upstream document'))
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row')
      .find(row => within(row).queryByText(id) !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    expect(await screen.findByText(/Sync failed: no upstream document/)).toBeDefined()
    expect(within(rowFor('claude-3')).getByText('active')).toBeDefined()
    expect(within(rowFor('claude-3')).queryByText('drafted')).toBeNull()
  })

  it('keeps authored prices when Sync all reports no lookup result for a model', async () => {
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [
        // Same model as the authored gpt-4o row, but this SKU has no price in
        // the selected source. It must not replace the priced row by model id.
        { modelId: 'gpt-4o', sku: 'openai/gpt-4o/unpriced', billingCurrency: 'USD', lists: {} },
        { modelId: 'claude-3', sku: 'claude-3', billingCurrency: 'CNY',
          lists: { CNY: { currency: 'CNY', origin: 'file', sourceId: 'contract-2026', rates: { input: 1, output: 2 } } } },
      ],
      converted: 0,
    })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row').find(row => within(row).queryByText(id) !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(within(rowFor('claude-3')).getByText('drafted')).toBeDefined())
    const gpt = rowFor('gpt-4o')
    expect(within(gpt).getByText('$2.500')).toBeDefined()
    expect(within(gpt).getByText('active')).toBeDefined()
  })

  it('lists every catalog model even when only one has an authored price item', async () => {
    // The live inventory had ten routing models but a one-row authored catalog;
    // the matrix must still offer all ten rows for editing.
    hoisted.readPriceCatalogDocument.mockResolvedValueOnce({
      ...document,
      items: [{
        id: 'gpt-4o', sku: 'openai/gpt-4o/standard', billingCurrency: 'USD', state: 'same',
        lists: {
          USD: { currency: 'USD', origin: 'contract', sourceId: 'contract-2026', rates: { input: 3 } },
        },
      }],
    })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row')
      .find(row => within(row).queryByText(id) !== null) as HTMLElement
    expect(within(table).getAllByRole('row')).toHaveLength(4)
    for (const id of ['gpt-4o', 'claude-3', 'local-chat']) expect(rowFor(id)).toBeDefined()
    const authored = rowFor('gpt-4o').querySelectorAll('td')
    expect(authored[1]?.textContent).toBe('file')
    expect(authored[2]?.textContent).toBe('contract-2026')
    expect(rowFor('local-chat').textContent).toContain('—')
  })

  it('labels the Bundle state column and shows the state reported for the model', async () => {
    hoisted.getCatalog.mockResolvedValueOnce({
      ...catalog,
      models: catalog.models.map(model => model.id === 'claude-3' ? { ...model, state: 'drafted' as const } : model),
    })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    expect(within(table).getByRole('columnheader', { name: /Bundle state/ })).toBeDefined()
    expect(within(table).queryByRole('columnheader', { name: 'Edit' })).toBeNull()
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row').find(row => within(row).queryByText(id) !== null) as HTMLElement
    expect(within(rowFor('claude-3')).getByText('drafted')).toBeDefined()
    expect(within(rowFor('gpt-4o')).getByText('active')).toBeDefined()
    fireEvent.change(within(region).getByRole('combobox', { name: 'Bundle state' }), { target: { value: 'drafted' } })
    expect(hoisted.search.bundleState).toBe('drafted')
  })

  it('puts no controls in the one-line prompt and sorts the whole set before paging', async () => {
    hoisted.search = { sort: 'model', dir: 'asc' }
    renderScreen()
    const region = await ready()
    const prompt = region.querySelector('.table-prompt') as HTMLElement
    expect(prompt.textContent).toBe('Model prices can come from various sources or be entered manually.')
    expect(prompt.querySelector('button, input, select')).toBeNull()
    const header = within(region).getByRole('button', { name: /Sort by Model/ })
    expect(header.closest('th')?.getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(header)
    expect(hoisted.search.sort).toBe('model')
    expect(hoisted.search.dir).toBe('desc')
  })

  it('filters by source type, source, bundle state and billing currency instead of the old state/mode menus', async () => {
    renderScreen()
    const region = await ready()
    const filters = [
      ['Source type', 'sourceType', 'file'],
      ['Source', 'source', 'contract-2026'],
      ['Bundle state', 'bundleState', 'active'],
      ['Billing currency', 'currency', 'CNY'],
    ] as const
    for (const [label, key, value] of filters) {
      const control = within(region).getByRole('combobox', { name: label })
      expect(control.querySelectorAll('option').length).toBeGreaterThan(1)
      fireEvent.change(control, { target: { value } })
      expect(hoisted.search[key]).toBe(value)
      hoisted.search = {}
    }
    expect(within(region).queryByRole('combobox', { name: 'State' })).toBeNull()
    expect(within(region).queryByRole('combobox', { name: 'Mode' })).toBeNull()
  })

  it.each([
    ['sourceType', 'file', undefined, 'claude-3'],
    ['source', 'contract-2026', undefined, 'claude-3'],
    ['bundleState', 'drafted', 'drafted', 'claude-3'],
    ['currency', 'CNY', undefined, 'claude-3'],
  ] as const)('narrows the matrix by %s', async (key, value, claudeState, expected) => {
    if (claudeState !== undefined) {
      hoisted.getCatalog.mockResolvedValueOnce({
        ...catalog,
        models: catalog.models.map(model => model.id === 'claude-3' ? { ...model, state: claudeState } : model),
      })
    }
    hoisted.search = { [key]: value }
    renderScreen()
    const region = await ready()
    const rows = within(within(region).getByRole('table')).getAllByRole('row').slice(1)
    expect(rows.map(row => row.querySelector('td')?.textContent)).toEqual([expected])
  })

  it('gives every data header a sort icon next to its label and keeps the Source tracks', async () => {
    // A neutral sort keeps the stale-closure mock from treating a new column
    // click as a toggle of the previous one.
    hoisted.search = { sort: 'model', dir: 'asc' }
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const headers = within(table).getAllByRole('columnheader')
    // Nine data columns sort in both directions; Edit stays an action header.
    expect(headers).toHaveLength(10)
    for (const header of headers.slice(0, -1)) {
      const button = within(header).getByRole('button')
      expect(button.classList.contains('sortbtn')).toBe(true)
      // API Keys reading order: the icon follows the label immediately, not
      // pushed to the far edge of the cell by a full-width button.
      expect(button.lastElementChild?.tagName.toLowerCase()).toBe('svg')
    }
    expect(within(headers[0]).getByRole('button').querySelector('.lucide-arrow-up')).not.toBeNull()
    expect(within(headers[1]).getByRole('button').querySelector('.lucide-arrow-up-down')).not.toBeNull()
    fireEvent.click(within(table).getByRole('button', { name: /^Sort by Source type \(/ }))
    expect(hoisted.search.sort).toBe('sourceType')
    expect(hoisted.search.dir).toBe('asc')
    fireEvent.click(within(table).getByRole('button', { name: /^Sort by Source \(/ }))
    expect(hoisted.search.sort).toBe('source')
    for (const label of ['Bills in', 'Read /1M', 'Write /1M', 'Cache read /1M', 'Cache write /1M', 'Bundle state']) {
      const header = within(table).getByRole('columnheader', { name: new RegExp(label) })
      fireEvent.click(within(header).getByRole('button'))
      expect(hoisted.search.dir).toBe('asc')
    }
    const cols = table.querySelectorAll('col')
    expect(cols).toHaveLength(MATRIX_WIDTHS.length)
    MATRIX_WIDTHS.forEach((width, index) => {
      expect(cols[index]?.getAttribute('style')).toContain(`${width}px`)
    })
    // nowrap header buttons: ~7px per glyph at the label font, plus the
    // sort icon/gap and 12px cell padding on both sides. The cache labels are
    // the long ones; at 112px "Cache write /1M" overran "Bundle state".
    const priceLabels = ['Read /1M', 'Write /1M', 'Cache read /1M', 'Cache write /1M']
    priceLabels.forEach((label, index) => {
      expect(MATRIX_WIDTHS[4 + index]).toBeGreaterThanOrEqual(36 + label.length * 7)
    })
  })

  it('pages the whole sorted set at ten rows', async () => {
    // This fixture's twelve items are the entire inventory; no catalog models
    // are added on top of them (the generic screen test already covers that).
    hoisted.getCatalog.mockResolvedValueOnce({ ...catalog, models: [] })
    const many = {
      ...document,
      totalModels: 12,
      items: Array.from({ length: 12 }, (_, index) => ({
        id: `sku:${String(index).padStart(2, '0')}`,
        billingCurrency: 'USD' as const,
        state: 'same' as const,
        lists: { USD: { currency: 'USD' as const, origin: 'upstream' as const, sourceId: 'upstream@USD', rates: { input: index } } },
      })).reverse(),
    }
    hoisted.readPriceCatalogDocument.mockResolvedValueOnce(many)
    renderScreen()
    const region = await ready()
    const rows = within(region).getAllByRole('row')
    expect(rows.length).toBe(11)
    expect(rows[1]?.children[0]?.textContent).toBe('sku:00')
    fireEvent.click(within(region).getByRole('button', { name: 'Next' }))
    expect(within(region).getByText('sku:10')).toBeDefined()
  })

  it('renders three decimals with the stored fourth in the title', async () => {
    renderScreen()
    const region = await ready()
    const cell = within(region).getByTitle('2.5000 per 1M stored')
    expect(cell.textContent).toBe('$2.500')
  })

  it('converts in reporting mode with an approximate mark and never writes storage', async () => {
    hoisted.search = { mode: 'reporting' }
    renderScreen()
    const region = await ready()
    expect(within(region).getByText(/≈¥16\.750/)).toBeDefined()
    expect(within(region).getAllByTitle(/1 USD = 6\.70 CNY \(27 Nov\)/).length).toBeGreaterThan(0)
    expect(hoisted.writePricingSettings).not.toHaveBeenCalled()
    expect(hoisted.syncPriceCatalog).not.toHaveBeenCalled()
  })

  it('shows only the billing source-id in the Source column, with no chip decoration', async () => {
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row').find(row => within(row).queryByText(id) !== null) as HTMLElement
    const sourceOf = (id: string): HTMLElement => rowFor(id).querySelectorAll('td')[2] as HTMLElement
    expect(sourceOf('gpt-4o').textContent).toBe('upstream@USD')
    expect(sourceOf('claude-3').textContent).toBe('contract-2026')
    expect(sourceOf('local-chat').textContent).toBe('—')
    expect(table.textContent).not.toContain('not billing')
    expect(table.textContent).not.toContain('registry (v42)')
  })

  it('shows the billing source kind as a lowercase bubble', async () => {
    hoisted.listPriceSources.mockImplementation(async () => ({
      sources: [...sources, {
        id: 'local-dev', kind: 'registry', loader: 'registry', currency: 'USD',
        state: 'inactive', health: 'never', selected: false, models: null, prices: null,
      }],
    }))
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      items: [
        { id: 'registry-model', billingCurrency: 'USD', state: 'same', lists: { USD: { currency: 'USD', origin: 'registry', sourceId: 'local-dev', rates: { input: 1 } } }, bundleState: 'active' },
        ...document.items,
      ],
    }))
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row').find(row => within(row).queryByText(id) !== null) as HTMLElement
    const typeOf = (id: string): HTMLElement => rowFor(id).querySelectorAll('td')[1] as HTMLElement
    expect(typeOf('gpt-4o').textContent).toBe('website')
    expect(typeOf('claude-3').textContent).toBe('file')
    expect(typeOf('registry-model').textContent).toBe('registry')
    expect(typeOf('local-chat').textContent).toBe('—')
    expect(typeOf('gpt-4o').querySelector('.chip--mute')).not.toBeNull()
  })

  it('shows a reported source id separately from its registry type and agrees with the source summary', async () => {
    hoisted.getCatalog.mockResolvedValueOnce({
      ...catalog,
      models: [{
        id: 'registry-model', state: 'active', priceSource: 'registry', priceSourceId: 'local-dev',
        targets: [{ provider: 'mock', weight: 1 }],
        pricing: { unit: 'per1m', input: 1, output: 2 },
      }],
    })
    hoisted.listPriceSources.mockResolvedValueOnce({ sources: [{
      id: 'local-dev', kind: 'registry', loader: 'registry', currency: 'USD',
      state: 'active', health: 'live', selected: true, models: 1, prices: 2,
    }] })
    hoisted.readPricingSettings.mockResolvedValueOnce({ ...settings, currency: 'USD' })
    hoisted.readPriceCatalogDocument.mockResolvedValueOnce({ ...document, items: [] })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const row = within(table).getAllByRole('row').find(candidate => within(candidate).queryByText('registry-model') !== null) as HTMLElement
    expect(row.querySelectorAll('td')[1]?.textContent).toBe('registry')
    expect(row.querySelectorAll('td')[2]?.textContent).toBe('local-dev')
    expect(row.textContent).not.toContain('manual')

    const sourcesRegion = screen.getByRole('region', { name: 'Price sources' })
    const sourceRow = within(sourcesRegion).getByRole('row', { name: /local-dev/ })
    const cells = within(sourceRow).getAllByRole('cell')
    expect(cells[4]?.textContent).toBe('1')
    expect(cells[5]?.textContent).toBe('2')
  })

  it('derives the source kind from the list origin when no source is declared', async () => {
    hoisted.listPriceSources.mockImplementation(async () => ({ sources: [] }))
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const row = within(table).getAllByRole('row').find(r => within(r).queryByText('gpt-4o') !== null) as HTMLElement
    expect(row.querySelectorAll('td')[1]?.textContent).toBe('website')
    expect(row.querySelectorAll('td')[2]?.textContent).toBe('upstream@USD')
  })

  it('labels a converted billing list as calculated and names the source it came from', async () => {
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      items: [...document.items, {
        id: 'converted-model',
        billingCurrency: 'CNY',
        state: 'same',
        lists: { CNY: { currency: 'CNY', origin: 'calculated', sourceId: 'upstream@USD', rates: { input: 16.75, output: 67 } } },
      }],
    }))
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const row = within(table).getAllByRole('row').find(r => within(r).queryByText('converted-model') !== null) as HTMLElement
    expect(row.querySelectorAll('td')[1]?.textContent).toBe('calculated')
    expect(row.querySelectorAll('td')[2]?.textContent).toBe('upstream@USD')
  })

  it('shows legacy calculated ids with their source currency instead of the quote or target', async () => {
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      items: [...document.items, {
        id: 'legacy-converted',
        billingCurrency: 'CNY',
        state: 'same',
        lists: {
          CNY: {
            currency: 'CNY', origin: 'calculated', sourceId: 'genai-prices@6.7', rates: { input: 16.75 },
            calculatedFrom: { from: 'USD', rate: 6.7, asOf: '2026-11-20T00:00:00.000Z' },
          },
        },
      }, {
        id: 'target-suffixed',
        billingCurrency: 'CNY',
        state: 'same',
        lists: {
          CNY: {
            currency: 'CNY', origin: 'calculated', sourceId: 'genai-prices@CNY', rates: { input: 16.75 },
            calculatedFrom: { from: 'USD', rate: 6.7, asOf: '2026-11-20T00:00:00.000Z' },
          },
        },
      }],
    }))
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    for (const [id, expected] of [['legacy-converted', 'genai-prices@USD'], ['target-suffixed', 'genai-prices@USD']] as const) {
      const row = within(table).getAllByRole('row').find(r => within(r).queryByText(id) !== null) as HTMLElement
      expect(row.querySelectorAll('td')[2]?.textContent).toBe(expected)
    }
  })

  it('keeps an authored manual list in the editor while the model reports its effective registry source', async () => {
    hoisted.getCatalog.mockResolvedValueOnce({
      ...catalog,
      models: [{
        id: 'manual-model', state: 'active', priceSource: 'registry', priceSourceId: 'local-dev',
        targets: [{ provider: 'mock', weight: 1 }],
        pricing: { unit: 'per1m', input: 1, output: 2 },
      }],
    })
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      totalModels: 1,
      items: [{
        id: 'manual-model',
        billingCurrency: 'USD',
        state: 'draft',
        lists: { USD: { currency: 'USD', origin: 'manual', sourceId: 'manual', rates: { input: 1 } } },
      }],
    }))
    renderScreen()
    const region = await ready()
    const row = within(region).getByText('manual-model').closest('tr') as HTMLElement
    expect(row.querySelectorAll('td')[1]?.textContent).toBe('registry')
    expect(row.querySelectorAll('td')[2]?.textContent).toBe('local-dev')
    expect(row.textContent).not.toContain('manual ·')

    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for manual-model' }))
    const usd = within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement
    expect(usd.value).toBe('manual')
    expect((within(region).getByRole('spinbutton', { name: 'input USD for manual-model' }) as HTMLInputElement).disabled).toBe(false)
  })

  it('preserves the effective source through a local manual draft overlay without persisting it as list provenance', async () => {
    hoisted.getCatalog.mockResolvedValueOnce({
      ...catalog,
      models: [{
        id: 'draft-model', sku: 'mock/draft-model', state: 'active', priceSource: 'registry', priceSourceId: 'local-dev',
        targets: [{ provider: 'mock', weight: 1 }],
        pricing: { unit: 'per1m', input: 1, output: 2 },
      }],
    })
    hoisted.readPriceCatalogDocument.mockResolvedValueOnce({
      ...document,
      totalModels: 1,
      items: [{
        id: 'draft-model',
        billingCurrency: 'USD',
        state: 'same',
        lists: { USD: { currency: 'USD', origin: 'upstream', sourceId: 'upstream@USD', rates: { input: 1 } } },
      }],
    })
    renderScreen()
    const region = await ready()
    const rowBefore = within(region).getByText('draft-model').closest('tr') as HTMLElement
    expect(rowBefore.querySelectorAll('td')[1]?.textContent).toBe('registry')
    expect(rowBefore.querySelectorAll('td')[2]?.textContent).toBe('local-dev')

    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for draft-model' }))
    const usd = within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement
    expect(usd.value).toBe('upstream')
    fireEvent.change(usd, { target: { value: 'manual' } })
    const input = within(region).getByRole('spinbutton', { name: 'input USD for draft-model' }) as HTMLInputElement
    expect(input.disabled).toBe(false)
    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.click(within(region).getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement)

    await waitFor(() => expect(hoisted.saveCatalogDraft).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'draft-model',
        state: 'draft',
        bundleState: 'drafted',
        lists: { USD: expect.objectContaining({ origin: 'manual', sourceId: 'manual', rates: { input: 4 } }) },
      }),
    ]))
    expect(hoisted.saveCatalogDraft.mock.calls[0]?.[0]?.[0]).not.toHaveProperty('effectiveSource')
    await waitFor(() => expect(within(region).queryByRole('combobox', { name: 'Pricing source for USD' })).toBeNull())

    const rowAfter = within(region).getByText('draft-model').closest('tr') as HTMLElement
    expect(rowAfter.querySelectorAll('td')[1]?.textContent).toBe('registry')
    expect(rowAfter.querySelectorAll('td')[2]?.textContent).toBe('local-dev')
    expect(rowAfter.textContent).toContain('drafted')
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for draft-model' }))
    expect((within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement).value).toBe('manual')
  })

  it('offers a per-currency source dropdown, gates manual fields and labels the action Clear', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for gpt-4o' }))
    const cny = within(region).getByRole('combobox', { name: 'Pricing source for CNY' }) as HTMLSelectElement
    const usd = within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement
    expect(cny.value).toBe('calculate')
    expect(usd.value).toBe('upstream')
    // Only sources declared in the row's own currency are offered: the CNY
    // picker must not offer the USD-only `upstream` / `genai-prices` sources,
    // and the USD picker must not offer the CNY-only `contract-2026`.
    expect([...cny.options].map(option => option.value)).toEqual(['manual', 'calculate', 'contract-2026'])
    expect([...usd.options].map(option => option.value)).toEqual(['manual', 'calculate', 'upstream', 'genai-prices'])
    expect((within(region).getByRole('spinbutton', { name: 'input CNY for gpt-4o' }) as HTMLInputElement).disabled).toBe(true)
    fireEvent.change(usd, { target: { value: 'manual' } })
    expect((within(region).getByRole('spinbutton', { name: 'input USD for gpt-4o' }) as HTMLInputElement).disabled).toBe(false)
    expect(within(region).getAllByRole('button', { name: 'Update' })).toHaveLength(2)
    expect(within(region).getByRole('button', { name: 'Clear' })).toBeDefined()
    expect(within(region).queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it('lays the four price fields out horizontally with no inline unit labels', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for gpt-4o' }))
    const editor = region.querySelector('.price-editor') as HTMLElement
    const row = editor.querySelector('.price-editor__row') as HTMLElement
    // Four inputs are direct grid children, in the same tracks as the table's
    // four `/1M` columns; the column headers above supply the unit.
    expect(row.querySelectorAll(':scope > input')).toHaveLength(4)
    expect(editor.textContent).not.toContain('Read /1M')
    expect(editor.textContent).not.toContain('Cache write /1M')
  })

  it('saves a manual edit without a reason and marks the row drafted', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for gpt-4o' }))
    fireEvent.change(within(region).getByRole('combobox', { name: 'Pricing source for USD' }), { target: { value: 'manual' } })
    const save = within(region).getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement
    // A reason is now optional: it is recorded when present but never gates a save.
    expect(save.disabled).toBe(false)
    const rowBefore = within(region).getByText('gpt-4o').closest('tr') as HTMLElement
    expect(rowBefore.textContent).not.toContain('drafted')
    fireEvent.click(save)
    await waitFor(() => expect(within(region).queryByRole('combobox', { name: 'Pricing source for USD' })).toBeNull())
    expect(hoisted.saveCatalogDraft).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ id: 'gpt-4o', state: 'draft', bundleState: 'drafted' }),
    ]))
    expect(within(region).getByText('gpt-4o').closest('tr')?.textContent).toContain('drafted')
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('pulls a named source into the source currency on Update', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for gpt-4o' }))
    fireEvent.change(within(region).getByRole('combobox', { name: 'Pricing source for CNY' }), { target: { value: 'contract-2026' } })
    const update = within(region).getAllByRole('button', { name: 'Update' })[1] as HTMLButtonElement
    fireEvent.click(update)
    await waitFor(() => expect(hoisted.readPriceSourceRates).toHaveBeenCalledWith(
      'contract-2026', 'openai/gpt-4o/standard', expect.any(AbortSignal),
    ))
    const input = await within(region).findByRole('spinbutton', { name: 'input CNY for gpt-4o' }) as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('17.5'))
    expect(input.disabled).toBe(true)
  })

  it('keeps the chosen source on an unpriced list so Save persists its id', async () => {
    hoisted.readPriceSourceRates.mockImplementation(async () => ({
      sourceId: 'genai-prices', sku: 'local-chat', currency: 'USD', kind: 'file', state: 'unpriced',
    }))
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for local-chat' }))
    fireEvent.change(within(region).getByRole('combobox', { name: 'Pricing source for USD' }), { target: { value: 'genai-prices' } })
    fireEvent.click(within(region).getAllByRole('button', { name: 'Update' })[0] as HTMLButtonElement)
    await waitFor(() => expect(within(region).getByText(/has no price for local-chat/)).toBeDefined())
    // No card for this SKU is not permission to forget which source was picked.
    fireEvent.click(within(region).getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement)
    await waitFor(() => expect(hoisted.saveCatalogDraft).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({
        id: 'local-chat',
        lists: expect.objectContaining({
          USD: expect.objectContaining({ sourceId: 'genai-prices', rates: {} }),
        }),
      }),
    ])))
  })

  it('names the case-variant candidates when an ambiguous source lookup is unpriced', async () => {
    hoisted.readPriceSourceRates.mockImplementation(async () => ({
      sourceId: 'genai-prices', sku: 'local-chat', currency: 'USD', kind: 'file', state: 'unpriced',
      candidates: ['Kimi-K3', 'kimi-k3'],
    }))
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for local-chat' }))
    fireEvent.change(within(region).getByRole('combobox', { name: 'Pricing source for USD' }), { target: { value: 'genai-prices' } })
    fireEvent.click(within(region).getAllByRole('button', { name: 'Update' })[0] as HTMLButtonElement)
    await waitFor(() => expect(within(region).getByText(/Kimi-K3, kimi-k3/)).toBeDefined())
    expect(within(region).getByText(/Use the exact model id from the source/)).toBeDefined()
  })

  // Transport-independent invariant: whatever a source adapter does — honour
  // cancellation, ignore it, or never answer — the busy glyph must clear by the
  // deadline. The second case is how a "…" comes back after a refactor.
  it.each([
    { name: 'rejects on abort', hang: (_source: string, _sku: string, signal?: AbortSignal) =>
      new Promise<never>((_resolve, fail) => {
        signal?.addEventListener('abort', () => fail(new Error('aborted')))
      }) },
    { name: 'ignores abort and never answers', hang: (_source: string, _sku: string, _signal?: AbortSignal) =>
      new Promise<never>(() => { /* deliberately pending */ }) },
  ])('never leaves Update pending when a source read $name', async ({ hang }) => {
    hoisted.readPriceSourceRates.mockImplementation(hang)
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for local-chat' }))
    fireEvent.change(within(region).getByRole('combobox', { name: 'Pricing source for USD' }), { target: { value: 'genai-prices' } })
    const update = within(region).getAllByRole('button', { name: 'Update' })[0] as HTMLButtonElement
    vi.useFakeTimers()
    try {
      fireEvent.click(update)
      expect(update.getAttribute('aria-busy')).toBe('true')
      expect(update.textContent).toContain('Working…')
      await act(async () => { vi.advanceTimersByTime(SOURCE_READ_TIMEOUT_MS) })
    } finally {
      vi.useRealTimers()
    }
    expect(update.textContent).toBe('Update')
    expect(within(region).getByText(/timed out/)).toBeDefined()
  })

  it('converts from the other currency when the source is calculate', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for claude-3' }))
    const usd = within(region).getByRole('combobox', { name: 'Pricing source for USD' }) as HTMLSelectElement
    fireEvent.change(usd, { target: { value: 'calculate' } })
    fireEvent.click(within(region).getAllByRole('button', { name: 'Update' })[0] as HTMLButtonElement)
    const output = within(region).getByRole('spinbutton', { name: 'output USD for claude-3' }) as HTMLInputElement
    expect(output.value).toBe('9.6119')
    expect(hoisted.readPriceSourceRates).not.toHaveBeenCalled()
  })

  it('keeps the stored source id suffix when recomputing a calculated list', async () => {
    // The row is a registry model, not a price-only orphan: membership seeds
    // from the catalog, so an id the draft does not carry would read `deleted`.
    hoisted.getCatalog.mockImplementation(async () => ({
      ...catalog,
      models: [...catalog.models, { id: 'converted-billing', state: 'active', priceSource: 'catalog', targets: [{ provider: 'openai', weight: 1 }] }],
    }))
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      items: [{
        id: 'converted-billing',
        billingCurrency: 'CNY',
        state: 'same',
        lists: {
          USD: { currency: 'USD', origin: 'upstream', sourceId: 'upstream@USD', rates: { input: 2.5 } },
          CNY: {
            currency: 'CNY', origin: 'calculated', sourceId: 'upstream@USD', rates: { input: 16.75 },
            calculatedFrom: { from: 'USD', rate: 6.7, asOf: '2026-11-27T00:00:00.000Z', generation: 10 },
          },
        },
      }],
    }))
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for converted-billing' }))
    // Rows are USD then CNY; the second Update recomputes the CNY list.
    fireEvent.click(within(region).getAllByRole('button', { name: 'Update' })[1] as HTMLButtonElement)
    fireEvent.click(within(region).getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement)
    const row = within(region).getByText('converted-billing').closest('tr') as HTMLElement
    expect(row.querySelectorAll('td')[2]?.textContent).toBe('upstream@USD')
  })

  it('clears only manual fields locally and leaves the row untouched until Save', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for claude-3' }))
    const clear = within(region).getByRole('button', { name: 'Clear' }) as HTMLButtonElement
    expect(clear.disabled).toBe(true)
    fireEvent.change(within(region).getByRole('combobox', { name: 'Pricing source for CNY' }), { target: { value: 'manual' } })
    expect(clear.disabled).toBe(false)
    const cny = within(region).getByRole('spinbutton', { name: 'input CNY for claude-3' }) as HTMLInputElement
    fireEvent.change(cny, { target: { value: '12.5' } })
    expect(cny.value).toBe('12.5')
    const usdInput = within(region).getByRole('spinbutton', { name: 'input USD for claude-3' }) as HTMLInputElement
    const before = usdInput.value
    fireEvent.click(clear)
    expect(cny.value).toBe('')
    // A non-manual currency keeps its fields; Clear never reaches the draft.
    expect(usdInput.value).toBe(before)
    expect(hoisted.saveCatalogDraft).not.toHaveBeenCalled()
    const row = within(region).getByText('claude-3').closest('tr') as HTMLElement
    expect(row.textContent).toContain('contract-2026')
    expect(row.textContent).not.toContain('drafted')
    // Only Save moves the edited lists and the bundle state into the draft.
    fireEvent.click(within(region).getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement)
    await waitFor(() => expect(within(region).getByText('claude-3').closest('tr')?.textContent).toContain('drafted'))
    expect(within(region).getByText('claude-3').closest('tr')?.textContent).toContain('manual')
  })

  it('previews a billing switch and requires confirmation outside the safe band but never blocks it', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: 'Edit prices for claude-3' }))
    const bills = within(region).getByRole('combobox', { name: 'Bills in for claude-3' })
    fireEvent.change(bills, { target: { value: 'USD' } })
    expect(within(region).getByText(/Bills in CNY/)).toBeDefined()
    const checkbox = within(region).getByRole('checkbox')
    expect(checkbox.checked).toBe(false)
    expect(within(region).getByText(/changes cost by/)).toBeDefined()
    // Confirmation is the gate; the switch is never made impossible.
    fireEvent.click(checkbox)
    expect(within(region).queryByRole('checkbox')).toBeNull()
    const save = within(region).getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    expect(within(region).queryByText(/Bills in CNY → USD/)).toBeNull()
  })

  it('re-reads the authored catalog on publish: bundle state turns active and source persists', async () => {
    const publishable = {
      ...catalog,
      models: catalog.models.map(model => ({ ...model, capabilities: ['chat'] })),
    }
    hoisted.getCatalog.mockImplementation(async () => publishable)
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [{
        sku: 'openai/gpt-4o/standard', modelId: 'gpt-4o', billingCurrency: 'USD',
        lists: { USD: { currency: 'USD', origin: 'website', sourceId: 'upstream@USD', rates: { input: 3 } } },
      }],
    })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    const rowFor = (): HTMLElement => within(table).getAllByRole('row')
      .find(row => within(row).queryByText('gpt-4o') !== null) as HTMLElement
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(rowFor().textContent).toContain('drafted'))

    // The billed catalog now carries the operator's provenance and the signed
    // models are active; the screen must drop its local draft overlay to see
    // both instead of reporting the row it edited before publishing.
    hoisted.getCatalog.mockImplementation(async () => ({
      ...catalog,
      models: publishable.models.map(model => ({ ...model, state: 'active' as const })),
    }))
    hoisted.readPriceCatalogDocument.mockImplementation(async () => ({
      ...document,
      items: [{
        id: 'gpt-4o', sku: 'openai/gpt-4o/standard', billingCurrency: 'USD', state: 'same',
        lists: { USD: { currency: 'USD', origin: 'contract', sourceId: 'contract-2026', rates: { input: 3 } } },
      }],
    }))
    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish prices' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply now' }))

    await waitFor(() => expect(hoisted.publishCatalog).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rowFor().textContent).toContain('active'))
    const cells = rowFor().querySelectorAll('td')
    expect(cells[1]?.textContent).toBe('file')
    expect(cells[2]?.textContent).toBe('contract-2026')
  })

  it('previews the changed model, source type, source and billing currency in four columns', async () => {
    renderScreen()
    const region = await ready()
    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish prices' })
    expect(within(dialog).getByText('1 model price(s) changed')).toBeDefined()
    expect(within(dialog).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual([
      'Changed model', 'Source type', 'Source', 'Bills in',
    ])
    const rows = within(dialog).getAllByRole('row')
    expect(rows).toHaveLength(2)
    expect(within(rows[1]!).getAllByRole('cell').map(cell => cell.textContent)).toEqual([
      'gpt-4o', 'website', 'upstream@USD', 'USD',
    ])
  })

  it('summarises every drafted row after a bulk sync in the publish dialog', async () => {
    hoisted.syncPriceCatalog.mockResolvedValueOnce({
      items: [
        {
          sku: 'openai/gpt-4o/standard', modelId: 'gpt-4o', billingCurrency: 'USD',
          lists: { USD: { currency: 'USD', origin: 'website', sourceId: 'genai-prices@USD', rates: { input: 3 } } },
        },
        {
          sku: 'claude-3', modelId: 'claude-3', billingCurrency: 'CNY',
          lists: { CNY: { currency: 'CNY', origin: 'manual', sourceId: 'manual', rates: { input: 18 } } },
        },
        {
          sku: 'local:mock-chat', modelId: 'local-chat', billingCurrency: 'USD',
          lists: { USD: { currency: 'USD', origin: 'file', sourceId: 'contract-2026', rates: { input: 1 } } },
        },
      ],
      kept: 3,
    })
    renderScreen()
    const region = await ready()
    const table = within(region).getByRole('table')
    fireEvent.click(within(region).getByRole('button', { name: 'Sync all' }))
    await waitFor(() => expect(within(table).getByText('claude-3').closest('tr')?.textContent).toContain('drafted'))
    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish prices' })
    expect(within(dialog).getByText('3 model price(s) changed')).toBeDefined()
    expect(within(dialog).getAllByRole('row')).toHaveLength(4)
    const claude = within(dialog).getByText('claude-3').closest('tr') as HTMLElement
    expect(within(claude).getAllByRole('cell').map(cell => cell.textContent)).toEqual([
      'claude-3', 'manual', '—', 'CNY',
    ])
  })

  it('seeds membership from the saved draft and keeps a pending deletion visible but read-only', async () => {
    hoisted.getRegistryDraft.mockImplementation(async () => ({
      savedAt: '2026-11-28T00:00:00.000Z',
      updatedAt: {},
      models: [{ ...catalog.models[0]!, capabilities: ['chat'], tiers: ['balanced'] }],
    }))
    renderScreen()
    const region = await ready()
    await within(region).findByText(/2 model\(s\) pending deletion are read-only here/)
    const table = within(region).getByRole('table')
    const rowFor = (id: string): HTMLElement => within(table).getAllByRole('row')
      .find(row => within(row).queryByText(id) !== null) as HTMLElement

    // The catalog still serves claude-3 and the price document still prices
    // it, but the saved draft no longer carries it: pending deletion.
    const pending = rowFor('claude-3')
    expect(within(pending).getByText('deleted')).toBeDefined()
    const edit = within(pending).getByRole('button', { name: 'Edit prices for claude-3' }) as HTMLButtonElement
    expect(edit.disabled).toBe(true)
    expect(within(region).getByText(/2 model\(s\) pending deletion are read-only here/)).toBeDefined()
    // Coverage describes the registry that stays, not the rows leaving it.
    const overview = screen.getByRole('region', { name: 'Price catalog overview' })
    expect(within(overview).getByText('1 / 1')).toBeDefined()
  })

  it('publishes only the saved draft, so a pending deletion is not resurrected', async () => {
    hoisted.getRegistryDraft.mockImplementation(async () => ({
      savedAt: '2026-11-28T00:00:00.000Z',
      updatedAt: {},
      models: [{ ...catalog.models[0]!, capabilities: ['chat'], tiers: ['balanced'] }],
    }))
    renderScreen()
    const region = await ready()
    await within(region).findByText(/2 model\(s\) pending deletion are read-only here/)
    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish prices' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply now' }))
    await waitFor(() => expect(hoisted.publishRegistry).toHaveBeenCalled())
    const input = hoisted.publishRegistry.mock.calls.at(-1)?.[0] as { models: Array<{ id: string }> }
    expect(input.models.map(model => model.id)).toEqual(['gpt-4o'])
  })

  it('re-seeds membership from the saved draft on Revert instead of resurrecting a deletion', async () => {
    hoisted.getRegistryDraft.mockImplementation(async () => ({
      savedAt: '2026-11-28T00:00:00.000Z',
      updatedAt: {},
      models: [{ ...catalog.models[0]!, capabilities: ['chat'], tiers: ['balanced'] }],
    }))
    renderScreen()
    const region = await ready()
    fireEvent.click(within(region).getByRole('button', { name: /Revert/ }))
    expect(await screen.findByText('Reverted to active registry v12')).toBeDefined()
    const table = within(region).getByRole('table')
    const pending = within(table).getAllByRole('row')
      .find(row => within(row).queryByText('claude-3') !== null) as HTMLElement
    expect(within(pending).getByText('deleted')).toBeDefined()
    expect(within(region).getByText(/2 model\(s\) pending deletion are read-only here/)).toBeDefined()
  })

  it('keeps stale calculated numbers and names the count in the publish preview', async () => {
    renderScreen()
    const region = await ready()
    const callout = await within(region).findByText(/1 calculated lists derive from an older document/)
    expect(callout).toBeDefined()
    fireEvent.click(within(region).getByRole('button', { name: 'Refresh converted' }))
    await waitFor(() => expect(hoisted.syncPriceCatalog).toHaveBeenCalledWith(expect.objectContaining({ convert: true })))
    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish prices' })
    expect(within(dialog).getByText(/1 calculated lists derive from an older document/)).toBeDefined()
    expect(within(dialog).getByText('gpt-4o')).toBeDefined()
  })

  it('dismisses the stale callout for this view only', async () => {
    renderScreen()
    const region = await ready()
    await within(region).findByText(/1 calculated lists derive from an older document/)
    fireEvent.click(within(region).getByRole('button', { name: 'Dismiss' }))
    expect(within(region).queryByText(/1 calculated lists derive from an older document/)).toBeNull()
    expect(hoisted.readPriceCatalogDocument).toHaveBeenCalledTimes(1)
  })
})
