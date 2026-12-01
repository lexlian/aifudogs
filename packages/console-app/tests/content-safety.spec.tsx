// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { SessionContext } from '../src/app/session-context.ts'
import { ContentSafety } from '../src/screens/ContentSafety.tsx'
import type { CatalogSnapshot, GuardrailPolicyResponse, GuardrailRuleSummary, Session } from '../src/lib/api.ts'

/**
 * The Content safety layout.
 *
 * What matters here is the screen's new shape: one full-width decisions strip,
 * then two fixed-height panes, with the detector pack in a three-column table
 * grouped by family. The browser suite measures the real 560px panes.
 */

const hoisted = vi.hoisted(() => ({
  getCatalog: vi.fn(),
  getGatewayBundle: vi.fn(),
  getGuardrailPolicy: vi.fn(),
  saveGuardrailPolicy: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getCatalog: hoisted.getCatalog,
    getGatewayBundle: hoisted.getGatewayBundle,
    getGuardrailPolicy: hoisted.getGuardrailPolicy,
    saveGuardrailPolicy: hoisted.saveGuardrailPolicy,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    Link: ({ children, 'aria-label': label }: { readonly children?: ReactNode; readonly 'aria-label'?: string }) => (
      <a href="#" aria-label={label}>{children}</a>
    ),
  }
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

const rules: readonly GuardrailRuleSummary[] = [
  { id: 'credentials.employee-number', category: 'credentials', description: 'Employee numbers', source: 'file' },
  { id: 'pii.email', category: 'pii', description: 'Email addresses', source: 'builtin' },
  { id: 'pii.phone', category: 'pii', description: 'Phone numbers', source: 'builtin' },
]

const catalog: CatalogSnapshot = {
  generatedAt: '2026-11-22T09:00:00.000Z',
  models: [],
  rateCard: null,
  guardrails: { decided: 42, blocked: 3, revised: 5, degraded: 1, bySurface: {}, byRule: {} },
  guardrailRules: rules,
}

const policy: GuardrailPolicyResponse = { orgId: 'acme', policy: { mode: 'block' } }

function renderScreen(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ContentSafety />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  hoisted.getCatalog.mockReset().mockResolvedValue(catalog)
  // No bundle channel by default: a 501 is legacy mode, not a visible error.
  hoisted.getGatewayBundle.mockReset().mockRejectedValue(new Error('not configured'))
  hoisted.getGuardrailPolicy.mockReset().mockResolvedValue(policy)
  hoisted.saveGuardrailPolicy.mockReset().mockResolvedValue(policy)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('the Content safety layout', () => {

  it('shows one category per tab with its rule count, in pack order', async () => {
    renderScreen()
    const table = await screen.findByRole('table', { name: 'Detector pack' })
    expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent))
      .toEqual(['Rule', 'Source', 'Description'])
    // The detector table shares the console's sort and pager vocabulary.
    expect(within(table).getAllByRole('columnheader').every(cell => cell.getAttribute('aria-sort') === 'none')).toBe(true)
    expect(within(table).getByRole('button', { name: 'Sort by Rule (ascending)' })).toBeTruthy()
    expect(screen.getByText('1 - 1 of 1')).toBeTruthy()

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map(tab => tab.textContent)).toEqual(['credentials (1)', 'pii (2)'])
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false')
    expect(table.querySelectorAll('tr.detector-group')).toHaveLength(0)
    expect(table.querySelectorAll('tbody[data-detector-category]')).toHaveLength(1)
  })

  it('switches categories and keeps the rule link, source chip and description in the active tab', async () => {
    renderScreen()
    await screen.findByRole('table', { name: 'Detector pack' })
    const table = screen.getByRole('table', { name: 'Detector pack' })

    // The first category is active by default; clicking another tab replaces
    // the rows rather than stacking a second group into the same table.
    const credentials = table.querySelector('tbody[data-detector-category="credentials"]') as HTMLElement
    expect(credentials.querySelectorAll('tr')).toHaveLength(1)
    expect(within(credentials).getByRole('link', { name: 'See guardrail decisions for credentials.employee-number' })).toBeDefined()
    expect(credentials.textContent).toContain('file')
    expect(credentials.textContent).toContain('Employee numbers')

    fireEvent.click(screen.getByRole('tab', { name: 'pii (2)' }))
    const pii = table.querySelector('tbody[data-detector-category="pii"]') as HTMLElement
    expect(pii).not.toBeNull()
    expect(table.querySelector('tbody[data-detector-category="credentials"]')).toBeNull()
    expect(pii.querySelectorAll('tr')).toHaveLength(2)
    expect(within(pii).getByRole('link', { name: 'See guardrail decisions for pii.email' })).toBeDefined()
    expect(pii.textContent).toContain('builtin')
    expect(pii.textContent).toContain('Phone numbers')
  })

  it('sorts the detector pack with SortHeader without changing the active tab', async () => {
    renderScreen()
    const table = await screen.findByRole('table', { name: 'Detector pack' })
    fireEvent.click(screen.getByRole('tab', { name: 'pii (2)' }))
    const pii = table.querySelector('tbody[data-detector-category="pii"]') as HTMLElement
    const ids = (): string[] => [...pii.querySelectorAll('a')].map(link => link.textContent ?? '')
    expect(ids()).toEqual(['pii.email', 'pii.phone'])

    fireEvent.click(within(table).getByRole('button', { name: 'Sort by Rule (ascending)' }))
    expect(ids()).toEqual(['pii.email', 'pii.phone'])
    fireEvent.click(within(table).getByRole('button', { name: 'Sort by Rule (descending)' }))
    expect(ids()).toEqual(['pii.phone', 'pii.email'])
    expect(pii.getAttribute('data-detector-category')).toBe('pii')
  })

  it('shows a loading state while the catalog read is pending', async () => {
    let resolve!: (value: CatalogSnapshot) => void
    hoisted.getCatalog.mockReturnValueOnce(new Promise<CatalogSnapshot>(done => { resolve = done }))
    renderScreen()
    const message = await screen.findByText('No data plane has reported its detector pack yet.')
    expect(message.closest('.state')?.className).toContain('state--loading')
    await act(async () => { resolve(catalog) })
  })

  it('preserves the no-pack and no-tally states', async () => {
    hoisted.getCatalog.mockResolvedValue({ ...catalog, guardrails: null, guardrailRules: undefined })
    renderScreen()
    const message = await screen.findByText('No data plane has reported its detector pack yet.')
    await waitFor(() => expect(message.closest('.state')?.className).toContain('state--empty'))
    expect(screen.getByText(/The catalog has not reported a decision tally yet/)).toBeDefined()
    expect(screen.queryByRole('table', { name: 'Detector pack' })).toBeNull()
  })

  it('has no add-category UI and toggles existing categories without deleting them', async () => {
    renderScreen()
    await screen.findByRole('button', { name: 'Save policy' })
    expect(screen.queryByLabelText('Add a category')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add category' })).toBeNull()

    // Disabling omits the category from the saved map; the row stays visible
    // with a locked mode select until it is enabled again.
    fireEvent.click(screen.getByRole('button', { name: 'Disable pii' }))
    const enableToggle = screen.getByRole('button', { name: 'Enable pii' })
    expect(enableToggle.getAttribute('aria-pressed')).toBe('true')
    expect(enableToggle.className).toContain('iconbtn')
    expect(enableToggle.querySelector('svg')).not.toBeNull()
    expect(screen.getByRole('combobox', { name: 'Mode for pii' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    await waitFor(() => expect(hoisted.saveGuardrailPolicy).toHaveBeenCalled())
    expect(Object.keys(hoisted.saveGuardrailPolicy.mock.calls[0]![0].categories)).toEqual(['credentials'])

    fireEvent.click(screen.getByRole('button', { name: 'Enable pii' }))
    expect(screen.getByRole('combobox', { name: 'Mode for pii' }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    await waitFor(() => expect(hoisted.saveGuardrailPolicy).toHaveBeenCalledTimes(2))
    expect(Object.keys(hoisted.saveGuardrailPolicy.mock.calls[1]![0].categories)).toEqual(['credentials', 'pii'])
  })

  it('keeps the legacy guardrail success chip when no bundle channel is configured', async () => {
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Save policy' }))
    expect(await screen.findByText('saved · applied on the next bundle')).toBeDefined()
    expect(screen.queryByText(/staged as a bundle draft/)).toBeNull()
  })

  it('stages the guardrail policy as a draft when the bundle channel is configured', async () => {
    hoisted.getGatewayBundle.mockResolvedValueOnce({ version: 1 })
    renderScreen()
    await waitFor(() => expect(hoisted.getGatewayBundle).toHaveBeenCalled())
    await act(async () => {})
    fireEvent.click(await screen.findByRole('button', { name: 'Save policy' }))
    expect(await screen.findByText('Guardrail policy staged as a bundle draft — activate it in Gateway bundle config.')).toBeDefined()
    expect(screen.queryByText('saved · applied on the next bundle')).toBeNull()
  })

  it('has no tenant JSON editor and preserves saved overrides on save', async () => {
    const tenants = { acme: { mode: 'block', categories: { pii: 'revise' } } }
    hoisted.getGuardrailPolicy.mockResolvedValueOnce({ ...policy, policy: { mode: 'block', tenants } })
    renderScreen()
    await screen.findByRole('button', { name: 'Save policy' })
    expect(screen.queryByLabelText('Per-tenant overrides (JSON)')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    await waitFor(() => expect(hoisted.saveGuardrailPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ tenants }),
    ))
  })
})
