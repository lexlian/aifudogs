// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Budgets } from '../src/screens/Budgets.tsx'
import type { Session } from '../src/lib/api.ts'
import { configureLocale, money, resetLocale } from '../src/lib/format.ts'

/**
 * Budgets' tab widget and row activation (I4, I6).
 * The tab is the URL's `tab` search param; the panels are real, labelled
 * tabpanels; and every table row opens a read-only detail drawer.
 */

const hoisted = vi.hoisted(() => ({
  search: {} as Record<string, string>,
  navigate: vi.fn(),
  listOrgUnits: vi.fn(),
  searchOrgUnits: vi.fn(),
  getBudgets: vi.fn(),
  getBudgetConsumption: vi.fn(),
  getBudgetSnapshot: vi.fn(),
  getGatewayBundle: vi.fn(),
  listKeys: vi.fn(),
  updateBudgetLimit: vi.fn(),
  updateKey: vi.fn(),
  createBudgetTag: vi.fn(),
  createBudgetLimit: vi.fn(),
  deleteBudgetTag: vi.fn(),
  deleteBudgetLimit: vi.fn(),
  createRateLimit: vi.fn(),
}))

hoisted.listOrgUnits.mockImplementation(async () => [
  { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
])
hoisted.searchOrgUnits.mockImplementation(async () => ({
  units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
  total: 1,
}))
hoisted.getBudgets.mockImplementation(async () => ({
  version: 1,
  units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
  tags: [{ orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: '2026-11-01T00:00:00.000Z' }],
  limits: [{
    id: 'lim_1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily',
    state: 'drafted',
    warnMicros: 8_000_000, hardMicros: 15_000_000,
    anchorAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z',
  }],
  rateLimits: [],
  exceptions: [],
}))
hoisted.getBudgetConsumption.mockImplementation(async () => ({
  computedAt: '2026-11-18T10:00:00.000Z', timezone: 'UTC', entries: [],
}))
hoisted.getBudgetSnapshot.mockImplementation(async () => ({
  snapshot: {
    generation: 1, compiledAt: '2026-11-18T10:00:00.000Z', timezones: {}, limits: [], exceptions: [],
  },
}))
hoisted.listKeys.mockImplementation(async () => [])

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    listOrgUnits: hoisted.listOrgUnits,
    searchOrgUnits: hoisted.searchOrgUnits,
    getBudgets: hoisted.getBudgets,
    getBudgetConsumption: hoisted.getBudgetConsumption,
    getBudgetSnapshot: hoisted.getBudgetSnapshot,
    getGatewayBundle: hoisted.getGatewayBundle,
    listKeys: hoisted.listKeys,
    updateBudgetLimit: hoisted.updateBudgetLimit,
    updateKey: hoisted.updateKey,
    createBudgetTag: hoisted.createBudgetTag,
    createBudgetLimit: hoisted.createBudgetLimit,
    deleteBudgetTag: hoisted.deleteBudgetTag,
    deleteBudgetLimit: hoisted.deleteBudgetLimit,
    createRateLimit: hoisted.createRateLimit,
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
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    if (!this.hasAttribute('open')) return
    this.removeAttribute('open')
    // A real browser fires `close`; React walks the fiber tree with it, so the
    // polyfill must too or nested-dialog regressions stay invisible here.
    this.dispatchEvent(new Event('close'))
  }
})

beforeEach(() => {
  hoisted.search = {}
  // No bundle channel by default: a 501 is the legacy mode, not a visible error.
  hoisted.getGatewayBundle.mockRejectedValue(new Error('not configured'))
  hoisted.getBudgetConsumption.mockImplementation(async () => ({
    computedAt: '2026-11-18T10:00:00.000Z', timezone: 'UTC', source: 'shipped', entries: [],
  }))
  hoisted.createBudgetTag.mockImplementation(async (name: string) => ({
    orgId: 'acme', id: 'bt_new', name, createdAt: '2026-11-22T00:00:00.000Z',
  }))
  hoisted.createBudgetLimit.mockImplementation(async (input: object) => ({ id: 'lim_new', ...input }))
  hoisted.deleteBudgetTag.mockImplementation(async () => ({}))
  hoisted.updateKey.mockImplementation(async (id: string) => ({ id }))
  hoisted.createRateLimit.mockImplementation(async (input: object) => ({ id: 'rate_new', ...input }))
  hoisted.navigate.mockImplementation((args: { readonly search?: (previous: Record<string, string>) => Record<string, string> }) => {
    if (typeof args.search === 'function') hoisted.search = args.search(hoisted.search)
    return Promise.resolve()
  })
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

function screenTree(current: Session = session) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={current}>
        <ToastProvider>
          <Budgets />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>
  )
}

function renderScreen(current: Session = session) {
  return render(screenTree(current))
}

describe('the Budgets tabs', () => {
  it('wires tabs to labelled panels and keeps the selected tab in the URL', async () => {
    const view = renderScreen()
    const tabs = await screen.findAllByRole('tab')
    expect(tabs).toHaveLength(2)

    const panels = document.querySelectorAll('[role="tabpanel"]')
    expect(panels).toHaveLength(2)
    for (const tab of tabs) {
      const controls = tab.getAttribute('aria-controls') ?? ''
      const panel = document.getElementById(controls)
      expect(panel).not.toBeNull()
      expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id)
      expect(tab.getAttribute('tabindex')).toBe(tab.getAttribute('aria-selected') === 'true' ? '0' : '-1')
    }

    fireEvent.click(screen.getByRole('tab', { name: 'Allocation & Exception' }))
    expect(hoisted.search.tab).toBe('tags')
    view.rerender(screenTree())

    expect(screen.getByRole('tab', { name: 'Allocation & Exception' }).getAttribute('aria-selected')).toBe('true')
    const tagsPanel = document.getElementById(screen.getByRole('tab', { name: 'Allocation & Exception' }).getAttribute('aria-controls')!)
    expect(tagsPanel?.hasAttribute('hidden')).toBe(false)
    const treePanel = document.getElementById(screen.getByRole('tab', { name: 'Budget & rate limits' }).getAttribute('aria-controls')!)
    expect(treePanel?.hasAttribute('hidden')).toBe(true)
  })

  it('pages Allocation and Exceptions ten rows at a time with the shared pager', async () => {
    hoisted.getBudgets.mockResolvedValueOnce({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: [{ orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: '2026-11-01T00:00:00.000Z' }],
      limits: Array.from({ length: 12 }, (_, index) => ({
        id: `lim_${index}`, orgId: 'acme', targetKind: 'unit' as const, targetId: `u${index}`,
        window: 'monthly' as const, hardMicros: 1_000_000,
        anchorAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z',
      })),
      rateLimits: [],
      exceptions: Array.from({ length: 12 }, (_, index) => ({
        id: `ex_${index}`, orgId: 'acme', targetKind: 'budget_tag' as const, targetId: 'bt_prod',
        window: 'daily' as const, extraMicros: 1_000_000,
        expiresAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z',
      })),
    })
    const view = renderScreen()
    fireEvent.click(await screen.findByRole('tab', { name: 'Allocation & Exception' }))
    view.rerender(screenTree())
    await waitFor(() => expect(screen.getAllByText('1 - 10 of 12')).toHaveLength(2))
    expect(screen.getAllByRole('button', { name: 'Page 2' })).toHaveLength(2)
  })

  it('moves focus and selection with Home, End and both arrow keys', async () => {
    renderScreen()
    const [tree, tags] = await screen.findAllByRole('tab')
    tree!.focus()
    expect(document.activeElement).toBe(tree)

    fireEvent.keyDown(tree!, { key: 'ArrowRight' })
    expect(hoisted.search.tab).toBe('tags')
    expect(document.activeElement).toBe(tags)

    fireEvent.keyDown(tags!, { key: 'End' })
    expect(hoisted.search.tab).toBe('tags')
    fireEvent.keyDown(tags!, { key: 'Home' })
    expect(hoisted.search.tab).toBe('tree')
    fireEvent.keyDown(tree!, { key: 'ArrowLeft' })
    expect(hoisted.search.tab).toBe('tags')
  })
})

