// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { SessionContext } from '../src/app/session-context.ts'
import { Plugins } from '../src/screens/Plugins.tsx'
import type { CatalogSnapshot, Session } from '../src/lib/api.ts'

const hoisted = vi.hoisted(() => ({ getCatalog: vi.fn() }))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return { ...actual, getCatalog: hoisted.getCatalog }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    Link: ({ children }: { readonly children?: ReactNode }) => children,
    useNavigate: () => () => Promise.resolve(),
  }
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

const catalog: CatalogSnapshot = {
  generatedAt: '2026-11-18T09:00:00.000Z',
  models: [],
  rateCard: null,
  plugins: [
    {
      name: 'guardrail.layer-1', priority: 0, streamInspector: false,
      phases: [
        { phase: 'request', policy: 'fail-closed', priority: 0 },
        // A handler can override the plugin-level default of 0.
        { phase: 'egressGuard', policy: 'fail-open', priority: 10 },
      ],
    },
    {
      // A snapshot written before per-phase priorities were reported has no
      // priority on its phase entries.
      name: 'audit.chain', priority: 0, streamInspector: false,
      phases: [{ phase: 'audit', policy: 'skip' }],
    },
  ],
}

// Distinct values in every column so each header produces a different order.
const sortableCatalog: CatalogSnapshot = {
  ...catalog,
  plugins: [
    { name: 'alpha', priority: 3, streamInspector: false, phases: [
      { phase: 'request', policy: 'fail-closed' },
      { phase: 'audit', policy: 'fail-closed' },
      { phase: 'egressGuard', policy: 'fail-closed' },
    ] },
    { name: 'bravo', priority: 1, streamInspector: true, phases: [
      { phase: 'request', policy: 'fail-open' },
    ] },
    { name: 'charlie', priority: 2, streamInspector: false, phases: [
      { phase: 'request', policy: 'skip' },
      { phase: 'audit', policy: 'skip' },
    ] },
  ],
}

function columnNames(table: HTMLElement): string[] {
  return [...table.querySelectorAll('tbody tr')].map(row => row.querySelector('td')?.textContent ?? '')
}

