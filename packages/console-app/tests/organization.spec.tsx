// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Organization, displayPath } from '../src/screens/Organization.tsx'
import type { OrgUnit, OrgUnitChildren, OrgUnitKind, Session } from '../src/lib/api.ts'

/**
 * The Organization screen: a lazy tree under one search box, a detail panel,
 * and the tenant's org unit type matrix. The API is mocked at the boundary so
 * every assertion is about what the console reads and renders.
 */

// Non-root ids are immutable UUIDs. The path interleaves a mutable,
// name-derived slug with each UUID; only the even-index segments are walkable.
const ENG_ID = '11111111-1111-4111-8111-111111111111'
const OPS_ID = '22222222-2222-4222-8222-222222222222'
const ML_ID = '33333333-3333-4333-8333-333333333333'
const ENG_PATH = `acme/engineering/${ENG_ID}`
const OPS_PATH = `acme/operations/${OPS_ID}`
const ML_PATH = `${ENG_PATH}/mlops/${ML_ID}`

const ALL_UNITS: readonly OrgUnit[] = [
  { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
  { id: ENG_ID, parentId: 'acme', kind: 'department', name: 'Engineering', path: ENG_PATH, orgCode: 'ENG-01' },
  { id: OPS_ID, parentId: 'acme', kind: 'department', name: 'Operations', path: OPS_PATH },
  { id: ML_ID, parentId: ENG_ID, kind: 'team', name: 'MLOps', path: ML_PATH },
]

const LEVELS: Readonly<Record<string, OrgUnitChildren>> = {
  // The control plane returns the visible ROOT (the org node), then one level
  // at a time — never the whole flat tree.
  root: {
    units: [{ id: 'acme', kind: 'org', name: 'acme', path: 'acme', childCount: 2 }],
    total: 1,
  },
  acme: {
    units: [
      { id: ENG_ID, parentId: 'acme', kind: 'department', name: 'Engineering', path: ENG_PATH, childCount: 1, orgCode: 'ENG-01' },
      { id: OPS_ID, parentId: 'acme', kind: 'department', name: 'Operations', path: OPS_PATH, childCount: 0 },
    ],
    total: 2,
  },
  [ENG_ID]: {
    units: [{ id: ML_ID, parentId: ENG_ID, kind: 'team', name: 'MLOps', path: ML_PATH, childCount: 0 }],
    total: 1,
  },
}

const KINDS: readonly OrgUnitKind[] = [
  { kind: 'org', rank: 0, allowedParents: [], segment: 'org', singletonPerParent: true },
  { kind: 'department', rank: 1, allowedParents: ['org'], segment: 'eng', singletonPerParent: false },
  { kind: 'team', rank: 2, allowedParents: ['department'], segment: 'ml', singletonPerParent: false },
]

const hoisted = vi.hoisted(() => ({
  failures: new Set<string>(),
  listOrgUnitChildren: vi.fn(),
  searchOrgUnits: vi.fn(),
  listOrgKinds: vi.fn(),
  createUnit: vi.fn(),
  renameUnit: vi.fn(),
  setOrgCode: vi.fn(),
  deleteUnit: vi.fn(),
  createOrgKind: vi.fn(),
  updateOrgKind: vi.fn(),
  deleteOrgKind: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    listOrgUnitChildren: hoisted.listOrgUnitChildren,
    searchOrgUnits: hoisted.searchOrgUnits,
    listOrgKinds: hoisted.listOrgKinds,
    createUnit: hoisted.createUnit,
    renameUnit: hoisted.renameUnit,
    setOrgCode: hoisted.setOrgCode,
    deleteUnit: hoisted.deleteUnit,
    createOrgKind: hoisted.createOrgKind,
    updateOrgKind: hoisted.updateOrgKind,
    deleteOrgKind: hoisted.deleteOrgKind,
  }
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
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

function renderScreen(session: Session = admin): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <Organization />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('the Organization screen', () => {
  beforeEach(() => {
    hoisted.failures.clear()
    hoisted.listOrgUnitChildren.mockImplementation(async (parentId?: string) => {
      const key = parentId ?? 'root'
      if (hoisted.failures.has(key)) {
        hoisted.failures.delete(key)
        throw new Error('the control plane did not answer')
      }
      return LEVELS[key] ?? { units: [], total: 0 }
    })
    hoisted.searchOrgUnits.mockImplementation(async (query: string) => {
      const needle = query.trim().toLowerCase()
      const units = ALL_UNITS.filter(unit => `${unit.name} ${unit.path}`.toLowerCase().includes(needle))
      return { units, total: units.length }
    })
    hoisted.listOrgKinds.mockImplementation(async () => KINDS)
    hoisted.createUnit.mockImplementation(async (input: unknown) => input)
    hoisted.renameUnit.mockImplementation(async () => ({}))
    hoisted.setOrgCode.mockImplementation(async (_id: string, orgCode: string) => ({ id: ENG_ID, orgCode }))
    hoisted.deleteUnit.mockImplementation(async () => ({}))
    hoisted.createOrgKind.mockImplementation(async (input: unknown) => input)
    hoisted.updateOrgKind.mockImplementation(async (kind: string, input: unknown) => ({ kind, ...(input as object) }))
    hoisted.deleteOrgKind.mockImplementation(async () => ({}))
  })

  it('uses the exact tab labels, renames the kind vocabulary and drops the header picker', async () => {
    renderScreen()
    expect(await screen.findByRole('heading', { name: 'Organization', level: 1 })).toBeTruthy()
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Org Unit', 'Org Unit Type'])
    expect(screen.queryByRole('button', { name: /Choose unit/ })).toBeNull()
    expect(screen.queryByText(/\d+ units/)).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Org Unit Type' }))
    expect(await screen.findByText('Why org unit types matter')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Org Unit Type' })).toBeTruthy()
    // The matrix now uses the shared sort/pager/missing-value vocabulary: every
    // scalar column is sortable, the pager renders whenever rows do, and a
    // non-singleton row names its absent value through MissingValue.
    const matrix = screen.getByRole('table', { name: 'Org Unit Type' })
    expect(within(matrix).getAllByRole('columnheader').filter(cell => cell.querySelector('.sortbtn') !== null)
      .every(cell => cell.getAttribute('aria-sort') === 'none')).toBe(true)
    expect(within(matrix).getByRole('button', { name: 'Sort by Org Unit Type (ascending)' })).toBeTruthy()
    expect(screen.getByText('1 - 3 of 3')).toBeTruthy()
    expect(within(matrix).getAllByLabelText('not reported')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Define org unit type' })).toBeTruthy()
    expect(screen.queryByText('Why kinds matter')).toBeNull()
    expect(screen.queryByText('Kinds')).toBeNull()

    fireEvent.click(screen.getByRole('row', { name: 'Open details for the department org unit type' }))
    const drawer = await screen.findByRole('dialog', { name: 'Org Unit Type — department' })
    expect(within(drawer).getByText('Org Unit Type')).toBeTruthy()
  })

  it('sorts the kind matrix through SortHeader without changing its data', async () => {
    renderScreen()
    fireEvent.click(screen.getByRole('tab', { name: 'Org Unit Type' }))
    const matrix = await screen.findByRole('table', { name: 'Org Unit Type' })
    const firstKind = (): string | undefined => within(matrix).getAllByRole('row')[1]?.getAttribute('aria-label')
    expect(firstKind()).toBe('Open details for the org org unit type')

    fireEvent.click(within(matrix).getByRole('button', { name: 'Sort by Org Unit Type (ascending)' }))
    expect(firstKind()).toBe('Open details for the department org unit type')
    expect(within(matrix).getAllByRole('columnheader')[0]?.getAttribute('aria-sort')).toBe('ascending')

    fireEvent.click(within(matrix).getByRole('button', { name: 'Sort by Org Unit Type (descending)' }))
    expect(firstKind()).toBe('Open details for the team org unit type')
    // The rendered order changed; the underlying kinds did not.
    expect(hoisted.listOrgKinds).toHaveBeenCalledTimes(1)
  })

  it('loads the visible root on mount with a chevron only under parents', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(1)
    const root = within(tree).getByText('acme').closest('[role="treeitem"]')!
    expect(root.getAttribute('aria-level')).toBe('1')
    expect(root.getAttribute('aria-expanded')).toBe('false')
    const toggle = screen.getByRole('button', { name: 'Expand acme' })
    expect(toggle.textContent).toBe('+')
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith(undefined, expect.objectContaining({ limit: 100 }))

    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Collapse acme' }).textContent).toBe('−')
    expect(await within(tree).findByText('Engineering')).toBeTruthy()
    expect(within(tree).getByText('Operations').closest('[role="treeitem"]')!.getAttribute('aria-expanded')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Expand Operations' })).toBeNull()
  })

  it('fetches only the expanded level and reuses its cached children after a collapse', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Engineering' }))
    expect(await within(tree).findByText('MLOps')).toBeTruthy()
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith('acme', expect.objectContaining({ limit: 100, offset: 0 }))
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith(ENG_ID, expect.objectContaining({ limit: 100, offset: 0 }))
    expect(hoisted.listOrgUnitChildren).not.toHaveBeenCalledWith(OPS_ID, expect.anything())

    const calls = hoisted.listOrgUnitChildren.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Engineering' }))
    expect(within(tree).queryByText('MLOps')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand Engineering' }))
    await waitFor(() => expect(within(tree).getByText('MLOps')).toBeTruthy())
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledTimes(calls)
  })

  it('gates search at three characters, shows names and discards a stale answer', async () => {
    renderScreen()
    const box = await screen.findByRole('combobox', { name: 'Search org units' })
    fireEvent.change(box, { target: { value: 'ml' } })
    expect(await screen.findByText('Type at least 3 characters to search')).toBeTruthy()
    expect(screen.queryByRole('option')).toBeNull()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(hoisted.searchOrgUnits).not.toHaveBeenCalled()

    const slow = deferred<{ units: readonly OrgUnit[]; total: number }>()
    const fast = deferred<{ units: readonly OrgUnit[]; total: number }>()
    hoisted.searchOrgUnits.mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(() => fast.promise)

    fireEvent.change(box, { target: { value: 'mlx' } })
    await waitFor(() => expect(hoisted.searchOrgUnits).toHaveBeenCalledTimes(1), { timeout: 1500 })
    fireEvent.change(box, { target: { value: 'mlops' } })
    await waitFor(() => expect(hoisted.searchOrgUnits).toHaveBeenCalledTimes(2), { timeout: 1500 })
    expect(hoisted.searchOrgUnits).toHaveBeenCalledWith('mlops', expect.objectContaining({ limit: 20 }))

    fast.resolve({
      units: [{ id: ML_ID, kind: 'team', name: 'MLOps', path: ML_PATH }],
      total: 25,
    })
    expect(await screen.findByRole('option', { name: /MLOps/ })).toBeTruthy()
    expect(screen.getByText('showing first 20 of 25')).toBeTruthy()
    // The raw UUID is never a row; the name and the UUID-free path are.
    expect(screen.queryByText(ML_ID)).toBeNull()
    expect(screen.getByText('acme/engineering/mlops')).toBeTruthy()
    expect(screen.queryByText(ML_PATH)).toBeNull()

    slow.resolve({
      units: [{ id: 'old', kind: 'team', name: 'Old match', path: 'acme/old/uuid-old' }],
      total: 1,
    })
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('Old match')).toBeNull()
  })

  it('reveals a search hit by loading each ancestor level and opens its detail', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.change(await screen.findByRole('combobox', { name: 'Search org units' }), { target: { value: 'MLOps' } })
    fireEvent.click(await screen.findByRole('option', { name: /MLOps/ }))

    const detail = await screen.findByRole('region', { name: 'MLOps' })
    expect(within(detail).getByText('Org Unit Type')).toBeTruthy()
    // The detail shows a name-only path, never the raw interleaved UUIDs.
    expect(await within(detail).findByText('acme/Engineering/MLOps')).toBeTruthy()
    expect(within(detail).queryByText(ML_PATH)).toBeNull()
    // The UUID is shown as its own first row; the mutable slug is never used
    // as a parent id — only the UUID segments are fetched, root -> leaf.
    expect(within(detail).getByText(ML_ID)).toBeTruthy()
    await waitFor(() => expect(within(tree).getByText('MLOps')).toBeTruthy())
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith(undefined, expect.anything())
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith('acme', expect.anything())
    expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith(ENG_ID, expect.anything())
    expect(hoisted.listOrgUnitChildren).not.toHaveBeenCalledWith('engineering', expect.anything())
    expect(hoisted.listOrgUnitChildren).not.toHaveBeenCalledWith('mlops', expect.anything())
    const engineering = within(tree).getByText('Engineering').closest('[role="treeitem"]')!
    expect(engineering.getAttribute('aria-expanded')).toBe('true')
  })

  it('offers an inline retry when expanding a level fails', async () => {
    hoisted.failures.add(ENG_ID)
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    await screen.findByRole('button', { name: 'Expand Engineering' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand Engineering' }))
    expect(await screen.findByText(/Couldn't load children/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(within(tree).getByText('MLOps')).toBeTruthy())
  })

  it('keeps a failed reveal visible in the detail panel with a retry action', async () => {
    hoisted.failures.add(ENG_ID)
    renderScreen()
    await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.change(await screen.findByRole('combobox', { name: 'Search org units' }), { target: { value: 'MLOps' } })
    fireEvent.click(await screen.findByRole('option', { name: /MLOps/ }))

    const detail = await screen.findByRole('region', { name: 'MLOps' })
    expect(await within(detail).findByText('acme/Engineering/MLOps')).toBeTruthy()
    const retry = await screen.findByRole('button', { name: 'Reveal in tree' })
    fireEvent.click(retry)
    await waitFor(() => expect(hoisted.listOrgUnitChildren).toHaveBeenCalledWith(ENG_ID, expect.anything()))
  })

  it('names org:read when the session cannot read the organization', async () => {
    renderScreen({ ...admin, capabilities: ['usage:read'] })
    expect(await screen.findByText('This screen is not available to your session')).toBeTruthy()
    expect(screen.getByText('needs org:read')).toBeTruthy()
    expect(hoisted.listOrgUnitChildren).not.toHaveBeenCalled()
    expect(hoisted.searchOrgUnits).not.toHaveBeenCalled()
  })

  it('shows a newly created child in the tree without a manual refresh', async () => {
    // Mirror the server: created units change the parent's child page and the
    // childCount on the page above it. The console must refetch both.
    const levels: Record<string, { units: any[]; total: number }> = {
      root: [{ ...LEVELS.root!.units[0] }].reduce((acc, unit) => ({ ...acc, units: [unit], total: 1 }), { units: [], total: 0 }),
      acme: { units: LEVELS.acme!.units.map(unit => ({ ...unit })), total: LEVELS.acme!.total },
      [ENG_ID]: { units: LEVELS[ENG_ID]!.units.map(unit => ({ ...unit })), total: LEVELS[ENG_ID]!.total },
      [OPS_ID]: { units: [], total: 0 },
    }
    const childrenOf = (parentId?: string) => levels[parentId ?? 'root'] ?? { units: [], total: 0 }
    hoisted.listOrgUnitChildren.mockImplementation(async (parentId?: string) => childrenOf(parentId))
    hoisted.createUnit.mockImplementation(async (input: { kind: string; parentId: string; name: string; id: string }) => {
      const unit = { id: input.id, parentId: input.parentId, kind: input.kind, name: input.name, path: '', childCount: 0 }
      levels[input.parentId] = {
        units: [...childrenOf(input.parentId).units, unit],
        total: childrenOf(input.parentId).total + 1,
      }
      // The grandparent page carries the parent's chevron count.
      const grandparent = Object.values(levels).find(level => level.units.some(u => u.id === input.parentId))
      if (grandparent !== undefined) {
        const parentRow = grandparent.units.find(u => u.id === input.parentId)!
        parentRow.childCount += 1
        grandparent.total = grandparent.units.length
      }
      return unit
    })

    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    const engineering = await within(tree).findByText('Engineering')
    fireEvent.click(engineering)
    expect(await screen.findByRole('region', { name: 'Engineering' })).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: 'New child' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'New Team' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create unit' }))

    await waitFor(() => expect(hoisted.createUnit).toHaveBeenCalledTimes(1))
    expect(hoisted.createUnit.mock.calls[0]?.[0]).toMatchObject({ name: 'New Team', parentId: ENG_ID })
    expect(hoisted.createUnit.mock.calls[0]?.[0]).not.toHaveProperty('id')
    expect(await within(tree).findByText('New Team')).toBeTruthy()
  })

  it('replaces the tree row after a rename instead of keeping the old name', async () => {
    const levels: Record<string, { units: any[]; total: number }> = {
      root: { units: [{ ...LEVELS.root!.units[0] }], total: 1 },
      acme: { units: LEVELS.acme!.units.map(unit => ({ ...unit })), total: LEVELS.acme!.total },
      [ENG_ID]: { units: LEVELS[ENG_ID]!.units.map(unit => ({ ...unit })), total: LEVELS[ENG_ID]!.total },
    }
    hoisted.listOrgUnitChildren.mockImplementation(async (parentId?: string) => levels[parentId ?? 'root'] ?? { units: [], total: 0 })
    hoisted.renameUnit.mockImplementation(async (_kind: string, id: string, name: string) => {
      for (const level of Object.values(levels)) {
        const unit = level.units.find(item => item.id === id)
        if (unit !== undefined) unit.name = name
      }
    })

    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Engineering 2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(tree).findByText('Engineering 2')).toBeTruthy()
    expect(within(tree).queryByText('Engineering')).toBeNull()
  })

  it('removes the tree row after a delete', async () => {
    const levels: Record<string, { units: any[]; total: number }> = {
      root: { units: [{ ...LEVELS.root!.units[0] }], total: 1 },
      acme: { units: LEVELS.acme!.units.map(unit => ({ ...unit })), total: LEVELS.acme!.total },
      [ENG_ID]: { units: LEVELS[ENG_ID]!.units.map(unit => ({ ...unit })), total: LEVELS[ENG_ID]!.total },
    }
    hoisted.listOrgUnitChildren.mockImplementation(async (parentId?: string) => {
      const level = levels[parentId ?? 'root'] ?? { units: [], total: 0 }
      return { units: [...level.units], total: level.total }
    })
    hoisted.deleteUnit.mockImplementation(async (_kind: string, id: string) => {
      for (const level of Object.values(levels)) {
        level.units = level.units.filter(item => item.id !== id)
        level.total = level.units.length
      }
    })

    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Operations'))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    const confirmation = within(dialog).getByLabelText('Type the unit name') as HTMLInputElement
    const remove = within(dialog).getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    expect(confirmation.placeholder).toBe('Type the unit name')
    expect(confirmation.value).toBe('')
    expect(within(dialog).getByText('Operations')).toBeTruthy()
    expect(remove.disabled).toBe(true)
    fireEvent.change(confirmation, { target: { value: 'Wrong unit' } })
    expect(remove.disabled).toBe(true)
    fireEvent.change(confirmation, { target: { value: '' } })
    expect(remove.disabled).toBe(true)
    fireEvent.change(confirmation, { target: { value: 'Operations' } })
    expect(remove.disabled).toBe(false)
    fireEvent.click(remove)

    await waitFor(() => expect(within(tree).queryByText('Operations')).toBeNull())
  })


  it('says the UUID is stable while name and path change in the detail and dialogs', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    const detail = await screen.findByRole('region', { name: 'Engineering' })
    expect(within(detail).getByText(/the UUID is stable/)).toBeTruthy()
    expect(within(detail).queryByText(/the org path is immutable/i)).toBeNull()
    expect(screen.queryByText(/The org path is immutable/i)).toBeNull()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const rename = await screen.findByRole('dialog')
    expect(within(rename).getByText(/The UUID stays put/)).toBeTruthy()
    fireEvent.click(within(rename).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(await screen.findByRole('button', { name: 'New child' }))
    const create = await screen.findByRole('dialog')
    expect(within(create).getByText(/The UUID is stable; the name and path can change/)).toBeTruthy()
  })

  it('shows the UUID as the first detail row and the org path as names only', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    const detail = await screen.findByRole('region', { name: 'Engineering' })

    const terms = [...detail.querySelectorAll('dt')].map(term => term.textContent)
    const values = [...detail.querySelectorAll('dd')]
    expect(terms).toEqual(['UUID', 'Org code', 'Org Unit Type', 'Org path', 'Parent', 'Children'])
    expect(values[0]!.textContent).toBe(ENG_ID)
    expect(values[0]!.classList.contains('u-mono')).toBe(false)
    expect(values[1]!.textContent).toBe('ENG-01')

    const pathIndex = terms.indexOf('Org path')
    expect(values[pathIndex]!.textContent).toBe('acme/Engineering')
    expect(values[pathIndex]!.textContent).not.toContain(ENG_ID)
    expect(values[pathIndex]!.textContent).not.toContain('engineering')
  })

  it('shows Org code as the second row, with an explicit - when unset', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Operations'))
    const detail = await screen.findByRole('region', { name: 'Operations' })
    const terms = [...detail.querySelectorAll('dt')].map(term => term.textContent)
    const values = [...detail.querySelectorAll('dd')]
    expect(terms[1]).toBe('Org code')
    expect(values[1]!.textContent).toBe('-')
  })

  it('opens Edit with Name and Org code fields capped at 16, disabled until a value changes', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit Engineering' })

    const name = within(dialog).getByLabelText('Name') as HTMLInputElement
    const code = within(dialog).getByLabelText('Org code') as HTMLInputElement
    expect(name.value).toBe('Engineering')
    expect(code.value).toBe('ENG-01')
    expect(code.getAttribute('maxlength')).toBe('16')
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(name, { target: { value: '' } })
    expect(save.disabled).toBe(true) // an empty name always disables Save
    fireEvent.change(name, { target: { value: 'Engineering' } })
    fireEvent.change(code, { target: { value: 'PLATFORM-ENG' } })
    expect(save.disabled).toBe(false)
  })

  it('sends only setOrgCode when just the org code changes, and clears on empty', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit Engineering' })

    fireEvent.change(within(dialog).getByLabelText('Org code'), { target: { value: 'PLATFORM-ENG' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(hoisted.setOrgCode).toHaveBeenCalledWith(ENG_ID, 'PLATFORM-ENG'))
    expect(hoisted.renameUnit).not.toHaveBeenCalled()
    expect(await screen.findByText('Org code saved')).toBeTruthy()

    // Reopen and clear: an empty value is a clear, not a no-op.
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const again = await screen.findByRole('dialog', { name: 'Edit Engineering' })
    fireEvent.change(within(again).getByLabelText('Org code'), { target: { value: '' } })
    fireEvent.click(within(again).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(hoisted.setOrgCode).toHaveBeenCalledWith(ENG_ID, ''))
  })

  it('sends only renameUnit when just the name changes', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit Engineering' })

    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Engineering 2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(hoisted.renameUnit).toHaveBeenCalledWith('department', ENG_ID, 'Engineering 2'))
    expect(hoisted.setOrgCode).not.toHaveBeenCalled()
    expect(await screen.findByText(/Unit renamed/)).toBeTruthy()
  })

  it('shows a name-only parent org path in the New child dialog', async () => {
    renderScreen()
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand acme' }))
    fireEvent.click(await within(tree).findByText('Engineering'))
    fireEvent.click(await screen.findByRole('button', { name: 'New child' }))
    const dialog = await screen.findByRole('dialog')
    const parentPath = within(dialog).getByLabelText('Parent org path') as HTMLInputElement
    expect(parentPath.readOnly).toBe(true)
    expect(parentPath.value).toBe('acme/Engineering')
    expect(parentPath.value).not.toContain(ENG_ID)
  })

  it('shows the org-root-prefixed display path and the parent display path', async () => {
    const CO_ID = '77777777-7777-4777-8777-777777777777'
    const DIV_ID = '88888888-8888-4888-8888-888888888888'
    const coPath = `default/company01/${CO_ID}`
    const divPath = `${coPath}/division1/${DIV_ID}`
    const levels: Record<string, OrgUnitChildren> = {
      root: { units: [{ id: 'default', kind: 'org', name: 'default', path: 'default', childCount: 1 }], total: 1 },
      default: { units: [{ id: CO_ID, parentId: 'default', kind: 'department', name: 'company01', path: coPath, childCount: 1 }], total: 1 },
      [CO_ID]: { units: [{ id: DIV_ID, parentId: CO_ID, kind: 'division', name: 'division1', path: divPath, childCount: 0 }], total: 1 },
    }
    hoisted.listOrgUnitChildren.mockImplementation(async (parentId?: string) => levels[parentId ?? 'root'] ?? { units: [], total: 0 })

    renderScreen({ ...admin, scope: { orgId: 'default' } })
    const tree = await screen.findByRole('tree', { name: 'All org units' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand default' }))
    fireEvent.click(await within(tree).findByText('company01'))
    fireEvent.click(screen.getByRole('button', { name: 'Expand company01' }))
    fireEvent.click(await within(tree).findByText('division1'))
    const detail = await screen.findByRole('region', { name: 'division1' })

    const terms = [...detail.querySelectorAll('dt')].map(term => term.textContent)
    const values = [...detail.querySelectorAll('dd')]
    const pathValue = values[terms.indexOf('Org path')]!.textContent!
    const parentValue = values[terms.indexOf('Parent')]!.textContent!
    expect(pathValue).toBe('default/company01/division1')
    expect(parentValue).toBe('default/company01')
    expect(pathValue).not.toContain(DIV_ID)
    expect(parentValue).not.toContain(CO_ID)
    expect(values[0]!.textContent).toBe(DIV_ID) // the UUID has its own row
  })

  it('edits an org unit type through the pre-filled form and refreshes the matrix', async () => {
    let kinds: OrgUnitKind[] = KINDS.map(kind => ({ ...kind, allowedParents: [...kind.allowedParents] }))
    hoisted.listOrgKinds.mockImplementation(async () => kinds)
    hoisted.updateOrgKind.mockImplementation(async (kind: string, input: Partial<OrgUnitKind>) => {
      const updated = { ...kinds.find(entry => entry.kind === kind)!, ...input }
      kinds = kinds.map(entry => entry.kind === kind ? updated : entry)
      return updated
    })

    renderScreen()
    fireEvent.click(screen.getByRole('tab', { name: 'Org Unit Type' }))
    const edit = await screen.findByRole('button', { name: 'Edit department' }) as HTMLButtonElement
    expect(edit.disabled).toBe(false)
    expect(edit.title).toBe('Edit this org unit type')
    // The root kind is the anchor of every path; it is never redefined.
    const rootEdit = screen.getByRole('button', { name: 'Edit org' }) as HTMLButtonElement
    expect(rootEdit.disabled).toBe(true)
    expect(rootEdit.title).toBe('the organization root is not editable')

    fireEvent.click(edit)
    const dialog = await screen.findByRole('dialog', { name: 'Edit org unit type — department' })
    const kindField = within(dialog).getByLabelText('Org Unit Type') as HTMLInputElement
    const segment = within(dialog).getByLabelText('Org path segment') as HTMLInputElement
    expect(kindField.value).toBe('department')
    expect(kindField.readOnly).toBe(true)
    expect(segment.value).toBe('eng')
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true) // no field changed yet

    fireEvent.change(segment, { target: { value: 'eng_v2' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)

    await waitFor(() => expect(hoisted.updateOrgKind).toHaveBeenCalledWith('department', {
      segment: 'eng_v2', allowedParents: ['org'], rank: 1, singletonPerParent: false,
    }))
    expect(await screen.findByText('Org unit type updated — the type is data, so no schema change was needed')).toBeTruthy()
    // The invalidation after save refetches the matrix, so the new segment is
    // visible without a manual reload.
    await waitFor(() => expect(screen.getByText('eng_v2')).toBeTruthy())
    expect(hoisted.listOrgKinds.mock.calls.length).toBeGreaterThan(1)
  })

  it('names org:write on a disabled org unit type Edit control', async () => {
    renderScreen({ ...admin, capabilities: ['org:read'] })
    fireEvent.click(screen.getByRole('tab', { name: 'Org Unit Type' }))
    const edit = await screen.findByRole('button', { name: 'Edit department' }) as HTMLButtonElement
    expect(edit.disabled).toBe(true)
    expect(edit.title).toBe('needs org:write')
    fireEvent.click(edit)
    expect(hoisted.updateOrgKind).not.toHaveBeenCalled()
  })
})

describe('displayPath', () => {
  const CO_ID = '44444444-4444-4444-8444-444444444444'
  const DIV_ID = '55555555-5555-4555-8555-555555555555'
  const GW_ID = '66666666-6666-4666-8666-666666666666'
  const paired = `default/company01/${CO_ID}/division1/${DIV_ID}/gateway1/${GW_ID}`
  const unit = (id: string, name: string): OrgUnit => ({ id, name, kind: 'team', path: '' })

  it('keeps the org root and display segments, never a UUID, when nothing is known', () => {
    expect(displayPath(paired, new Map())).toBe('default/company01/division1/gateway1')
    expect(displayPath(paired, new Map())).not.toContain(CO_ID)
  })

  it('renders the exact root + node + parent shape from the contract', () => {
    const nodePath = `default/company01/${CO_ID}/division1/${DIV_ID}`
    const parentPath = `default/company01/${CO_ID}`
    expect(displayPath(nodePath, new Map())).toBe('default/company01/division1')
    expect(displayPath(parentPath, new Map())).toBe('default/company01')
  })

  it('resolves each segment to its node name through the known map', () => {
    const known = new Map([
      [CO_ID, unit(CO_ID, 'Company One')],
      [DIV_ID, unit(DIV_ID, 'Division One')],
      [GW_ID, unit(GW_ID, 'Gateway One')],
    ])
    expect(displayPath(paired, known)).toBe('default/Company One/Division One/Gateway One')
  })

  it('renders the root path as the org id', () => {
    expect(displayPath('default', new Map())).toBe('default')
  })

  it('still renders a legacy all-id path sensibly, including the root', () => {
    const legacy = `acme/${ENG_ID}/${ML_ID}`
    // No names to resolve: fall back to the id segment rather than throw.
    expect(displayPath(legacy, new Map())).toBe(`acme/${ENG_ID}`)
    // A known id at the following index still yields a friendly name.
    expect(displayPath(legacy, new Map([[ML_ID, unit(ML_ID, 'MLOps')]]))).toBe('acme/MLOps')
  })
})