describe('the Budgets tables', () => {
  it('opens a named read-only detail from the row while keeping its action buttons', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    const row = await screen.findByRole('row', { name: /Open details for the daily limit on Production/ })
    expect(row.getAttribute('class')).toContain('rowlink')
    expect(within(row).getByRole('button', { name: 'Edit Production' })).toBeDefined()
    expect(within(row).getByRole('button', { name: 'Delete Production' })).toBeDefined()
    expect(row.querySelector('svg.rowlink__chevron')).not.toBeNull()
    // The operator scans for the tag's name; its opaque id is internal and
    // must not appear in the cell or the drawer.
    expect(within(row).getByText('Production')).toBeDefined()

    fireEvent.keyDown(row, { key: 'Enter' })
    const drawer = document.querySelector('dialog[open]') as HTMLElement
    expect(within(drawer).getByText('Production')).toBeDefined()
    expect(within(drawer).getByText('Window')).toBeDefined()
    expect(within(drawer).getByRole('heading', { name: 'Limit — daily' })).toBeDefined()
  })

  it('marks a saved budget row drafted until its bundle is active', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    const tagTable = await screen.findByRole('region', { name: 'Tag limits' })
    const row = within(tagTable).getByRole('row', { name: /on Production/ })
    expect(within(row).getByText('drafted')).toBeDefined()
    const stateHeader = within(tagTable).getByRole('columnheader', { name: 'Bundle state' })
    expect(within(stateHeader).getByRole('button', { name: /Sort by Bundle state/ })).toBeDefined()
    fireEvent.click(within(stateHeader).getByRole('button'))
    expect(stateHeader.getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(within(stateHeader).getByRole('button'))
    expect(stateHeader.getAttribute('aria-sort')).toBe('descending')
  })

  it('counts only active API keys bound to each target in the Active keys column of both tables and in the detail', async () => {
    const originalBudgets = hoisted.getBudgets.getMockImplementation()
    const originalKeys = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [
        { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
        { id: 'eng', parentId: 'org', kind: 'team', name: 'Engineering', path: 'acme/eng' },
        { id: 'platform', parentId: 'eng', kind: 'team', name: 'Platform', path: 'acme/eng/platform' },
      ],
      tags: [
        { orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: at },
        { orgId: 'acme', id: 'bt_other', name: 'Other', createdAt: at },
        { orgId: 'acme', id: 'bt_unused', name: 'Unused', createdAt: at },
      ],
      limits: [
        { id: 'l_tag_prod', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_tag_other', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_other', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_tag_unused', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_unused', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_unit_org', orgId: 'acme', targetKind: 'unit', targetId: 'org', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_unit_eng', orgId: 'acme', targetKind: 'unit', targetId: 'eng', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_unit_platform', orgId: 'acme', targetKind: 'unit', targetId: 'platform', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_key', orgId: 'acme', targetKind: 'key', targetId: 'key_tagged', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
        { id: 'l_principal', orgId: 'acme', targetKind: 'principal', targetId: 'user:alice', window: 'daily', warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at },
      ],
      rateLimits: [], exceptions: [],
    }))
    // Four active keys: a plural-tagged platform key, a legacy-singular-tagged
    // eng key, a root-bound (no orgUnitId) untagged key and a second platform
    // key. The disabled key has the same bindings as the tagged one, so every
    // expected count below proves disabled keys are excluded.
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_tagged', name: 'Tagged', environment: 'prod', principalId: 'user:alice', principalType: 'user', orgId: 'acme', orgUnitId: 'platform', budgetTags: ['bt_prod', 'bt_other'], disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_legacy', name: 'Legacy', environment: 'prod', principalId: 'svc:bob', principalType: 'service_account', orgId: 'acme', orgUnitId: 'eng', budgetTagId: 'bt_prod', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_root', name: 'Root', environment: 'prod', principalId: 'user:alice', principalType: 'user', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_platform', name: 'Platform', environment: 'prod', principalId: 'svc:bob', principalType: 'service_account', orgId: 'acme', orgUnitId: 'platform', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_off', name: 'Retired', environment: 'prod', principalId: 'user:alice', principalType: 'user', orgId: 'acme', orgUnitId: 'platform', budgetTags: ['bt_prod', 'bt_other'], disabled: true, createdAt: at, updatedAt: at },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      await screen.findByRole('row', { name: /on Production/ })

      const orgTable = screen.getByRole('region', { name: 'Org unit limits' })
      const tagTable = screen.getByRole('region', { name: 'Tag limits' })
      for (const table of [orgTable, tagTable]) {
        const headers = within(table).getAllByRole('columnheader').map(header => header.textContent)
        expect(headers[1]).toBe('Active keys') // the 2nd column, right after Target
      }

      const expectKeys = (table: HTMLElement, name: RegExp, expected: string): void => {
        const row = within(table).getByRole('row', { name })
        expect(within(row).getAllByRole('cell')[1]?.textContent).toBe(expected)
      }
      // Tag limits: plural tag + the legacy singular alias; zero is "0".
      expectKeys(tagTable, /on Production/, '2')
      expectKeys(tagTable, /on Other/, '1')
      expectKeys(tagTable, /on Unused/, '0')
      // Unit limits are ancestor-cumulative; a root-bound key counts under no unit.
      expectKeys(orgTable, /on acme$/, '3')
      expectKeys(orgTable, /on Engineering$/, '3')
      expectKeys(orgTable, /on Platform$/, '2')
      expectKeys(orgTable, /on Tagged$/, '1')
      expectKeys(orgTable, /on user:alice$/, '2')

      const prodRow = within(tagTable).getByRole('row', { name: /on Production/ })
      fireEvent.keyDown(prodRow, { key: 'Enter' })
      const drawer = document.querySelector('dialog[open]') as HTMLElement
      const terms = [...drawer.querySelectorAll('dt')].map(term => term.textContent)
      expect(terms.slice(0, 2)).toEqual(['Target', 'Active keys bound'])
      expect(within(drawer).getByText('Active keys bound').nextElementSibling?.textContent).toBe('2')
    } finally {
      if (originalBudgets !== undefined) hoisted.getBudgets.mockImplementation(originalBudgets)
      if (originalKeys !== undefined) hoisted.listKeys.mockImplementation(originalKeys)
    }
  })

  it('labels live reservation counters without inventing a request count', async () => {
    hoisted.getBudgetConsumption.mockImplementation(async () => ({
      computedAt: '2026-11-18T13:00:00.000Z', timezone: 'UTC', source: 'live',
      entries: [{
        targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily',
        windowStart: '2026-11-18', spentMicros: 8_000_000, requests: 0,
      }],
    }))
    hoisted.search = { tab: 'tree' }
    renderScreen()
    expect(await screen.findByText(/live reservation counters · since 2026-11-18/)).toBeDefined()
    expect(screen.queryByText(/0 requests/)).toBeNull()
    const tagLimits = screen.getByRole('region', { name: 'Tag limits' })
    expect(within(tagLimits).getByText('A tag is flat: no parent, no roll-up; each tag on a key is an independent gate.').className).toContain('table-prompt')
    expect(tagLimits.querySelector('.region__foot')).toBeNull()
  })

  it('keeps the request count for the shipped ledger roll-up', async () => {
    hoisted.getBudgetConsumption.mockImplementation(async () => ({
      computedAt: '2026-11-18T13:00:00.000Z', timezone: 'UTC', source: 'shipped',
      entries: [{
        targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily',
        windowStart: '2026-11-18', spentMicros: 2_000_000, requests: 3,
      }],
    }))
    hoisted.search = { tab: 'tree' }
    renderScreen()
    expect(await screen.findByText(/3 requests · since 2026-11-18/)).toBeDefined()
    const tagLimits = screen.getByRole('region', { name: 'Tag limits' })
    expect(within(tagLimits).getByText('A tag is flat: no parent, no roll-up; each tag on a key is an independent gate.').className).toContain('table-prompt')
    expect(tagLimits.querySelector('.region__foot')).toBeNull()
  })

  it('crossed warn meter shows the fill width, marker positions and caption on the tree tab', async () => {
    const spentMicros = 7_000_000 // $7.00 — above warn, below hard
    const warnMicros = 5_000_000  // $5.00
    const hardMicros = 10_000_000 // $10.00
    const originalGetBudgets = hoisted.getBudgets.getMockImplementation()
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: [{ orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: '2026-11-01T00:00:00.000Z' }],
      limits: [{
        id: 'lim_1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily',
        warnMicros, hardMicros,
        anchorAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z',
      }],
      rateLimits: [],
      exceptions: [],
    }))
    hoisted.getBudgetConsumption.mockImplementation(async () => ({
      computedAt: '2026-11-18T13:00:00.000Z', timezone: 'UTC', source: 'live',
      entries: [{
        targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily',
        windowStart: '2026-11-18', spentMicros, requests: 1,
      }],
    }))
    hoisted.search = { tab: 'tree' }

    try {
      renderScreen()

      const caption = await screen.findByText(`hard ${money(hardMicros)}`)
      const meter = caption.closest('.meter') as HTMLElement

      const fill = meter.querySelector('.meter__fill') as HTMLElement
      expect(fill.className).toContain('meter__fill--warn')
      expect(fill.style.width).toBe('70%') // (7 / 10) * 100 — past warn, under hard

      const marks = meter.querySelectorAll('.meter__mark')
      expect(marks).toHaveLength(2)
      const warnMark = marks[0] as HTMLElement
      const hardMark = marks[1] as HTMLElement
      expect(warnMark.title).toBe('warn threshold')
      expect(warnMark.style.left).toBe('50%') // (5 / 10) * 100
      expect(hardMark.title).toBe('hard threshold')
      expect(hardMark.style.left).toBe('100%')

      expect(meter.querySelector('.meter__legend')?.textContent).toBe(`${money(spentMicros)}hard ${money(hardMicros)}`)
    } finally {
      if (originalGetBudgets !== undefined) hoisted.getBudgets.mockImplementation(originalGetBudgets)
    }
  })

  it('pages both limits tables at 10 rows with independent Next/Previous controls', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    const tagLimits = Array.from({ length: 15 }, (_, index) => ({
      id: `l_tag_${index}`, orgId: 'acme', targetKind: 'budget_tag' as const, targetId: `bt_${index}`,
      window: 'daily' as const, warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at,
    }))
    const unitLimits = Array.from({ length: 12 }, (_, index) => ({
      id: `l_unit_${index}`, orgId: 'acme', targetKind: 'unit' as const, targetId: `unit_${index}`,
      window: 'daily' as const, warnMicros: 1, hardMicros: 2, anchorAt: at, createdAt: at,
    }))
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [
        { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
        ...unitLimits.map(limit => ({ id: limit.targetId, parentId: 'org', kind: 'team', name: `Unit ${limit.targetId}`, path: `acme/${limit.targetId}` })),
      ],
      tags: tagLimits.map(limit => ({ orgId: 'acme', id: limit.targetId, name: `Tag ${limit.targetId}`, createdAt: at })),
      limits: [...tagLimits, ...unitLimits], rateLimits: [], exceptions: [],
    }))
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      const tagTable = await screen.findByRole('region', { name: 'Tag limits' })
      const orgTable = screen.getByRole('region', { name: 'Org unit limits' })
      await waitFor(() => expect(tagTable.querySelectorAll('tbody tr')).toHaveLength(10))

      expect(within(tagTable).getByText('1 - 10 of 15')).toBeDefined()
      expect(within(orgTable).getByText('1 - 10 of 12')).toBeDefined()
      expect(within(tagTable).getByText('Tag bt_0')).toBeDefined()
      expect(within(tagTable).queryByText('Tag bt_14')).toBeNull()

      fireEvent.click(within(tagTable).getByRole('button', { name: 'Next' }))
      expect(tagTable.querySelectorAll('tbody tr')).toHaveLength(5)
      expect(within(tagTable).getByText('11 - 15 of 15')).toBeDefined()
      expect(within(tagTable).getByText('Tag bt_14')).toBeDefined()
      expect(within(tagTable).queryByText('bt_0')).toBeNull()
      // The other table keeps its own page.
      expect(orgTable.querySelectorAll('tbody tr')).toHaveLength(10)
      expect(within(orgTable).getByText('1 - 10 of 12')).toBeDefined()

      fireEvent.click(within(orgTable).getByRole('button', { name: 'Next' }))
      expect(orgTable.querySelectorAll('tbody tr')).toHaveLength(2)
      expect(within(orgTable).getByText('11 - 12 of 12')).toBeDefined()

      fireEvent.click(within(tagTable).getByRole('button', { name: 'Previous' }))
      expect(tagTable.querySelectorAll('tbody tr')).toHaveLength(10)
      expect(within(tagTable).getByText('1 - 10 of 15')).toBeDefined()
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('pages the rate limits table at 10 rows with a status and working Next/Previous', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    const rateLimits = Array.from({ length: 15 }, (_, index) => ({
      id: `rate_${index}`, orgId: 'acme', targetKind: 'budget_tag' as const, targetId: `bt_${index}`,
      rpm: index + 1, createdAt: at,
    }))
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: rateLimits.map(limit => ({ orgId: 'acme', id: limit.targetId, name: `Tag ${limit.targetId}`, createdAt: at })),
      limits: [], rateLimits, exceptions: [],
    }))
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      const region = await screen.findByRole('region', { name: 'Rate limits' })
      await waitFor(() => expect(region.querySelectorAll('tbody tr')).toHaveLength(10))
      expect(within(region).getByText('1 - 10 of 15')).toBeDefined()
      expect(within(within(region).getByRole('columnheader', { name: 'Bundle state' })).getByRole('button', { name: /Sort by Bundle state/ })).toBeDefined()
      expect(within(region).getByText('Tag bt_0')).toBeDefined()
      expect(within(region).queryByText('Tag bt_14')).toBeNull()

      fireEvent.click(within(region).getByRole('button', { name: 'Next' }))
      expect(region.querySelectorAll('tbody tr')).toHaveLength(5)
      expect(within(region).getByText('11 - 15 of 15')).toBeDefined()
      expect(within(region).getByText('Tag bt_14')).toBeDefined()

      fireEvent.click(within(region).getByRole('button', { name: 'Previous' }))
      expect(within(region).getByText('1 - 10 of 15')).toBeDefined()
      expect(region.querySelectorAll('tbody tr')).toHaveLength(10)
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('shows API key names and consistent target chips in the rate limits table', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    const originalKeys = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_report', name: 'Reporting worker', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
    ])
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: [{ orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: at }],
      limits: [], exceptions: [],
      rateLimits: [
        { id: 'rl_key', orgId: 'acme', targetKind: 'key', targetId: 'key_report', rpm: 10, createdAt: at },
        { id: 'rl_tag', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_prod', rpm: 20, createdAt: at },
        { id: 'rl_unit', orgId: 'acme', targetKind: 'unit', targetId: 'org', rpm: 30, createdAt: at },
      ],
    }))
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      const region = await screen.findByRole('region', { name: 'Rate limits' })
      expect(within(region).getByText('Reporting worker')).toBeDefined()
      expect(within(region).queryByText('key_report')).toBeNull()
      expect(within(region).queryByText('virtual key')).toBeNull()
      for (const label of ['API key', 'budget tag', 'tree node']) {
        expect(within(region).getByText(label).closest('.chip')?.classList.contains('chip--mute')).toBe(true)
      }
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
      if (originalKeys !== undefined) hoisted.listKeys.mockImplementation(originalKeys)
    }
  })
})

