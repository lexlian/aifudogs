// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { UnitPicker } from '../src/components/ui/UnitPicker.tsx'
import type { Session } from '../src/lib/api.ts'

/**
 * The shared unit chooser. It reads the org units through the keyword endpoint,
 * never before three characters, and returns the id plus a label assembled
 * from the unit's own name and path — never from its id.
 */

// Non-root ids are UUIDs; the path interleaves a mutable slug with each id.
const ENG_ID = '11111111-1111-4111-8111-111111111111'
const ML_ID = '33333333-3333-4333-8333-333333333333'
const ML_PATH = `acme/engineering/${ENG_ID}/mlops/${ML_ID}`
// Operator-facing display drops the UUID segments: root + mutable slugs.
const ML_DISPLAY = 'acme/engineering/mlops'

const UNITS = [
  { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
  { id: ENG_ID, kind: 'department', name: 'Engineering', path: `acme/engineering/${ENG_ID}` },
  { id: ML_ID, kind: 'team', name: 'MLOps', path: ML_PATH },
]

const hoisted = vi.hoisted(() => ({
  searchOrgUnits: vi.fn(),
  onPick: vi.fn(),
  onClose: vi.fn(),
}))

function searchImpl(query: string): Promise<{ units: typeof UNITS; total: number }> {
  const needle = query.trim().toLowerCase()
  const units = UNITS.filter(unit => `${unit.name} ${unit.path}`.toLowerCase().includes(needle))
  return Promise.resolve({ units, total: units.length })
}
hoisted.searchOrgUnits.mockImplementation(searchImpl)

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return { ...actual, searchOrgUnits: hoisted.searchOrgUnits }
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  hoisted.searchOrgUnits.mockImplementation(searchImpl)
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

function renderPicker(capabilities: readonly string[] = ['*']): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={{ ...session, capabilities }}>
        <UnitPicker open onPick={hoisted.onPick} onClose={hoisted.onClose} />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

describe('the shared unit picker', () => {
  it('shows no results and no request until three characters are typed', async () => {
    renderPicker()
    const search = await screen.findByRole('combobox', { name: 'Search units' })
    fireEvent.change(search, { target: { value: 'm' } })
    expect(await screen.findByText('Type at least 3 characters to search')).toBeDefined()
    fireEvent.change(search, { target: { value: 'ml' } })
    expect(screen.queryByRole('option')).toBeNull()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(hoisted.searchOrgUnits).not.toHaveBeenCalled()
  })

  it('matches name and path only, then returns the id with a name-first label', async () => {
    renderPicker()
    const search = await screen.findByRole('combobox', { name: 'Search units' })
    fireEvent.change(search, { target: { value: 'department' } })
    await screen.findByText('No unit matches that search')
    expect(hoisted.searchOrgUnits).toHaveBeenCalledWith('department', expect.objectContaining({ limit: 20 }))

    fireEvent.change(search, { target: { value: 'MLOps' } })
    const options = await screen.findAllByRole('option')
    expect(options).toHaveLength(1)
    // Name first, mutable path second; the raw UUID is never a rendered value.
    const spans = [...options[0]!.querySelectorAll('span')].map(span => span.textContent)
    expect(spans).toEqual(['MLOps', ML_DISPLAY])
    expect(spans).not.toContain(ML_ID)
    expect(spans.join(' ')).not.toContain(ENG_ID)
    fireEvent.click(options[0]!)
    expect(hoisted.onPick).toHaveBeenCalledWith({ id: ML_ID, label: `MLOps · ${ML_DISPLAY}` })
    expect(hoisted.onClose).toHaveBeenCalled()
  })

  it('moves the highlight with arrow keys and selects with Enter', async () => {
    renderPicker()
    const search = await screen.findByRole('combobox', { name: 'Search units' })
    fireEvent.change(search, { target: { value: 'acme' } })
    await screen.findAllByRole('option')

    fireEvent.keyDown(search, { key: 'End' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(hoisted.onPick).toHaveBeenCalledWith({ id: ML_ID, label: `MLOps · ${ML_DISPLAY}` })

    fireEvent.keyDown(search, { key: 'Home' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(hoisted.onPick).toHaveBeenLastCalledWith({ id: 'org', label: 'acme' })
  })

  it('caps a large result page and names how many matches were omitted', async () => {
    hoisted.searchOrgUnits.mockImplementation(async () => ({
      units: Array.from({ length: 20 }, (_, index) => ({
        id: `uuid-${index}`, kind: 'team', name: `Team ${index}`, path: `acme/team/team-${index}`,
      })),
      total: 27,
    }))
    renderPicker()
    const search = await screen.findByRole('combobox', { name: 'Search units' })
    fireEvent.change(search, { target: { value: 'team' } })
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(20))
    expect(screen.getByText('showing first 20 of 27')).toBeDefined()
  })

  it('names a missing capability instead of showing an empty chooser', async () => {
    renderPicker([])
    expect(await screen.findByText('Organization units are not available to your session')).toBeDefined()
    expect(screen.getByText('needs org:read')).toBeDefined()
    expect(hoisted.searchOrgUnits).not.toHaveBeenCalled()
  })
})
