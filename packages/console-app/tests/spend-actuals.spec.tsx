// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Spend } from '../src/screens/Spend.tsx'
import type { Session } from '../src/lib/api.ts'
import { money, resetLocale } from '../src/lib/format.ts'

/**
 * Actual spend by dimension and duration (the settled-ledger spend view).
 * The view is a read of the settled ledger: no period selector in the page
 * header, no id as a primary label, no fabricated zero table on failure.
 */

// Local structural types keep the fixture independent of the api.ts helper's
// export names; the contract is the wire shape only.
type Period = '1m' | '5m' | '1h' | '1d' | '1w'
interface Row {
  readonly id: string
  readonly name?: string
  readonly path?: string
  readonly requests: number
  readonly costMicros: number
  readonly inputTokens: number
  readonly outputTokens: number
}
interface Breakdown {
  readonly window: Period
  readonly computedAt: string
  readonly orgUnits: readonly Row[]
  readonly budgetTags: readonly Row[]
  readonly apiKeys: readonly Row[]
  readonly models: readonly Row[]
}

const UUID = '11111111-1111-1111-1111-111111111111'
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function row(id: string, name: string | undefined, index = 0, path?: string): Row {
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(path === undefined ? {} : { path }),
    requests: index + 1,
    costMicros: 1_250_000 + index,
    inputTokens: 100 + index,
    outputTokens: 20 + index,
  }
}

function fixture(window: Period = '5m', count = 2): Breakdown {
  const rows = (prefix: string, label: string, withPath = false): readonly Row[] =>
    Array.from({ length: count }, (_, index) => row(
      `${prefix}_${index}`,
      `${label} ${index}`,
      index,
      withPath ? `acme/eng/${UUID}` : undefined,
    ))
  return {
    window,
    computedAt: '2026-11-23T10:00:00.000Z',
    orgUnits: rows('unit', 'Org unit', true),
    budgetTags: rows('tag', 'Tag'),
    apiKeys: rows('key', 'API key'),
    models: rows('model', 'Model'),
  }
}

const statement = {
  id: 'st_1',
  period: '2026-10',
  policy: 'direct',
  policyVersion: '1',
  closedAt: '2026-11-01T00:00:00.000Z',
  timezone: 'UTC',
  currency: 'USD' as const,
  lines: [{
    path: `acme/eng/${UUID}`,
    costMicros: 500_000,
    tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    requests: 2,
    unpricedRequests: 0,
  }],
  totals: {
    costMicros: 500_000,
    tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    requests: 2,
    unpricedRequests: 0,
  },
}