describe('the budget tag delete control', () => {
  it('offers a Delete tag action distinct from the Delete limit action', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    const row = await screen.findByRole('row', { name: /Open details for the daily limit on Production/ })
    const limitDelete = within(row).getByRole('button', { name: 'Delete Production' })
    const tagDelete = within(row).getByRole('button', { name: 'Delete tag Production' })
    expect(limitDelete.title).toBe('Delete limit')
    expect(tagDelete.title).toBe('Delete tag - limits bound to it are not deleted')
    expect(tagDelete).not.toBe(limitDelete)

    fireEvent.click(tagDelete)
    const dialog = await screen.findByRole('dialog', { name: 'Delete budget tag' })
    expect(within(dialog).getByText(/Limits bound to it are not deleted/)).toBeDefined()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete tag' }))

    await waitFor(() => expect(hoisted.deleteBudgetTag).toHaveBeenCalled())
    expect(hoisted.deleteBudgetTag.mock.calls[0]?.[0]).toBe('bt_prod')
    expect(await screen.findByText('Budget tag deleted')).toBeDefined()
  })

  it('names the blocker when a live key or limit still references the tag', async () => {
    hoisted.deleteBudgetTag.mockRejectedValueOnce(new Error('the budget tag "bt_prod" is still carried by 1 key(s): key_tagged'))
    hoisted.search = { tab: 'tree' }
    renderScreen()
    const row = await screen.findByRole('row', { name: /Open details for the daily limit on Production/ })
    fireEvent.click(within(row).getByRole('button', { name: 'Delete tag Production' }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete budget tag' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete tag' }))

    await waitFor(() => expect(hoisted.deleteBudgetTag).toHaveBeenCalled())
    expect(hoisted.deleteBudgetTag.mock.calls[0]?.[0]).toBe('bt_prod')
    // The store's named refusal is rendered verbatim, not folded into a
    // generic "could not delete" line.
    expect(await screen.findByText(/still carried by 1 key\(s\): key_tagged/)).toBeDefined()
    expect(screen.queryByText('Budget tag deleted')).toBeNull()
  })

  it('names budget:write on a disabled Delete tag control for a viewer', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen({ ...session, capabilities: ['budget:read'] })
    const row = await screen.findByRole('row', { name: /Open details for the daily limit on Production/ })
    const tagDelete = within(row).getByRole('button', { name: 'Delete tag Production' }) as HTMLButtonElement
    expect(tagDelete.disabled).toBe(true)
    expect(tagDelete.title).toBe('needs budget:write')
    fireEvent.click(tagDelete)
    expect(hoisted.deleteBudgetTag).not.toHaveBeenCalled()
  })
})