function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <Plugins />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('the Plugins inventory table', () => {


  it('shows phases and policies as separate, aligned columns with full policy names', async () => {
    hoisted.getCatalog.mockResolvedValue(catalog)
    renderScreen()
    const table = await screen.findByRole('table')
    const headers = within(table).getAllByRole('columnheader').map(node => node.textContent)
    expect(headers).toEqual(['Plugin', 'Default priority', 'Phases', 'Policies', 'Extra'])

    // The two cells align by row, so `egressGuard` pairs with `fail-open`.
    const guardrail = within(table).getByText('guardrail.layer-1').closest('tr')!
    const cells = within(guardrail).getAllByRole('cell')
    expect(cells[1]!.textContent).toBe('0')
    expect(cells[2]!.textContent).toBe('request · p0egressGuard · p10')
    expect(cells[3]!.textContent).toContain('fail-closed')
    expect(cells[3]!.textContent).toContain('fail-open')
    expect(within(cells[3]!).getByTitle('egressGuard: fail-open')).toBeTruthy()
  })

  it('renders a legacy phase entry with no priority as the bare phase name', async () => {
    hoisted.getCatalog.mockResolvedValue({
      ...catalog,
      plugins: [{
        name: 'legacy.plugin', priority: 7, streamInspector: false,
        phases: [{ phase: 'audit', policy: 'fail-closed' }],
      }],
    })
    renderScreen()
    const table = await screen.findByRole('table')
    const row = within(table).getByText('legacy.plugin').closest('tr')!
    const cells = within(row).getAllByRole('cell')
    // No `p…` suffix, and the plugin-level default (7) is not borrowed for the
    // phase — it stays in its own column.
    expect(cells[2]!.textContent).toBe('audit')
    expect(cells[2]!.textContent).not.toMatch(/p\d/)
    expect(cells[1]!.textContent).toBe('7')
  })

  it('reports a stream-inspector-backed streamChunk instead of calling it absent', async () => {
    hoisted.getCatalog.mockResolvedValue({
      ...catalog,
      plugins: [
        ...(catalog.plugins ?? []),
        { name: 'guardrail.stream', priority: 0, streamInspector: true, phases: [] },
      ],
    })
    renderScreen()
    await screen.findByRole('table')
    const steps = [...document.querySelectorAll('.binding__step')]
    const cell = steps.find(step => step.querySelector('.binding__k')?.textContent === 'streamChunk')!
    // Same predicate as the Overview gate line: an inspector proves coverage,
    // so the strip names it rather than claiming no handler means no phase.
    expect(cell.querySelector('.binding__v')?.textContent).toBe('1 stream inspector')
    expect(screen.getByText(/Stream inspectors cover/)).toBeTruthy()
    expect(screen.getByText(/records the degradation\.$/)).toBeTruthy()
    expect(screen.queryByText(/degradation。/)).toBeNull()
  })


  it('draws four Overview-style statement cards and no Reported card', async () => {
    hoisted.getCatalog.mockResolvedValue(catalog)
    renderScreen()
    await screen.findByRole('table')
    const cards = [...document.querySelectorAll('.readouts > .readout')]
    expect(cards).toHaveLength(4)
    expect(cards.every(card => card.classList.contains('readout--lines'))).toBe(true)
    // One strip, statements only: no large value and no second row.
    expect(document.querySelectorAll('.readouts')).toHaveLength(1)
    expect(document.querySelectorAll('.readout__value')).toHaveLength(0)
    expect(cards.map(card => card.querySelector('.readout__label')?.textContent)).toEqual([
      'Plugins: 2',
      'Phase handlers: 3',
      'Non-blocking policies: 2',
      'Stream inspectors: 0',
    ])
    expect(screen.queryByText(/Reported/)).toBeNull()
  })

  it('pages the inventory through the shared Pager', async () => {
    hoisted.getCatalog.mockResolvedValue({
      ...catalog,
      plugins: Array.from({ length: 12 }, (_, index) => ({
        name: `plugin.${index}`, priority: 0, streamInspector: false,
        phases: [{ phase: 'request', policy: 'fail-closed' }],
      })),
    })
    renderScreen()
    const table = await screen.findByRole('table')
    expect(table.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(screen.getByText('1 - 10 of 12')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    const next = screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement
    expect(next.disabled).toBe(false)

    fireEvent.click(next)
    // Names sort lexicographically, so the second page holds the tail.
    expect(columnNames(table)).toEqual(['plugin.8', 'plugin.9'])
    expect(screen.getByText('11 - 12 of 12')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('lists plugins name-ascending on first paint and toggles the Plugin header', async () => {
    hoisted.getCatalog.mockResolvedValue(sortableCatalog)
    renderScreen()
    const table = await screen.findByRole('table')
    expect(columnNames(table)).toEqual(['alpha', 'bravo', 'charlie'])
    const header = within(table).getAllByRole('columnheader')[0]!
    expect(header.getAttribute('aria-sort')).toBe('ascending')
    const button = within(header).getByRole('button')
    expect(button.querySelector('svg')).not.toBeNull()
    expect(button.getAttribute('aria-label')).toContain('(descending)')

    fireEvent.click(button)
    expect(header.getAttribute('aria-sort')).toBe('descending')
    expect(button.getAttribute('aria-label')).toContain('(ascending)')
    expect(columnNames(table)).toEqual(['charlie', 'bravo', 'alpha'])

    fireEvent.click(button)
    expect(header.getAttribute('aria-sort')).toBe('ascending')
    expect(columnNames(table)).toEqual(['alpha', 'bravo', 'charlie'])
  })

  it.each([
    { label: 'Default priority', order: ['bravo', 'charlie', 'alpha'] },
    { label: 'Phases', order: ['bravo', 'charlie', 'alpha'] },
    { label: 'Policies', order: ['alpha', 'bravo', 'charlie'] },
    { label: 'Extra', order: ['alpha', 'charlie', 'bravo'] },
  ])('sorts the full inventory by $label and toggles its aria-sort', async ({ label, order }) => {
    hoisted.getCatalog.mockResolvedValue(sortableCatalog)
    renderScreen()
    const table = await screen.findByRole('table')
    expect(columnNames(table)).toEqual(['alpha', 'bravo', 'charlie'])
    const header = within(table).getAllByRole('columnheader').find(node => node.textContent?.startsWith(label))!
    expect(header.getAttribute('aria-sort')).toBe('none')
    const button = within(header).getByRole('button')
    expect(button.querySelector('svg')).not.toBeNull()

    fireEvent.click(button)
    expect(header.getAttribute('aria-sort')).toBe('ascending')
    expect(button.getAttribute('aria-label')).toContain('(descending)')
    expect(columnNames(table)).toEqual(order)

    fireEvent.click(button)
    expect(header.getAttribute('aria-sort')).toBe('descending')
    expect(button.getAttribute('aria-label')).toContain('(ascending)')
    expect(columnNames(table)).toEqual([...order].reverse())
  })
})