const hoisted = vi.hoisted(() => ({
  spendBreakdown: vi.fn(),
  listStatements: vi.fn(),
  closePeriod: vi.fn(),
  getStatement: vi.fn(),
  getStatementFocus: vi.fn(),
  getStatementXlsx: vi.fn(),
  getStatementPdf: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    spendBreakdown: hoisted.spendBreakdown,
    listStatements: hoisted.listStatements,
    closePeriod: hoisted.closePeriod,
    getStatement: hoisted.getStatement,
    getStatementFocus: hoisted.getStatementFocus,
    getStatementXlsx: hoisted.getStatementXlsx,
    getStatementPdf: hoisted.getStatementPdf,
  }
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

beforeEach(() => {
  hoisted.spendBreakdown.mockReset()
  hoisted.spendBreakdown.mockImplementation(async (window: Period) => fixture(window))
  hoisted.listStatements.mockReset()
  hoisted.listStatements.mockImplementation(async () => [])
  hoisted.closePeriod.mockReset()
  hoisted.getStatement.mockReset()
  hoisted.getStatement.mockImplementation(async () => statement)
  hoisted.getStatementFocus.mockReset()
  hoisted.getStatementXlsx.mockReset()
  hoisted.getStatementPdf.mockReset()
})

afterEach(() => {
  cleanup()
  resetLocale()
  vi.clearAllMocks()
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
        <ToastProvider><Spend /></ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

describe('the Actual spend duration', () => {
  it('offers the five durations in the region header, not the page header, and refetches on change', async () => {
    renderScreen()
    const actual = await screen.findByRole('region', { name: 'Actual spend' })
    const group = within(actual).getByRole('group', { name: 'Actual spend time window' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map(button => button.textContent)).toEqual(['1 min', '5 min', '1 hr', '1 day', '1 week'])
    expect(buttons.map(button => button.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false', 'false', 'false'])
    await waitFor(() => expect(hoisted.spendBreakdown).toHaveBeenCalledWith('5m'))

    // The screen has no page header: the durations live in the region.
    expect(document.querySelector('.pagehead')).toBeNull()

    fireEvent.click(buttons[4]!)
    expect(buttons[4]!.getAttribute('aria-pressed')).toBe('true')
    expect(buttons[1]!.getAttribute('aria-pressed')).toBe('false')
    await waitFor(() => expect(hoisted.spendBreakdown).toHaveBeenCalledWith('1w'))
    await waitFor(() => expect(within(actual).getByText(/window 1w · computed at 2026-11-23 10:00:00/)).toBeTruthy())
  })

  it('names the ledger basis and the overlapping tag rows in the footer', async () => {
    renderScreen()
    const actual = await screen.findByRole('region', { name: 'Actual spend' })
    const footer = actual.querySelector('.region__foot') as HTMLElement
    await waitFor(() => expect(footer.textContent).toContain('window 5m · computed at 2026-11-23 10:00:00'))
    expect(footer.textContent).toContain('settled ledger rows only, not live reservations')
    expect(footer.textContent).toContain('budget-tag rows overlap: a request with N tags is counted in each')
  })
})

describe('the Actual spend dimensions', () => {
  const names = ['Org unit spend', 'Budget tag spend', 'API key spend', 'Model spend']
  const columns = ['Unit', 'Tag', 'API key', 'Model']
  const labels = ['Org unit', 'Tag', 'API key', 'Model']
  const prefixes = ['unit', 'tag', 'key', 'model']

  it('renders the four sections in order with name-only labels, money and ten-row paging', async () => {
    hoisted.spendBreakdown.mockImplementation(async (window: Period) => fixture(window, 12))
    renderScreen()
    await screen.findByRole('region', { name: 'Model spend' })

    const sections = names.map(name => screen.getByRole('region', { name }) as HTMLElement)
    expect([...document.querySelectorAll('.region')].map(node => node.getAttribute('aria-label')).slice(0, 6))
      .toEqual(['Actual spend', ...names, 'Statements'])

    sections.forEach((section, index) => {
      expect(within(section).getAllByRole('columnheader').map(header => header.textContent))
        .toEqual([columns[index], 'Requests', 'Cost', 'Input tokens', 'Output tokens'])
      expect(section.querySelectorAll('tbody tr')).toHaveLength(10)
      expect(within(section).getByText('1 - 10 of 12')).toBeTruthy()
      expect(within(section).getByText(`${labels[index]} 0`)).toBeTruthy()
      expect(within(section).queryByText(`${prefixes[index]}_0`)).toBeNull()
      expect(section.textContent).not.toMatch(UUID_RE)
    })

    const org = sections[0]!
    const firstRow = org.querySelector('tbody tr')!
    expect(firstRow.querySelectorAll('td')[2]!.textContent).toBe(money(1_250_000))
    expect(firstRow.querySelector('td')!.textContent).toContain('acme/eng')

    fireEvent.click(within(org).getByRole('button', { name: 'Next' }))
    expect(org.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(within(org).getByText('11 - 12 of 12')).toBeTruthy()
    expect(within(org).getByText('Org unit 11')).toBeTruthy()
    expect(within(org).queryByText('Org unit 0')).toBeNull()
    // Each table owns its own page.
    expect(sections[1]!.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(within(sections[1]!).getByText('1 - 10 of 12')).toBeTruthy()

    fireEvent.click(within(org).getByRole('button', { name: 'Previous' }))
    expect(within(org).getByText('1 - 10 of 12')).toBeTruthy()
  })

  it('uses the API name in every dimension even when it equals the id', async () => {
    const named: Breakdown = {
      ...fixture(),
      orgUnits: [row('11111111-1111-4111-8111-111111111111', 'Platform Engineering')],
      budgetTags: [row('22222222-2222-4222-8222-222222222222', 'Customer Batch')],
      apiKeys: [row('key_33333333', 'Production Gateway')],
      models: [
        row('model_44444444', 'Chat Model'),
        row('model_same', 'model_same'),
      ],
    }
    hoisted.spendBreakdown.mockImplementation(async () => named)
    renderScreen()

    const cases = [
      ['Org unit spend', 'Platform Engineering', '11111111-1111-4111-8111-111111111111'],
      ['Budget tag spend', 'Customer Batch', '22222222-2222-4222-8222-222222222222'],
      ['API key spend', 'Production Gateway', 'key_33333333'],
      ['Model spend', 'Chat Model', 'model_44444444'],
    ] as const
    for (const [sectionName, expectedName, id] of cases) {
      const section = await screen.findByRole('region', { name: sectionName })
      expect(section.querySelector('tbody tr td')?.textContent).toBe(expectedName)
      expect(within(section).queryByText('unnamed')).toBeNull()
      expect(within(section).queryByText(id)).toBeNull()
    }

    const models = screen.getByRole('region', { name: 'Model spend' })
    const sameName = within(models).getByText('model_same').closest('tr')!
    expect(within(sameName).queryByText('unnamed')).toBeNull()
  })

  it('renders unnamed only for an absent or blank API name', async () => {
    const missingNames: Breakdown = {
      ...fixture(),
      orgUnits: [row('unit_missing', undefined)],
      budgetTags: [row('tag_blank', '   ')],
      apiKeys: [row('key_blank', '')],
      models: [row('model_missing', undefined)],
    }
    hoisted.spendBreakdown.mockImplementation(async () => missingNames)
    renderScreen()

    for (const sectionName of names) {
      const section = await screen.findByRole('region', { name: sectionName })
      expect(within(section).getByText('unnamed')).toBeTruthy()
      expect(section.querySelector('tbody tr td')?.textContent).toBe('unnamed')
    }
    expect(screen.queryByText('unit_missing')).toBeNull()
    expect(screen.queryByText('tag_blank')).toBeNull()
    expect(screen.queryByText('key_blank')).toBeNull()
    expect(screen.queryByText('model_missing')).toBeNull()
  })

  it('names an empty dimension instead of drawing a zero-cost table', async () => {
    const empty: Breakdown = { ...fixture(), orgUnits: [], budgetTags: [], apiKeys: [], models: [] }
    hoisted.spendBreakdown.mockImplementation(async () => empty)
    renderScreen()
    expect(await screen.findByText('No org unit spend in this window')).toBeTruthy()
    expect(screen.getByText('No budget tag spend in this window')).toBeTruthy()
    expect(screen.getByText('No api key spend in this window')).toBeTruthy()
    expect(screen.getByText('No model spend in this window')).toBeTruthy()
    expect(document.querySelectorAll('table.tbl')).toHaveLength(0)
  })

  it('shows a named error with Retry and never a fabricated zero table on failure', async () => {
    hoisted.spendBreakdown.mockRejectedValueOnce(new Error('ledger read refused'))
    renderScreen()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('The actual spend breakdown could not be read')
    expect(alert.textContent).toContain('ledger read refused')
    expect(document.querySelectorAll('table.tbl')).toHaveLength(0)

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await screen.findByRole('region', { name: 'Org unit spend' })
    expect(hoisted.spendBreakdown).toHaveBeenCalledTimes(2)
  })
})

describe('the Statements region', () => {
  it('owns the only Close period button, and the dialog still opens', async () => {
    renderScreen()
    const statements = await screen.findByRole('region', { name: 'Statements' })
    expect(within(statements).getByRole('button', { name: 'Close period' })).toBeTruthy()
    expect(document.querySelector('.pagehead')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Close period' })).toHaveLength(1)

    fireEvent.click(within(statements).getByRole('button', { name: 'Close period' }))
    expect(await screen.findByRole('dialog', { name: 'Close period' })).toBeTruthy()
  })

  it('renders statement detail values without monospace and resolves a path fallback to a name', async () => {
    hoisted.listStatements.mockImplementation(async () => [{
      id: 'st_1', period: '2026-10', policy: 'direct', policyVersion: '1', closedAt: '2026-11-01T00:00:00.000Z',
    }])
    renderScreen()
    fireEvent.click(await screen.findByRole('row', { name: /Statement 2026-10/ }))
    const drawer = await screen.findByRole('dialog', { name: 'Statement 2026-10' })
    await waitFor(() => expect(drawer.querySelectorAll('dd').length).toBeGreaterThan(0))
    const values = [...drawer.querySelectorAll('dd')]
    expect(values.length).toBeGreaterThan(0)
    expect(values.some(value => value.querySelector('.u-mono') !== null)).toBe(false)
    expect(within(drawer).getByText('acme/eng')).toBeTruthy()
    expect(drawer.textContent).not.toMatch(UUID_RE)
    await waitFor(() => expect(hoisted.getStatement).toHaveBeenCalledWith('st_1', expect.anything()))
  })
})