describe('the budget tag rows', () => {
  const at = '2026-11-01T00:00:00.000Z'
  const tags = [
    { orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: at },
    { orgId: 'acme', id: 'bt_ops', name: 'Operations', createdAt: at },
  ]
  const limit = {
    id: 'lim_prod', orgId: 'acme', targetKind: 'budget_tag' as const, targetId: 'bt_prod', window: 'daily' as const,
    warnMicros: 8_000_000, hardMicros: 15_000_000, anchorAt: at, createdAt: at,
  }

  function withLimits(limits: readonly typeof limit[]): void {
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags,
      limits,
      rateLimits: [],
      exceptions: [],
    }))
  }

  it('lists a tag with no limit and offers to set one', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    withLimits([limit])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      // The tag is a row even though no limit targets it: removing the last
      // cap must not remove the tag from its own list.
      const setLimit = await screen.findByRole('button', { name: 'Set limit on Operations' })
      const row = setLimit.closest('tr') as HTMLElement
      expect(within(row).getByText('Operations')).toBeDefined()
      expect(within(row).getByText('No limit')).toBeDefined()
      expect(within(row).getByRole('button', { name: 'Delete tag Operations' })).toBeDefined()
      expect(within(row).queryByRole('button', { name: 'Delete Operations' })).toBeNull()

      fireEvent.click(setLimit)
      const dialog = await screen.findByRole('dialog', { name: 'New budget tag limit' })
      expect(within(dialog).getByText('Operations')).toBeDefined()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))

      await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalled())
      expect(hoisted.createBudgetLimit.mock.calls[0]?.[0]).toMatchObject({
        targetKind: 'budget_tag',
        targetId: 'bt_ops',
        window: 'daily',
        warnMicros: 80_000_000,
        hardMicros: 150_000_000,
      })
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('draws the limit and tag actions with different icons', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    withLimits([limit])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      const row = await screen.findByRole('row', { name: /Open details for the daily limit on Production/ })
      // Two red buttons with the same trash glyph were the original defect:
      // removing a cap and deleting a tag must not look alike.
      const removeLimit = within(row).getByRole('button', { name: 'Delete Production' })
      const deleteTag = within(row).getByRole('button', { name: 'Delete tag Production' })
      expect(removeLimit.querySelector('svg')?.getAttribute('class')).toContain('lucide-circle-minus')
      expect(deleteTag.querySelector('svg')?.getAttribute('class')).toContain('lucide-tag-x')
      expect(deleteTag.querySelector('svg')?.getAttribute('class')).not.toContain('lucide-trash')
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('keeps the tag listed after its last limit is deleted', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    withLimits([limit])
    hoisted.deleteBudgetLimit.mockImplementation(async () => {
      // Removing a limit changes only the limit set; the tag stays.
      withLimits([])
      return {}
    })
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      const row = await screen.findByRole('row', { name: /Open details for the daily limit on Production/ })
      fireEvent.click(within(row).getByRole('button', { name: 'Delete Production' }))
      const dialog = await screen.findByRole('dialog', { name: 'Delete limit' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(hoisted.deleteBudgetLimit).toHaveBeenCalled())
      expect(hoisted.deleteBudgetLimit.mock.calls[0]?.[0]).toBe('lim_prod')
      const setLimit = await screen.findByRole('button', { name: 'Set limit on Production' })
      const remaining = setLimit.closest('tr') as HTMLElement
      expect(within(remaining).getByText('No limit')).toBeDefined()
      expect(within(remaining).getByText('Production')).toBeDefined()
      expect(within(remaining).getByRole('button', { name: 'Delete tag Production' })).toBeDefined()
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
      hoisted.deleteBudgetLimit.mockReset()
    }
  })
})

