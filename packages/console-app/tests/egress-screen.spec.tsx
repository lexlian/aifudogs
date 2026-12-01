// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { Egress } from '../src/screens/Egress.tsx'
import type { CatalogSnapshot, EgressEntry, EgressPage, EgressRecordDetail, KeyRecord, Session } from '../src/lib/api.ts'

/**
 * The Guardrail decisions screen.
 *
 * What matters: the screen fetches nothing until a search is submitted, the
 * submitted filters become the URL, a row opens the record it names, and the
 * detail renders the retained text or says the deployment kept only the hash.
 */

const hoisted = vi.hoisted(() => ({
  search: {} as Record<string, string>,
  navigate: vi.fn(),
  searchEgress: vi.fn(),
  readEgressRecord: vi.fn(),
  listKeys: vi.fn(),
  getCatalog: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    searchEgress: hoisted.searchEgress,
    readEgressRecord: hoisted.readEgressRecord,
    listKeys: hoisted.listKeys,
    getCatalog: hoisted.getCatalog,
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

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  hoisted.search = {}
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['auditor'] },
  scope: { orgId: 'acme' },
  roles: ['auditor'],
  capabilities: ['audit:read'],
}

const entry: EgressEntry = {
  seq: 1,
  at: '2026-11-17T09:00:00.000Z',
  requestId: 'req_1',
  actor: 'alice',
  keyId: 'key-a',
  operation: 'chat:complete',
  outcome: 'deny',
  model: 'gpt-4o',
  servedModel: 'gpt-4o',
  provider: 'openai',
  region: 'eu-west-1',
  status: 'blocked',
  guardrail: {
    mode: 'block',
    action: 'block',
    surface: 'egressGuard',
    layer: 1,
    ruleIds: ['pii.email'],
    hits: [{ ruleId: 'pii.email', category: 'pii', surface: 'egressGuard', layer: 1, matches: 2 }],
    redactions: 0,
    policyVersion: 'rules-v1:test',
    terminated: true,
  },
  policy: { dataClass: 'restricted', rule: 'abac-1' },
  hasInput: true,
  inputHash: 'a'.repeat(64),
}

const page: EgressPage = {
  chainId: 'inference',
  entries: [entry],
  matched: 1,
  scanned: 42,
  limit: 50,
  offset: 0,
  more: false,
}

const detail: EgressRecordDetail = {
  chainId: 'inference',
  entry,
  record: {
    seq: 1,
    at: entry.at,
    mode: 'full_payload',
    event: {
      type: 'inference.request',
      actor: 'alice',
      action: 'chat:complete',
      target: 'gpt-4o',
      requestId: 'req_1',
      orgId: 'acme',
      outcome: 'deny',
      input: 'email me at alice@example.com',
    },
    prevHash: '0'.repeat(64),
    hash: 'b'.repeat(64),
  },
}

const at = '2026-11-01T00:00:00.000Z'

const keys: readonly KeyRecord[] = [
  { id: 'key-a', name: 'Alice key', environment: 'prod', principalId: 'svc:alice', principalType: 'service_account', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
  { id: 'key-b', name: 'Bob key', environment: 'prod', principalId: 'svc:bob', principalType: 'service_account', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
  { id: 'key-old', name: 'Retired key', environment: 'prod', principalId: 'svc:old', principalType: 'service_account', orgId: 'acme', disabled: true, createdAt: at, updatedAt: at },
]

const catalog: CatalogSnapshot = {
  generatedAt: at,
  models: [{ id: 'gpt-4o' }, { id: 'claude-sonnet-4' }],
  rateCard: null,
  guardrailRules: [
    { id: 'rules.email', category: 'pii', description: 'Email addresses', source: 'builtin' },
    { id: 'rules.phone', category: 'pii', description: 'Phone numbers', source: 'builtin' },
  ],
}

beforeEach(() => {
  hoisted.searchEgress.mockReset()
  hoisted.readEgressRecord.mockReset()
  hoisted.searchEgress.mockResolvedValue(page)
  hoisted.readEgressRecord.mockResolvedValue(detail)
  hoisted.listKeys.mockReset().mockResolvedValue(keys)
  hoisted.getCatalog.mockReset().mockResolvedValue(catalog)
})

/** Render the screen inside the providers the shell supplies. */
function renderScreen(viewer: Session = session): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={viewer}>
        <Egress />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

const keyReader: Session = { ...session, capabilities: ['audit:read', 'key:read'] }

describe('the Guardrail decisions screen', () => {
  it('fetches nothing until a search is submitted', () => {
    renderScreen()
    expect(hoisted.searchEgress).not.toHaveBeenCalled()
    expect(screen.getByText('No search has run')).toBeDefined()
  })

  it('turns the staged form into the searched URL', () => {
    renderScreen()
    fireEvent.change(screen.getByLabelText('Full-text search'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Blocked' }))
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))

    expect(hoisted.navigate).toHaveBeenCalledTimes(1)
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: Record<string, string> }
    expect(call.search).toEqual({ q: 'alice', status: 'blocked' })
  })

  it('renders the newest page the searched URL names', async () => {
    hoisted.search = { q: 'alice', status: 'blocked' }
    hoisted.searchEgress.mockResolvedValue(page)
    renderScreen()

    await waitFor(() => expect(hoisted.searchEgress).toHaveBeenCalledTimes(1))
    expect(hoisted.searchEgress).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'alice', status: ['blocked'], limit: 10, offset: 0 }),
      expect.anything(),
    )
    expect(await screen.findByText('pii.email')).toBeDefined()
    expect(screen.getByText(/42 records scanned/)).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'req_1' }))
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: (previous: Record<string, string>) => Record<string, string> }
    expect(call.search({ q: 'alice', status: 'blocked' })).toEqual({ q: 'alice', status: 'blocked', seq: '1' })
  })

  it('keeps the Search button stable while a search is in flight', async () => {
    hoisted.search = { status: 'blocked' }
    let settle: (value: EgressPage) => void = () => undefined
    hoisted.searchEgress.mockImplementation(() => new Promise<EgressPage>((resolve) => { settle = resolve }))
    renderScreen()

    const button = screen.getByRole('button', { name: 'Search' })
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'))
    // The shared BusyButton names the state twice: aria-busy for assistive
    // technology and a visible spinner beside the same label for everyone else.
    // It is disabled while the chain is walked, not a bare `…`.
    expect(button.textContent?.trim()).toBe('Search')
    expect(button.querySelector('.spin')).not.toBeNull()
    expect((button as HTMLButtonElement).disabled).toBe(true)

    settle(page)
    await waitFor(() => expect(screen.getByText('pii.email')).toBeDefined())
    expect(screen.getByRole('button', { name: 'Search' })).toBe(button)
    expect((button as HTMLButtonElement).disabled).toBe(false)
    expect(button.getAttribute('aria-busy')).toBe('false')
  })

  it('shows the shared pager whenever a table renders', async () => {
    hoisted.search = { q: 'alice' }
    renderScreen()

    expect(await screen.findByText('pii.email')).toBeDefined()
    expect(screen.getByText('1 - 1 of 1')).toBeDefined()
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('enables only the pager arrows a multi-page result can act on', async () => {
    hoisted.search = { q: 'alice' }
    hoisted.searchEgress.mockResolvedValue({ ...page, matched: 120, more: true })
    renderScreen()

    expect(await screen.findByText('pii.email')).toBeDefined()
    // First page: Next acts, Previous is present but disabled by the pager.
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables the pager arrow that cannot act instead of hiding it', async () => {
    hoisted.search = { q: 'alice', offset: '110' }
    hoisted.searchEgress.mockResolvedValue({ ...page, matched: 120, limit: 10, offset: 110, more: false })
    renderScreen()

    expect(await screen.findByText('pii.email')).toBeDefined()
    // Last page: Previous acts, Next is present but disabled — one control
    // vocabulary everywhere, with no layout jump between pages.
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('opens the record a deep link names and shows the retained text', async () => {
    hoisted.search = { q: 'alice', status: 'blocked', seq: '1' }
    hoisted.searchEgress.mockResolvedValue(page)
    hoisted.readEgressRecord.mockResolvedValue(detail)
    renderScreen()

    expect(await screen.findByText('email me at alice@example.com')).toBeDefined()
    expect(screen.getByText('rules-v1:test')).toBeDefined()
    expect(screen.getByText('restricted')).toBeDefined()
    expect(hoisted.readEgressRecord).toHaveBeenCalledWith(1, expect.anything())
  })




  it('picks an active API key by name and submits its id', async () => {
    renderScreen(keyReader)
    await waitFor(() => expect(screen.getByRole('option', { name: 'Alice key' })).toBeDefined())
    expect(screen.queryByRole('option', { name: 'Retired key' })).toBeNull()
    const searchBox = screen.getByPlaceholderText('Search API key name or id') as HTMLInputElement
    expect(searchBox.id).toBe('egress-key-search')
    fireEvent.change(screen.getByLabelText('API key target'), { target: { value: 'key-a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: Record<string, string> }
    expect(call.search).toEqual({ key: 'key-a' })
  })

  it('offers Any key so the operator can clear the key filter', async () => {
    renderScreen(keyReader)
    expect(await screen.findByRole('option', { name: 'Any key' })).toBeDefined()
    fireEvent.change(screen.getByLabelText('API key target'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: Record<string, string> }
    expect(call.search).toEqual({})
  })

  it('clears the URL offset when Previous returns to the first page', async () => {
    hoisted.search = { q: 'alice', offset: '10' }
    hoisted.searchEgress.mockResolvedValue({ ...page, matched: 30, offset: 10 })
    renderScreen()
    expect(await screen.findByText('pii.email')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /Previous/ }))
    const call = hoisted.navigate.mock.calls[0]?.[0] as {
      search: (previous: Record<string, string>) => Record<string, string>
    }
    expect(call.search({ q: 'alice', offset: '10' })).toEqual({ q: 'alice', offset: undefined })
  })

  it('names the disabled API key picker when key:read is refused', () => {
    renderScreen()
    expect(screen.getByText(/API key picker unavailable/)).toBeDefined()
    expect((screen.getByLabelText('API key filter') as HTMLInputElement).disabled).toBe(true)
    expect(hoisted.listKeys).not.toHaveBeenCalled()
  })

  it('offers catalog models and rules as dropdowns and submits their ids', async () => {
    renderScreen()
    const model = screen.getByLabelText('Model') as HTMLSelectElement
    const rule = screen.getByLabelText('Rule') as HTMLSelectElement
    expect(model.tagName).toBe('SELECT')
    expect(rule.tagName).toBe('SELECT')
    expect(screen.getByRole('option', { name: 'Any model' })).toBeDefined()
    expect(screen.getByRole('option', { name: 'Any rule' })).toBeDefined()
    await waitFor(() => expect(screen.getByRole('option', { name: 'gpt-4o' })).toBeDefined())
    expect(screen.getByRole('option', { name: 'rules.email' })).toBeDefined()
    fireEvent.change(model, { target: { value: 'gpt-4o' } })
    fireEvent.change(rule, { target: { value: 'rules.email' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const call = hoisted.navigate.mock.calls[0]?.[0] as { search: Record<string, string> }
    expect(call.search).toEqual({ model: 'gpt-4o', rule: 'rules.email' })
  })

  it('keeps URL-seeded model and rule values selected', () => {
    hoisted.search = { q: 'alice', model: 'gpt-4o', rule: 'rules.email' }
    renderScreen()
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('gpt-4o')
    expect((screen.getByLabelText('Rule') as HTMLSelectElement).value).toBe('rules.email')
  })

  it('defaults to ten rows and reports the page position', async () => {
    hoisted.search = { q: 'alice' }
    hoisted.searchEgress.mockResolvedValue({ ...page, matched: 42 })
    renderScreen()
    await waitFor(() => expect(hoisted.searchEgress).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 10, offset: 0 }), expect.anything()))
    expect(await screen.findByText('1 - 10 of 42')).toBeDefined()
    expect(screen.getByRole('option', { name: '10 rows' })).toBeDefined()
  })

  it('puts Request first and makes every decisions header sortable', async () => {
    hoisted.search = { q: 'alice' }
    renderScreen()
    const table = await screen.findByRole('table')
    const headers = within(table).getAllByRole('columnheader')
    expect(headers).toHaveLength(8)
    expect(headers[0]?.textContent).toContain('Request')
    for (const header of headers) {
      expect(within(header).getByRole('button')).toBeDefined()
      expect(header.getAttribute('aria-sort')).toBe('none')
    }
  })

  it('toggles a header between ascending and descending without re-querying', async () => {
    const first: EgressEntry = { ...entry, seq: 1, requestId: 'req_z' }
    const second: EgressEntry = { ...entry, seq: 2, requestId: 'req_a' }
    hoisted.search = { q: 'alice' }
    hoisted.searchEgress.mockResolvedValue({ ...page, entries: [first, second], matched: 2 })
    renderScreen()
    const table = await screen.findByRole('table')
    const header = within(table).getAllByRole('columnheader')[0]!
    const order = (): string[] => within(table).getAllByRole('row').slice(1)
      .map(row => within(row).getAllByRole('cell')[0]?.textContent?.trim() ?? '')
    expect(order()).toEqual(['req_z', 'req_a'])
    fireEvent.click(within(header).getByRole('button'))
    expect(header.getAttribute('aria-sort')).toBe('ascending')
    expect(order()).toEqual(['req_a', 'req_z'])
    fireEvent.click(within(header).getByRole('button'))
    expect(header.getAttribute('aria-sort')).toBe('descending')
    expect(order()).toEqual(['req_z', 'req_a'])
    expect(hoisted.searchEgress).toHaveBeenCalledTimes(1)
  })

  it('shows the API key name, never its raw id, in the Key / actor cell', async () => {
    hoisted.search = { q: 'alice' }
    renderScreen(keyReader)
    const table = await screen.findByRole('table')
    await waitFor(() => expect(within(table).getByText('Alice key')).toBeDefined())
    expect(within(table).queryByText('key-a')).toBeNull()
  })

  it('falls back to the key whose principal matches the actor', async () => {
    hoisted.search = { q: 'alice' }
    hoisted.searchEgress.mockResolvedValue({ ...page, entries: [{ ...entry, keyId: undefined, actor: 'svc:bob' }] })
    renderScreen(keyReader)
    const table = await screen.findByRole('table')
    await waitFor(() => expect(within(table).getByText('Bob key')).toBeDefined())
  })

  it('uses an em dash when no key name can be resolved', async () => {
    hoisted.search = { q: 'alice' }
    hoisted.searchEgress.mockResolvedValue({ ...page, entries: [{ ...entry, keyId: 'unknown', actor: 'unknown' }] })
    renderScreen()
    const table = await screen.findByRole('table')
    expect(within(table).getAllByRole('cell')[5]?.textContent?.trim()).toBe('—')
  })



  it('names the no-match state for a matched=0 page instead of rendering a table', async () => {
    hoisted.search = { degraded: 'true', limit: '10' }
    hoisted.searchEgress.mockResolvedValue({ ...page, entries: [], matched: 0, scanned: 42 })
    renderScreen()

    expect(await screen.findByText('No decision matches')).toBeDefined()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText(/The walk read 42 records and none matched/)).toBeDefined()
  })

  it('names the no-match state after stale rows from a previous search', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => (
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={session}>
          <Egress />
        </SessionContext.Provider>
      </QueryClientProvider>
    )
    hoisted.search = { q: 'alice', limit: '10' }
    const view = render(tree())
    expect(await screen.findByText('pii.email')).toBeDefined()

    // A full URL navigation makes the next search a new query with no match.
    // `keepPreviousData` holds the old rows during the walk: they must not be
    // mistaken for this search's result, and the named state appears when the
    // matched=0 page arrives.
    hoisted.searchEgress.mockResolvedValue({ ...page, entries: [], matched: 0, scanned: 42 })
    hoisted.search = { degraded: 'true', limit: '10' }
    view.rerender(tree())

    expect(await screen.findByText('No decision matches')).toBeDefined()
    expect(screen.queryByText('pii.email')).toBeNull()
  })
})
