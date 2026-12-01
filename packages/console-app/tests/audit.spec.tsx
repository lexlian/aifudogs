// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { Audit } from '../src/screens/Audit.tsx'
import type { AuditEntry, Session } from '../src/lib/api.ts'

/**
 * The Audit screen's URL-backed trail query.
 *
 * The form carries q/actor/target/since/limit through the URL. actor, target,
 * since and limit are server filters (POST /admin/audit via `queryAudit`); q is
 * a keyword over the returned rows, and says so in the UI. The fixed
 * `action=audit:verify:audit` history stays a separate, labelled view.
 */

const hoisted = vi.hoisted(() => ({
  search: {} as Record<string, string>,
  navigate: vi.fn(),
  queryAudit: vi.fn(),
  getUsage: vi.fn(),
  verifyAudit: vi.fn(),
  exportAuditPack: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    queryAudit: hoisted.queryAudit,
    getUsage: hoisted.getUsage,
    verifyAudit: hoisted.verifyAudit,
    exportAuditPack: hoisted.exportAuditPack,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => hoisted.navigate,
    useSearch: () => hoisted.search,
  }
})

function entry(seq: number, actor: string, target: string): AuditEntry {
  return {
    seq,
    orgId: 'acme',
    requestId: `req_${seq}`,
    actor,
    action: 'budget:write',
    target,
    scope: 'acme',
    outcome: 'allow',
    at: '2026-11-20T10:00:00.000Z',
    payload: JSON.stringify({ detail: 'a budget limit was written' }),
  }
}

const trail = {
  count: 3,
  chainId: 'inference',
  entries: [entry(3, 'alice', 'budget_limit:1'), entry(2, 'bob', 'chain'), entry(1, 'alice', 'chain')],
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { randomUUID: () => 'view_test' },
  })
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:test' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

beforeEach(() => {
  hoisted.search = {}
  hoisted.navigate.mockReset()
  // The history view and the trail view use the same client. Key the mock on
  // the fixed action so each call returns its own page.
  hoisted.queryAudit.mockReset().mockImplementation((options: Record<string, unknown>) =>
    Promise.resolve(options['action'] === 'audit:verify:audit' ? { count: 0, entries: [], chainId: 'inference' } : trail))
  hoisted.getUsage.mockReset().mockResolvedValue({ count: 12 })
  hoisted.verifyAudit.mockReset()
  hoisted.exportAuditPack.mockReset()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const admin: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={admin}>
        <Audit />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

describe('the Audit trail query', () => {
  it('offers the five URL-backed filters and keeps verification history separate', async () => {
    renderScreen()
    expect(screen.getByLabelText('Keyword in loaded rows')).toBeDefined()
    expect(screen.getByLabelText('Actor')).toBeDefined()
    expect(screen.getByLabelText('Target')).toBeDefined()
    expect(screen.getByLabelText('Since')).toBeDefined()
    expect(screen.getByLabelText('Rows per page')).toBeDefined()
    expect(screen.getByText('Previous checks')).toBeDefined()
    expect(screen.getByText('Audit trail query')).toBeDefined()
    expect(screen.getByText('No trail query has run')).toBeDefined()
    await waitFor(() => expect(hoisted.queryAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'audit:verify:audit', limit: 6 }),
      expect.anything(),
      'view_view_test',
    ))
  })

  it('turns the staged form into the searched URL', () => {
    renderScreen()
    fireEvent.change(screen.getByLabelText('Keyword in loaded rows'), { target: { value: 'budget' } })
    fireEvent.change(screen.getByLabelText('Actor'), { target: { value: 'alice' } })
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'chain' } })
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '25' } })
    fireEvent.click(screen.getByRole('button', { name: 'Query trail' }))

    expect(hoisted.navigate).toHaveBeenCalledTimes(1)
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: Record<string, string> }
    expect(call.search).toEqual({ q: 'budget', actor: 'alice', target: 'chain', limit: '25' })
  })

  it('seeds the form from the URL and sends actor, target, since and limit to the server', async () => {
    hoisted.search = { actor: 'alice', target: 'chain', since: '2026-11-01T00:00:00.000Z', limit: '25' }
    renderScreen()

    expect((screen.getByLabelText('Actor') as HTMLInputElement).value).toBe('alice')
    expect((screen.getByLabelText('Target') as HTMLInputElement).value).toBe('chain')
    expect((screen.getByLabelText('Rows per page') as HTMLSelectElement).value).toBe('25')
    await waitFor(() => expect(hoisted.queryAudit).toHaveBeenCalledWith(
      {
        actor: 'alice',
        target: 'chain',
        since: '2026-11-01T00:00:00.000Z',
        limit: 25,
      },
      expect.anything(),
      'view_view_test',
    ))
  })

  it('renders the trail the query returned, without touching the fixed history view', async () => {
    hoisted.search = { actor: 'alice' }
    renderScreen()
    expect(await screen.findByText(/3 entries loaded for this window/)).toBeDefined()
    const table = screen.getByRole('table', { name: 'Audit trail query' })
    expect(within(table).getAllByRole('row')).toHaveLength(4)
    expect(within(table).getAllByText('budget:write')).toHaveLength(3)
    // Every scalar trail column carries a SortHeader, and the shared pager is
    // drawn whenever rows render.
    expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent))
      .toEqual(['When', 'Actor', 'Action', 'Target', 'Outcome'])
    expect(within(table).getAllByRole('columnheader').every(cell => cell.getAttribute('aria-sort') === 'none')).toBe(true)
    expect(screen.getByText('1 - 3 of 3')).toBeTruthy()
  })

  it('sorts the loaded trail rows client-side without re-querying', async () => {
    hoisted.search = { actor: 'alice' }
    renderScreen()
    const table = await screen.findByRole('table', { name: 'Audit trail query' })
    const firstActor = (): string | undefined => within(table).getAllByRole('row')[1]?.textContent
    expect(firstActor()).toContain('alice')

    const queriesBeforeSort = hoisted.queryAudit.mock.calls.length
    fireEvent.click(within(table).getByRole('button', { name: 'Sort by Actor (ascending)' }))
    expect(firstActor()).toContain('alice')
    expect(within(table).getAllByRole('columnheader')[1]?.getAttribute('aria-sort')).toBe('ascending')

    fireEvent.click(within(table).getByRole('button', { name: 'Sort by Actor (descending)' }))
    expect(firstActor()).toContain('bob')
    expect(hoisted.queryAudit).toHaveBeenCalledTimes(queriesBeforeSort)
  })

  it('filters the loaded rows by keyword and names it', async () => {
    hoisted.search = { q: 'req_3' }
    renderScreen()
    expect(await screen.findByText(/1 entries loaded for this window/)).toBeDefined()
    expect(screen.getByText('budget_limit:1')).toBeDefined()
    expect(screen.queryByText('req_1')).toBeNull()
  })

  it('names the active filters when the trail is empty', async () => {
    hoisted.search = { actor: 'nobody', target: 'nowhere' }
    hoisted.queryAudit.mockImplementation((options: Record<string, unknown>) =>
      Promise.resolve(options['action'] === 'audit:verify:audit'
        ? { count: 0, entries: [], chainId: 'inference' }
        : { count: 0, entries: [], chainId: 'inference' }))
    renderScreen()

    expect(await screen.findByText('No audit entries match')).toBeDefined()
    expect(screen.getByText(/actor nobody, target nowhere/)).toBeDefined()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('clears the URL and the staged form', () => {
    hoisted.search = { actor: 'alice' }
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: Record<string, string> }
    expect(call.search).toEqual({})
  })
})