describe('the Budgets dialogs', () => {
  /** The native dialog already owns inertness; tests scope to the open one. */
  function openDialog(): HTMLElement {
    const dialog = document.querySelector('dialog[open]')
    if (dialog === null) throw new Error('no open dialog')
    return dialog as HTMLElement
  }

  it('gives every field a unique id and a label that resolves inside its own dialog', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    await screen.findByRole('button', { name: 'New limit' })

    const ids = [...document.querySelectorAll('[id]')].map(element => element.id)
    expect(new Set(ids).size).toBe(ids.length)

    fireEvent.click(screen.getByRole('button', { name: 'New limit' }))
    const create = openDialog()
    expect(within(create).getByLabelText('Warn (USD)')).toBeDefined()
    expect(within(create).getByLabelText('Hard (USD)')).toBeDefined()
    fireEvent.click(within(create).getByRole('button', { name: 'Cancel' }))

    // Tag limits moved to the tree tab, so the Edit button is still here.
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Production' }))
    const edit = openDialog()
    expect(within(edit).getByLabelText('Warn (USD)')).toBeDefined()
    expect(within(edit).getByLabelText('Hard (USD)')).toBeDefined()
  })

  it('keeps the New limit dialog open when the unit picker closes', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const outer = openDialog()
    fireEvent.click(within(outer).getByRole('button', { name: 'Choose a unit…' }))

    const open = [...document.querySelectorAll('dialog[open]')]
    expect(open).toHaveLength(2)
    const picker = open[open.length - 1] as HTMLElement
    fireEvent.click(within(picker).getByRole('button', { name: 'Cancel' }))

    const remaining = [...document.querySelectorAll('dialog[open]')]
    expect(remaining).toHaveLength(1)
    expect(within(remaining[0] as HTMLElement).getByRole('heading', { name: 'New org unit budget limit' })).toBeTruthy()
    expect(within(remaining[0] as HTMLElement).getByRole('button', { name: 'Create limit' })).toBeTruthy()
  })

  it('is an org-unit-only dialog with no Binds to selector', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const dialog = openDialog()
    expect(within(dialog).getByRole('heading', { name: 'New org unit budget limit' })).toBeDefined()
    expect(within(dialog).queryByLabelText('Binds to')).toBeNull()
    expect(within(dialog).queryByRole('combobox', { name: 'Binds to' })).toBeNull()
    // No tag/key branch survived the split, and the unit chooser is still here.
    expect(within(dialog).queryByPlaceholderText('Search budget tag name or id')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Choose a unit…' })).toBeDefined()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))
    await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalled())
    expect(hoisted.createBudgetLimit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      targetKind: 'unit', targetId: 'org',
    }))
  })


  it('keeps the New limit dialog open after picking a searched unit', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const outer = openDialog()
    fireEvent.click(within(outer).getByRole('button', { name: 'Choose a unit…' }))

    const picker = [...document.querySelectorAll('dialog[open]')].at(-1) as HTMLElement
    fireEvent.change(within(picker).getByRole('combobox', { name: 'Search units' }), { target: { value: 'acm' } })
    const option = await within(picker).findByRole('option', { name: /acme/ })
    fireEvent.click(option)

    const remaining = [...document.querySelectorAll('dialog[open]')]
    expect(remaining).toHaveLength(1)
    expect(within(remaining[0] as HTMLElement).getByRole('heading', { name: 'New org unit budget limit' })).toBeTruthy()
  })

  it('omits a cleared Warn threshold from a new limit instead of sending zero', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const dialog = openDialog()
    const warn = within(dialog).getByLabelText('Warn (USD)') as HTMLInputElement
    const hard = within(dialog).getByLabelText('Hard (USD)') as HTMLInputElement
    expect(warn.value).toBe('80.00')
    expect(hard.value).toBe('150.00')

    fireEvent.change(warn, { target: { value: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))

    await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalled())
    const payload = hoisted.createBudgetLimit.mock.calls[0]?.[0]
    expect(payload).toEqual({
      targetKind: 'unit', targetId: 'org', window: 'daily', hardMicros: 150_000_000,
    })
    expect('warnMicros' in payload).toBe(false) // a blank field sends no key at all
  })

  it('omits a cleared Hard threshold and leaves the filled threshold unchanged', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const dialog = openDialog()
    fireEvent.change(within(dialog).getByLabelText('Hard (USD)'), { target: { value: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))

    await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalled())
    const payload = hoisted.createBudgetLimit.mock.calls[0]?.[0]
    expect(payload).toEqual({
      targetKind: 'unit', targetId: 'org', window: 'daily', warnMicros: 80_000_000,
    })
    expect('hardMicros' in payload).toBe(false)
  })

  it('sends both thresholds from a new limit when neither field is cleared', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const dialog = openDialog()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))

    await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalled())
    expect(hoisted.createBudgetLimit.mock.calls[0]?.[0]).toEqual({
      targetKind: 'unit', targetId: 'org', window: 'daily',
      warnMicros: 80_000_000, hardMicros: 150_000_000,
    })
  })

  it('saves a hard-only limit with a null warn threshold, not a zero one', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: [{ orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: '2026-11-01T00:00:00.000Z' }],
      limits: [{
        id: 'lim_1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt_prod', window: 'daily',
        hardMicros: 15_000_000,
        anchorAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z',
      }],
      rateLimits: [], exceptions: [],
    }))
    hoisted.updateBudgetLimit.mockImplementation(async (id: string) => ({ id }))
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'Edit Production' }))
      const dialog = openDialog()
      const warn = within(dialog).getByLabelText('Warn (USD)') as HTMLInputElement
      const hard = within(dialog).getByLabelText('Hard (USD)') as HTMLInputElement
      expect(warn.value).toBe('')
      expect(hard.value).toBe('15.00')

      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(hoisted.updateBudgetLimit).toHaveBeenCalledWith('lim_1', {
        warnMicros: null, hardMicros: 15_000_000,
      }))
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('clears an existing warn threshold when the operator blanks the field', async () => {
    hoisted.updateBudgetLimit.mockImplementation(async (id: string) => ({ id }))
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Production' }))
    const dialog = openDialog()
    const warn = within(dialog).getByLabelText('Warn (USD)') as HTMLInputElement
    expect(warn.value).toBe('8.00')
    fireEvent.change(warn, { target: { value: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(hoisted.updateBudgetLimit).toHaveBeenCalledWith('lim_1', {
      warnMicros: null, hardMicros: 15_000_000,
    }))
  })

  it('renders money labels in the configured display unit', async () => {
    configureLocale({ currency: 'CNY', currencySymbol: '¥' })
    hoisted.search = { tab: 'tree' }
    const view = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const create = openDialog()
    expect(within(create).getByText('Warn (¥)')).toBeDefined()
    expect(within(create).getByText('Hard (¥)')).toBeDefined()
    fireEvent.click(within(create).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(screen.getByRole('tab', { name: 'Allocation & Exception' }))
    view.rerender(screenTree())
    fireEvent.click(await screen.findByRole('button', { name: 'New exception' }))
    expect(within(openDialog()).getByText('Extra (¥)')).toBeDefined()
  })

  it('creates a tag and its monthly limit with the soft and hard thresholds', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
    const dialog = openDialog()
    expect(within(dialog).getByRole('heading', { name: 'New budget tag' })).toBeDefined()
    const name = within(dialog).getByLabelText('Name') as HTMLInputElement
    const soft = within(dialog).getByLabelText('Soft limit') as HTMLInputElement
    const hard = within(dialog).getByLabelText('Hard limit') as HTMLInputElement
    const create = within(dialog).getByRole('button', { name: 'Create tag' }) as HTMLButtonElement
    expect(create.disabled).toBe(true) // no name yet
    fireEvent.change(name, { target: { value: 'Staging' } })
    expect(create.disabled).toBe(false)
    fireEvent.change(soft, { target: { value: '10.00' } })
    fireEvent.change(hard, { target: { value: '5.00' } })
    expect(create.disabled).toBe(true) // soft > hard
    fireEvent.change(soft, { target: { value: '5.00' } })
    expect(create.disabled).toBe(true) // soft === hard is not a valid range either
    fireEvent.change(soft, { target: { value: '4.00' } })
    expect(create.disabled).toBe(false)

    fireEvent.click(create)
    await waitFor(() => expect(hoisted.createBudgetTag).toHaveBeenCalledWith('Staging'))
    await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalledWith({
      targetKind: 'budget_tag', targetId: 'bt_new', window: 'monthly',
      warnMicros: 4_000_000, hardMicros: 5_000_000,
    }))
    expect(hoisted.deleteBudgetTag).not.toHaveBeenCalled()
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull())
  })

  it('keeps the legacy budget-write toast when no bundle channel is configured', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const dialog = openDialog()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))

    expect(await screen.findByText('Limit created — it binds from its anchor')).toBeDefined()
    expect(screen.queryByText(/staged as a bundle draft/)).toBeNull()
  })

  it('stages a budget write as a bundle draft when the channel is configured', async () => {
    hoisted.getGatewayBundle.mockResolvedValueOnce({ version: 1 })
    hoisted.search = { tab: 'tree' }
    renderScreen()
    // Let the one-time probe resolve before the mutation reads its answer.
    await waitFor(() => expect(hoisted.getGatewayBundle).toHaveBeenCalled())
    await act(async () => {})
    fireEvent.click(await screen.findByRole('button', { name: 'New limit' }))
    const dialog = openDialog()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create limit' }))

    expect(await screen.findByText('Budget limit staged as a bundle draft — activate it in Gateway bundle config.')).toBeDefined()
    expect(screen.queryByText('Limit created — it binds from its anchor')).toBeNull()
  })

  it('creates only the tag when both thresholds are blank', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
    const dialog = openDialog()
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'OnlyTag' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create tag' }))

    await waitFor(() => expect(hoisted.createBudgetTag).toHaveBeenCalledWith('OnlyTag'))
    expect(hoisted.createBudgetLimit).not.toHaveBeenCalled()
  })

  it('rolls the tag back and shows the real failure when the limit cannot be created', async () => {
    hoisted.createBudgetLimit.mockImplementation(async () => { throw new Error('limit rejected') })
    hoisted.deleteBudgetTag.mockImplementation(async () => { throw new Error('rollback failed') })
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
    const dialog = openDialog()
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Doomed' } })
    fireEvent.change(within(dialog).getByLabelText('Hard limit'), { target: { value: '20.00' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create tag' }))

    await waitFor(() => expect(hoisted.createBudgetTag).toHaveBeenCalledWith('Doomed'))
    await waitFor(() => expect(hoisted.createBudgetLimit).toHaveBeenCalledWith({
      targetKind: 'budget_tag', targetId: 'bt_new', window: 'monthly', hardMicros: 20_000_000,
    }))
    await waitFor(() => expect(hoisted.deleteBudgetTag).toHaveBeenCalledWith('bt_new'))
    // The rollback error is swallowed; the operator sees the limit failure.
    expect(await screen.findByText('limit rejected')).toBeDefined()
    expect(screen.queryByText('rollback failed')).toBeNull()
  })

  it('offers only untagged API keys in the New budget tag dialog', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_tagged', name: 'Tagged', orgId: 'acme', disabled: false, budgetTags: ['bt_prod'], createdAt: at, updatedAt: at },
      { id: 'key_legacy', name: 'Legacy', orgId: 'acme', disabled: false, budgetTagId: 'bt_prod', createdAt: at, updatedAt: at },
      { id: 'key_free', name: 'Free', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_free_ci', name: 'Free CI', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
      const dialog = openDialog()
      const select = (): HTMLSelectElement => within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      await waitFor(() => expect([...select().options].map(option => option.value)).toEqual(['key_free', 'key_free_ci']))

      // The first untagged key is selected; Add refuses a key already added.
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
      expect(within(dialog).getByLabelText('Remove filter Free')).toBeDefined()
      expect((within(dialog).getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.change(select(), { target: { value: 'key_free_ci' } })
      expect((within(dialog).getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(false)
      fireEvent.click(within(dialog).getByLabelText('Remove filter Free'))
      expect(within(dialog).queryByLabelText('Remove filter Free')).toBeNull()
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('binds several untagged keys to a new tag and updates each one', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_free_a', name: 'Free A', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_free_b', name: 'Free B', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_tagged', name: 'Tagged', orgId: 'acme', disabled: false, budgetTags: ['bt_prod'], createdAt: at, updatedAt: at },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
      const dialog = openDialog()
      const select = (): HTMLSelectElement => within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      await waitFor(() => expect([...select().options].map(option => option.value)).toEqual(['key_free_a', 'key_free_b']))

      fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Staging' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add' })) // key_free_a
      fireEvent.change(select(), { target: { value: 'key_free_b' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
      expect(within(dialog).getByLabelText('Remove filter Free A')).toBeDefined()
      expect(within(dialog).getByLabelText('Remove filter Free B')).toBeDefined()

      fireEvent.click(within(dialog).getByRole('button', { name: 'Create tag' }))
      await waitFor(() => expect(hoisted.updateKey).toHaveBeenCalledWith('key_free_a', { budgetTags: ['bt_new'] }))
      expect(hoisted.updateKey).toHaveBeenCalledWith('key_free_b', { budgetTags: ['bt_new'] })
      expect(hoisted.updateKey).toHaveBeenCalledTimes(2)
      expect(hoisted.createBudgetLimit).not.toHaveBeenCalled()
      expect(await screen.findByText(/2 API keys bound/)).toBeDefined()
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('restores bound keys and deletes the tag when a key binding fails', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_free_a', name: 'Free A', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_free_b', name: 'Free B', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
    ])
    hoisted.updateKey.mockImplementation(async (id: string) => {
      if (id === 'key_free_b') throw new Error('bind rejected')
      return { id }
    })
    hoisted.deleteBudgetTag.mockImplementation(async () => { throw new Error('rollback failed') })
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
      const dialog = openDialog()
      const select = (): HTMLSelectElement => within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      await waitFor(() => expect([...select().options].map(option => option.value)).toEqual(['key_free_a', 'key_free_b']))

      fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Doomed' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add' })) // key_free_a
      fireEvent.change(select(), { target: { value: 'key_free_b' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create tag' }))

      await waitFor(() => expect(hoisted.deleteBudgetTag).toHaveBeenCalledWith('bt_new'))
      expect(hoisted.updateKey).toHaveBeenCalledWith('key_free_a', { budgetTags: ['bt_new'] })
      expect(hoisted.updateKey).toHaveBeenCalledWith('key_free_b', { budgetTags: ['bt_new'] })
      expect(hoisted.updateKey).toHaveBeenCalledWith('key_free_a', { budgetTags: [] })
      // Both rollback errors are swallowed; the operator sees the real failure.
      expect(await screen.findByText('bind rejected')).toBeDefined()
      expect(screen.queryByText('rollback failed')).toBeNull()
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('refuses a duplicate budget tag name but accepts a fresh one', async () => {
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
    const dialog = openDialog()
    const name = within(dialog).getByLabelText('Name') as HTMLInputElement
    const create = within(dialog).getByRole('button', { name: 'Create tag' }) as HTMLButtonElement
    expect(create.disabled).toBe(true) // empty name

    fireEvent.change(name, { target: { value: '  production  ' } }) // default tag is "Production"
    expect(create.disabled).toBe(true)
    expect(within(dialog).getByText('A budget tag with this name already exists')).toBeDefined()

    fireEvent.change(name, { target: { value: 'Fresh' } })
    expect(create.disabled).toBe(false)
    expect(within(dialog).queryByText('A budget tag with this name already exists')).toBeNull()
    fireEvent.click(create)
    await waitFor(() => expect(hoisted.createBudgetTag).toHaveBeenCalledWith('Fresh'))
  })


  it('searches budget tags by name or id in the New rate limit dialog', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: [
        { orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: '2026-11-01T00:00:00.000Z' },
        { orgId: 'acme', id: 'bt_prod_eu', name: 'Production EU', createdAt: '2026-11-01T00:00:00.000Z' },
        { orgId: 'acme', id: 'bt_stage', name: 'Staging', createdAt: '2026-11-01T00:00:00.000Z' },
      ],
      limits: [], rateLimits: [], exceptions: [],
    }))
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findAllByRole('button', { name: 'New rate limit' }).then(buttons => buttons[0]!))
      const dialog = openDialog()
      fireEvent.change(within(dialog).getByLabelText('Binds to'), { target: { value: 'budget_tag' } })

      const search = within(dialog).getByPlaceholderText('Search budget tag name or id')
      fireEvent.change(search, { target: { value: 'prod' } })
      const select = within(dialog).getByRole('combobox', { name: 'budget tag target' }) as HTMLSelectElement
      // Both matching tags are offered; the non-matching "Staging" is filtered out.
      expect([...select.options].map(option => option.value)).toEqual(['bt_prod', 'bt_prod_eu'])
      // Option text is the name only — no " · <id>" suffix.
      expect([...select.options].map(option => option.textContent)).toEqual(['Production', 'Production EU'])

      fireEvent.change(select, { target: { value: 'bt_prod_eu' } })
      fireEvent.change(within(dialog).getByLabelText('RPM (optional)'), { target: { value: '60' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create rate limit' }))
      await waitFor(() => expect(hoisted.createRateLimit).toHaveBeenCalled())
      // React Query forwards (variables, context) to the mutationFn, so assert
      // on the variables rather than the whole argument list.
      expect(hoisted.createRateLimit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
        targetKind: 'budget_tag', targetId: 'bt_prod_eu', rpm: 60,
      }))
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('searches API keys by name or id in the New rate limit dialog', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_report', name: 'Reporting worker', orgId: 'acme', disabled: false },
      { id: 'key_report_ci', name: 'Reporting CI', orgId: 'acme', disabled: false },
      { id: 'key_batch', name: 'Batch job', orgId: 'acme', disabled: false },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findAllByRole('button', { name: 'New rate limit' }).then(buttons => buttons[0]!))
      const dialog = openDialog()
      fireEvent.change(within(dialog).getByLabelText('Binds to'), { target: { value: 'key' } })

      const search = within(dialog).getByPlaceholderText('Search API key name or id')
      // A non-matching query shows the named empty option, never the old key.
      fireEvent.change(search, { target: { value: 'zzz' } })
      const emptySelect = within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      expect([...emptySelect.options].map(option => option.value)).toEqual([''])
      expect(within(dialog).getByText('No matching API key')).toBeDefined()

      fireEvent.change(search, { target: { value: 'report' } })
      const select = within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      expect([...select.options].map(option => option.value)).toEqual(['key_report', 'key_report_ci'])

      fireEvent.change(select, { target: { value: 'key_report_ci' } })
      fireEvent.change(within(dialog).getByLabelText('TPM (optional)'), { target: { value: '1000' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create rate limit' }))
      await waitFor(() => expect(hoisted.createRateLimit).toHaveBeenCalled())
      expect(hoisted.createRateLimit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
        targetKind: 'key', targetId: 'key_report_ci', tpm: 1000,
      }))
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('shows only matches and drops the old selection in New rate limit', async () => {
    // A query that matches nothing must show the named empty option, not the
    // previously selected tag, so a hidden target can never be submitted.
    hoisted.search = { tab: 'tree' }
    renderScreen()
    fireEvent.click(await screen.findAllByRole('button', { name: 'New rate limit' }).then(buttons => buttons[0]!))
    const dialog = openDialog()
    fireEvent.change(within(dialog).getByLabelText('Binds to'), { target: { value: 'budget_tag' } })
    const search = within(dialog).getByPlaceholderText('Search budget tag name or id')
    fireEvent.change(search, { target: { value: 'nothing-matches' } })
    const select = within(dialog).getByRole('combobox', { name: 'budget tag target' }) as HTMLSelectElement
    expect([...select.options].map(option => option.value)).toEqual([''])
    expect(select.value).toBe('')
    expect(within(dialog).getByText('No matching budget tag')).toBeDefined()
  })

  it('re-renders the budget tag select options and follows the query result', async () => {
    const original = hoisted.getBudgets.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.getBudgets.mockImplementation(async () => ({
      version: 1,
      units: [{ id: 'org', kind: 'org', name: 'acme', path: 'acme' }],
      tags: [
        { orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: at },
        { orgId: 'acme', id: 'bt_prod_eu', name: 'Production EU', createdAt: at },
        { orgId: 'acme', id: 'bt_stage', name: 'Staging', createdAt: at },
      ],
      limits: [], rateLimits: [], exceptions: [],
    }))
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findAllByRole('button', { name: 'New rate limit' }).then(buttons => buttons[0]!))
      const dialog = openDialog()
      fireEvent.change(within(dialog).getByLabelText('Binds to'), { target: { value: 'budget_tag' } })
      const search = within(dialog).getByPlaceholderText('Search budget tag name or id')
      const select = (): HTMLSelectElement =>
        within(dialog).getByRole('combobox', { name: 'budget tag target' }) as HTMLSelectElement
      const values = (): string[] => [...select().options].map(option => option.value)

      fireEvent.change(search, { target: { value: 'prod' } })
      expect(values()).toEqual(['bt_prod', 'bt_prod_eu'])

      // A new query re-renders the option list; the selection follows it.
      fireEvent.change(search, { target: { value: 'stage' } })
      expect(values()).toEqual(['bt_stage'])
      expect(select().value).toBe('bt_stage')

      // Clearing the query restores the full list without duplicating the value.
      fireEvent.change(search, { target: { value: '' } })
      expect(values()).toEqual(['bt_prod', 'bt_prod_eu', 'bt_stage'])
      expect(select().value).toBe('bt_stage')
    } finally {
      if (original !== undefined) hoisted.getBudgets.mockImplementation(original)
    }
  })

  it('follows the remaining keys after the key list changes', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const key = (id: string, name: string) => ({ id, name, orgId: 'acme', disabled: false })
    hoisted.listKeys.mockImplementation(async () => [
      key('key_report', 'Reporting worker'), key('key_batch', 'Batch job'),
    ])
    // A stable client: invalidating only the keys query refetches the list
    // without resetting the dialog (which keys off the budgets' units array).
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = (
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={session}>
          <ToastProvider>
            <Budgets />
          </ToastProvider>
        </SessionContext.Provider>
      </QueryClientProvider>
    )
    try {
      hoisted.search = { tab: 'tree' }
      render(tree)
      fireEvent.click(await screen.findAllByRole('button', { name: 'New rate limit' }).then(buttons => buttons[0]!))
      const dialog = openDialog()
      fireEvent.change(within(dialog).getByLabelText('Binds to'), { target: { value: 'key' } })
      fireEvent.change(within(dialog).getByRole('combobox', { name: 'API key target' }), { target: { value: 'key_batch' } })
      expect((within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement).value).toBe('key_batch')

      // The list refreshes without the selected key; only live keys remain and
      // the selection moves to one of them.
      hoisted.listKeys.mockImplementation(async () => [key('key_report', 'Reporting worker')])
      await act(async () => { await client.invalidateQueries({ queryKey: ['keys'] }) })
      const select = within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      await waitFor(() => expect([...select.options].map(option => option.value)).toEqual(['key_report']))
      expect(select.value).toBe('key_report')
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('offers only active untagged keys by name, with Add in the results row', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_free', name: 'Free', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_free_ci', name: 'Free CI', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_off', name: 'Retired', orgId: 'acme', disabled: true, createdAt: at, updatedAt: at },
      { id: 'key_tagged', name: 'Tagged', orgId: 'acme', disabled: false, budgetTags: ['bt_prod'], createdAt: at, updatedAt: at },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
      const dialog = openDialog()
      const select = (): HTMLSelectElement => within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      await waitFor(() => expect([...select().options].map(option => option.value)).toEqual(['key_free', 'key_free_ci']))

      // A disabled key is never offered, even though it is untagged.
      expect(within(dialog).queryByRole('option', { name: 'Retired' })).toBeNull()
      // Option text is the name only — no " · <id>" suffix.
      expect([...select().options].map(option => option.textContent)).toEqual(['Free', 'Free CI'])
      expect(within(dialog).queryByText(/key_free/)).toBeNull()

      // Add shares the dropdown's filterbar row; the search box stays above it.
      const row = select().closest('.filterbar') as HTMLElement
      const add = within(dialog).getByRole('button', { name: 'Add' })
      expect(row).not.toBeNull()
      expect(add.closest('.filterbar')).toBe(row)
      const search = within(dialog).getByPlaceholderText('Search API key name or id')
      expect(row.contains(search)).toBe(false)
      expect(search.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('updates the name-only result list while the selected key stays put', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_free', name: 'Free', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_free_ci', name: 'Free CI', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
      { id: 'key_batch', name: 'Batch', orgId: 'acme', disabled: false, createdAt: at, updatedAt: at },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
      const dialog = openDialog()
      const select = (): HTMLSelectElement => within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      const search = within(dialog).getByPlaceholderText('Search API key name or id')
      await waitFor(() => expect([...select().options].map(option => option.value)).toEqual(['key_free', 'key_free_ci', 'key_batch']))

      fireEvent.change(search, { target: { value: 'ci' } })
      expect([...select().options].map(option => option.value)).toEqual(['key_free_ci'])
      expect(select().value).toBe('key_free_ci')

      // A strict picker drops the old value when the query hides it and follows
      // the results, so Add key never binds a hidden key.
      fireEvent.change(select(), { target: { value: 'key_free_ci' } })
      fireEvent.change(search, { target: { value: 'batch' } })
      expect([...select().options].map(option => option.value)).toEqual(['key_batch'])
      expect([...select().options].map(option => option.textContent)).toEqual(['Batch'])
      expect(select().value).toBe('key_batch')
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('shows a short empty state when no active untagged key is available', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    const at = '2026-11-01T00:00:00.000Z'
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_off', name: 'Retired', orgId: 'acme', disabled: true, createdAt: at, updatedAt: at },
      { id: 'key_tagged', name: 'Tagged', orgId: 'acme', disabled: false, budgetTags: ['bt_prod'], createdAt: at, updatedAt: at },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'New budget tag' }))
      const dialog = openDialog()
      expect(await within(dialog).findByText('No active untagged API keys available.')).toBeDefined()
      expect((within(dialog).getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true)
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })

  it('lists only active keys by name in the New rate limit dialog', async () => {
    const original = hoisted.listKeys.getMockImplementation()
    hoisted.listKeys.mockImplementation(async () => [
      { id: 'key_report', name: 'Reporting worker', orgId: 'acme', disabled: false },
      { id: 'key_off', name: 'Retired worker', orgId: 'acme', disabled: true },
    ])
    try {
      hoisted.search = { tab: 'tree' }
      renderScreen()
      fireEvent.click(await screen.findAllByRole('button', { name: 'New rate limit' }).then(buttons => buttons[0]!))
      const dialog = openDialog()
      fireEvent.change(within(dialog).getByLabelText('Binds to'), { target: { value: 'key' } })
      const select = within(dialog).getByRole('combobox', { name: 'API key target' }) as HTMLSelectElement
      await waitFor(() => expect([...select.options].map(option => option.value)).toEqual(['key_report']))
      expect([...select.options].map(option => option.textContent)).toEqual(['Reporting worker'])
      expect(within(dialog).queryByRole('option', { name: 'Retired worker' })).toBeNull()
    } finally {
      if (original !== undefined) hoisted.listKeys.mockImplementation(original)
    }
  })
})
