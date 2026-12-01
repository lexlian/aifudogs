// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { UserManagement } from '../src/screens/UserManagement.tsx'
import type { Delegation, Session } from '../src/lib/api.ts'

/**
 * The User management screen: the delegation table, its org:write gates, the
 * shared scope-unit picker and the three mutation dialogs. Effective scope is
 * enforced by the server; these cases only prove the console's rendering,
 * gating and submitted input.
 */

const hoisted = vi.hoisted(() => ({
  delegations: [] as Delegation[],
  search: {} as Record<string, string | undefined>,
  navCalls: [] as Array<{
    readonly to: string
    readonly params: unknown
    readonly search: (previous: Record<string, string>) => Record<string, string>
  }>,
  createConsoleUser: vi.fn(),
  listDelegations: vi.fn(),
  listOrgUnits: vi.fn(),
  searchOrgUnits: vi.fn(),
  createDelegation: vi.fn(),
  deleteDelegation: vi.fn(),
  revokeConsoleUser: vi.fn(),
  queryAudit: vi.fn(),
}))

hoisted.listOrgUnits.mockImplementation(async () => [
  { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
  { id: 'u_eng', kind: 'department', name: 'Engineering', path: 'acme/eng' },
  { id: 'u_ml', kind: 'team', name: 'MLOps', path: 'acme/eng/ml' },
])

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    createConsoleUser: hoisted.createConsoleUser,
    listDelegations: hoisted.listDelegations,
    listOrgUnits: hoisted.listOrgUnits,
    searchOrgUnits: hoisted.searchOrgUnits,
    createDelegation: hoisted.createDelegation,
    deleteDelegation: hoisted.deleteDelegation,
    revokeConsoleUser: hoisted.revokeConsoleUser,
    queryAudit: hoisted.queryAudit,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => (args: {
      readonly to: string
      readonly params: unknown
      readonly search: (previous: Record<string, string>) => Record<string, string>
    }) => { hoisted.navCalls.push(args); return Promise.resolve() },
    useSearch: () => hoisted.search,
  }
})

beforeAll(() => {
  // jsdom has no crypto.randomUUID; the trail mints one view token per visit.
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { randomUUID: () => 'view_test' },
  })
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

const reader: Session = { ...admin, roles: [], capabilities: ['org:read'] }

/** An org-wide grant: the server stores no scope unit id. */
const orgWide: Delegation = {
  id: 'dlg_root', orgId: 'acme', principalId: 'u.root.admin', scopeUnitId: '', capability: 'admin',
}
/** A grant over a team unit of any kind. */
const scoped: Delegation = {
  id: 'dlg_ml', orgId: 'acme', principalId: 'u.jules.kim', scopeUnitId: 'u_ml', capability: 'operator',
}
/** A grant whose unit no longer exists: its id stays visible rather than widening. */
const stale: Delegation = {
  id: 'dlg_gone', orgId: 'acme', principalId: 'u.stale', scopeUnitId: 'u_gone', capability: 'viewer',
}

function renderScreen(session: Session = admin): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <UserManagement />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** Open the delegate dialog once the org root has loaded into its scope field. */
async function openDelegateDialog(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Delegate' }))
  await waitFor(() => expect((screen.getByLabelText('Scope unit') as HTMLInputElement).value).toBe('acme'))
}

beforeEach(() => {
  hoisted.delegations = []
  hoisted.search = {}
  hoisted.navCalls = []
  hoisted.listDelegations.mockImplementation(async () => hoisted.delegations)
  hoisted.searchOrgUnits.mockImplementation(async (query: string) => {
    const needle = query.trim().toLowerCase()
    const units = [
      { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
      { id: 'u_eng', kind: 'department', name: 'Engineering', path: 'acme/eng' },
      { id: 'u_ml', kind: 'team', name: 'MLOps', path: 'acme/eng/ml' },
    ].filter(unit => `${unit.name} ${unit.path}`.toLowerCase().includes(needle))
    return { units, total: units.length }
  })
  hoisted.queryAudit.mockResolvedValue({ entries: [], count: 0 })
  hoisted.createConsoleUser.mockImplementation(async (input: { userName: string; capability: 'admin' | 'operator' | 'viewer'; scopeUnitId?: string }) => ({
    user: { id: 'u_new', userName: input.userName, active: true },
    delegation: { id: 'dlg_new', orgId: 'acme', principalId: input.userName, scopeUnitId: input.scopeUnitId ?? '', capability: input.capability },
    token: 'sess_once',
    expiresAt: Date.now() + 900_000,
  }))
  hoisted.createDelegation.mockImplementation(async (input: Delegation) => input)
  hoisted.deleteDelegation.mockImplementation(async (id: string) => {
    hoisted.delegations = hoisted.delegations.filter(entry => entry.id !== id)
    return {
      deleted: true as const,
      delegationId: id,
      bundle: { generation: 'gen_2_test', version: 2 },
    }
  })
  hoisted.revokeConsoleUser.mockImplementation(async (principalId: string) => {
    hoisted.delegations = hoisted.delegations.map(entry => (
      entry.principalId === principalId ? { ...entry, principalStatus: 'revoked' as const } : entry
    ))
    return {
      orgId: 'acme',
      principalId,
      status: 'revoked',
      revokedAt: '2026-11-26T00:00:00.000Z',
      updatedBy: 'admin@acme',
      updatedAt: '2026-11-26T00:00:00.000Z',
    }
  })
})

describe('creating a console user', () => {
  it('gates Create user on org:write and scim:write', async () => {
    renderScreen(reader)
    const button = await screen.findByRole('button', { name: 'Create user' })
    expect(button.classList.contains('btn--primary')).toBe(true)
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.getAttribute('title')).toBe('needs org:write and scim:write')
  })

  it('creates the user with a role and shows the one-time token once', async () => {
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Create user' }))
    await waitFor(() => expect(screen.getByLabelText('Login name')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Login name'), { target: { value: 'u.jules.kim' } })
    fireEvent.change(screen.getByLabelText('Display name (optional)'), { target: { value: 'Jules Kim' } })
    fireEvent.change(screen.getByLabelText('Console role'), { target: { value: 'operator' } })
    const dialog = document.querySelector('dialog[open]')!
    const submit = within(dialog as HTMLElement).getByRole('button', { name: 'Create user' })
    fireEvent.click(submit)
    // TanStack appends its mutation context as a second mutationFn argument.
    await waitFor(() => expect(hoisted.createConsoleUser.mock.calls[0]?.[0]).toEqual({
      userName: 'u.jules.kim',
      displayName: 'Jules Kim',
      capability: 'operator',
    }))
    expect(await screen.findByRole('heading', { name: 'One-time sign-in token' })).toBeTruthy()
    expect((screen.getByLabelText('Sign-in token') as HTMLInputElement).value).toBe('sess_once')
    expect(screen.getByText('u.jules.kim')).toBeTruthy()
  })
})

describe('the User management screen', () => {


  it('names an empty state that says what a delegation does and does not do', async () => {
    renderScreen()
    expect(await screen.findByText('No delegated administrators')).toBeTruthy()
    expect(screen.getByText(/grants console authority over one org unit and everything beneath it/)).toBeTruthy()
    expect(screen.getAllByText(/does not gate the data plane/).length).toBeGreaterThan(0)
  })

  it('renders the table with resolved scope paths, an org-wide label and a stale id', async () => {
    hoisted.delegations = [orgWide, scoped, stale]
    renderScreen()
    expect(await screen.findByRole('columnheader', { name: 'Principal' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Role' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Scope' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Status' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Organization' })).toBeTruthy()
    expect(screen.getAllByText('active').length).toBeGreaterThan(0)
    expect(screen.getByText('u.root.admin')).toBeTruthy()
    expect(screen.getByText('u.jules.kim')).toBeTruthy()
    expect(screen.getByText('acme/eng/ml')).toBeTruthy()
    expect(screen.getByText('org-wide')).toBeTruthy()
    expect(screen.getByText('u_gone')).toBeTruthy()

    fireEvent.click(screen.getByRole('row', { name: 'Open details for the delegation to u.jules.kim' }))
    const drawer = await screen.findByRole('dialog', { name: 'Delegation — u.jules.kim' })
    expect(within(drawer).getByText('dlg_ml')).toBeTruthy()
    expect(within(drawer).getByText('acme/eng/ml')).toBeTruthy()
  })

  it('names org:write on the disabled Delegate, Revoke delegation and Revoke user controls', async () => {
    hoisted.delegations = [scoped]
    renderScreen(reader)
    const delegate = await screen.findByRole('button', { name: 'Delegate' })
    expect(delegate.hasAttribute('disabled')).toBe(true)
    expect(delegate.getAttribute('title')).toBe('needs org:write')
    for (const name of ['Revoke delegation', 'Revoke user']) {
      const revoke = await screen.findByRole('button', { name })
      expect(revoke.hasAttribute('disabled')).toBe(true)
      expect(revoke.getAttribute('title')).toBe('needs org:write')
    }
  })

  it('uses the shared unit picker for scope and submits a dlg_ delegation', async () => {
    renderScreen()
    await openDelegateDialog()
    fireEvent.change(screen.getByLabelText('Principal id'), { target: { value: 'u.jules.kim' } })
    fireEvent.change(screen.getByLabelText('Capability'), { target: { value: 'viewer' } })

    fireEvent.click(screen.getByRole('button', { name: 'Choose unit…' }))
    const searchUnits = await screen.findByRole('combobox', { name: 'Search units' })
    fireEvent.change(searchUnits, { target: { value: 'MLOps' } })
    // Scope the option query to the picker's listbox: the capability `<select>`
    // also contributes native options to a screen-wide role query.
    const listbox = await screen.findByRole('listbox')
    fireEvent.click(within(listbox).getByRole('option', { name: /MLOps/ }))
    await waitFor(() => expect((screen.getByLabelText('Scope unit') as HTMLInputElement).value).toBe('acme/eng/ml'))

    fireEvent.click(screen.getByRole('button', { name: 'Create delegation' }))
    await waitFor(() => expect(hoisted.createDelegation).toHaveBeenCalledTimes(1))
    const input = hoisted.createDelegation.mock.calls[0]![0]
    expect(input.id).toMatch(/^dlg_/)
    expect(input.principalId).toBe('u.jules.kim')
    expect(input.capability).toBe('viewer')
    expect(input.scopeUnitId).toBe('u_ml')
  })

  it('defaults the scope to the organization root when no unit is chosen', async () => {
    renderScreen()
    await openDelegateDialog()
    fireEvent.change(screen.getByLabelText('Principal id'), { target: { value: 'u.root' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create delegation' }))
    await waitFor(() => expect(hoisted.createDelegation).toHaveBeenCalledTimes(1))
    expect(hoisted.createDelegation.mock.calls[0]![0].scopeUnitId).toBeUndefined()
  })

  it('requires a typed confirmation naming principal and scope before revoking', async () => {
    hoisted.delegations = [scoped]
    renderScreen()
    const row = await screen.findByRole('row', { name: /u\.jules\.kim/ })
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke user' }))
    // The shared Dialog primitive gives every modal the same heading id, so
    // `aria-labelledby` resolves to the first modal on the page. Reach this
    // dialog through its own heading rather than its computed role name.
    const heading = await screen.findByRole('heading', { name: 'Revoke user' })
    const dialog = heading.closest('dialog')!
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(within(dialog).getByText(/u\.jules\.kim/)).toBeTruthy()
    expect(within(dialog).getByText('acme/eng/ml')).toBeTruthy()
    expect(within(dialog).getByText(/marked revoked, not deleted/)).toBeTruthy()
    expect(within(dialog).getByText(/Role assignments are/)).toBeTruthy()

    const confirm = within(dialog).getByLabelText('Type the principal id to confirm') as HTMLInputElement
    const submit = within(dialog).getByRole('button', { name: 'Revoke user' })
    expect(confirm.placeholder).toBe('Type the principal id to confirm')
    expect(confirm.value).toBe('')
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(confirm, { target: { value: 'wrong-principal' } })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(confirm, { target: { value: 'u.jules.kim' } })
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
    fireEvent.click(submit)
    await waitFor(() => expect(hoisted.revokeConsoleUser).toHaveBeenCalledWith('u.jules.kim'))
    expect(hoisted.deleteDelegation).not.toHaveBeenCalled()
    expect(await screen.findByText(/u\.jules\.kim revoked/)).toBeTruthy()
    const refreshedRow = await screen.findByRole('row', { name: /u\.jules\.kim/ })
    expect(within(refreshedRow).getByText('revoked')).toBeTruthy()
    expect(hoisted.delegations.map(entry => entry.id)).toContain('dlg_ml')
  })

  it('revokes only the named delegation after confirming its id and explains the policy/session effects', async () => {
    const otherScoped: Delegation = {
      ...scoped,
      id: 'dlg_other',
      scopeUnitId: 'u_eng',
      capability: 'viewer',
    }
    hoisted.delegations = [scoped, otherScoped, orgWide]
    renderScreen()
    const principalRows = await screen.findAllByRole('row', { name: /u\.jules\.kim/ })
    const row = principalRows.find(candidate => within(candidate).queryByText('acme/eng/ml') !== null)!
    const auditCalls = hoisted.queryAudit.mock.calls.length
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke delegation' }))
    const heading = await screen.findByRole('heading', { name: 'Revoke delegation' })
    const dialog = heading.closest('dialog')!
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(within(dialog).getByText('The user account and other delegations are unchanged')).toBeTruthy()
    expect(within(dialog).getByText(/u\.jules\.kim loses the operator role over acme\/eng\/ml/)).toBeTruthy()
    expect(within(dialog).getByText(/Live sessions for this principal end/)).toBeTruthy()
    expect(within(dialog).getByText(/signed policy bundle is recompiled and redistributed/)).toBeTruthy()
    expect(within(dialog).getByText('dlg_ml')).toBeTruthy()

    const confirm = within(dialog).getByLabelText('Type the delegation id to confirm') as HTMLInputElement
    const submit = within(dialog).getByRole('button', { name: 'Revoke delegation' })
    expect(confirm.placeholder).toBe('Type the delegation id to confirm')
    expect(confirm.value).toBe('')
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(confirm, { target: { value: 'u.jules.kim' } })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(confirm, { target: { value: 'dlg_ml' } })
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
    fireEvent.click(submit)

    await waitFor(() => expect(hoisted.deleteDelegation).toHaveBeenCalledWith('dlg_ml'))
    expect(hoisted.deleteDelegation).toHaveBeenCalledTimes(1)
    expect(hoisted.revokeConsoleUser).not.toHaveBeenCalled()
    expect(await screen.findByText('Delegation dlg_ml revoked — the policy bundle was recompiled and the principal\'s live sessions ended.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('acme/eng/ml')).toBeNull())
    const remaining = screen.getAllByRole('row', { name: /u\.jules\.kim/ })
    expect(remaining).toHaveLength(1)
    expect(within(remaining[0]!).getByText('viewer')).toBeTruthy()
    expect(within(remaining[0]!).getByText('acme/eng')).toBeTruthy()
    expect(hoisted.delegations.map(entry => entry.id)).toEqual(['dlg_other', 'dlg_root'])
    expect(screen.getByRole('row', { name: /u\.root\.admin/ })).toBeTruthy()
    await waitFor(() => expect(hoisted.queryAudit.mock.calls.length).toBeGreaterThan(auditCalls))
  })

  it('keeps a revoked principal visible and refuses to revoke it twice', async () => {
    hoisted.delegations = [{ ...scoped, principalStatus: 'revoked' }]
    renderScreen()
    const row = await screen.findByRole('row', { name: /u\.jules\.kim/ })
    expect(within(row).getByText('revoked')).toBeTruthy()
    const revoke = within(row).getByRole('button', { name: 'Revoke user' })
    expect(revoke.hasAttribute('disabled')).toBe(true)
    expect(revoke.getAttribute('title')).toBe('already revoked')
    expect(within(row).getByRole('button', { name: 'Revoke delegation' }).hasAttribute('disabled')).toBe(false)
  })

  it('filters by principal and scope from the q search carried in the URL', async () => {
    hoisted.delegations = [orgWide, scoped]
    hoisted.search = { q: 'eng' }
    renderScreen()
    expect(await screen.findByText('u.jules.kim')).toBeTruthy()
    expect(screen.queryByText('u.root.admin')).toBeNull()
  })

  it('filters by role from the status search carried in the URL', async () => {
    hoisted.delegations = [orgWide, scoped]
    hoisted.search = { status: 'operator' }
    renderScreen()
    expect(await screen.findByText('u.jules.kim')).toBeTruthy()
    expect(screen.queryByText('u.root.admin')).toBeNull()
  })

  it('writes the search and the role filter into the URL', async () => {
    renderScreen()
    const input = await screen.findByPlaceholderText('Search principal or scope')
    fireEvent.change(input, { target: { value: 'jules' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Role filter' }), { target: { value: 'viewer' } })
    expect(hoisted.navCalls).toHaveLength(2)
    expect(hoisted.navCalls[0]!.search({})).toMatchObject({ q: 'jules' })
    expect(hoisted.navCalls[1]!.search({})).toMatchObject({ status: 'viewer' })
  })

  it('shows the administrative trail beside the grants with its action column', async () => {
    hoisted.queryAudit.mockResolvedValueOnce({
      count: 1,
      entries: [{
        seq: 42, orgId: 'acme', requestId: 'req_1', actor: 'u.jules.kim',
        action: 'policy:write', target: 'registry', scope: 'acme',
        outcome: 'allow', at: '2026-11-20T10:00:00.000Z', payload: '{}',
      }],
    })
    renderScreen()
    expect(await screen.findByRole('region', { name: 'Administrative trail' })).toBeTruthy()
    expect(await screen.findByRole('columnheader', { name: 'Action' })).toBeTruthy()
    expect(screen.getByText('policy:write')).toBeTruthy()
    const rows = screen.getByRole('combobox', { name: 'Rows to return' }) as HTMLSelectElement
    expect(rows.value).toBe('10')
    expect([...rows.options].map(option => option.value)).toEqual(['10', '25', '50', '100'])
  })

  it('gates the moved trail on audit:read without hiding the grants', async () => {
    renderScreen(reader)
    expect(await screen.findByText('No delegated administrators')).toBeTruthy()
    expect(screen.getByText('The administrative trail is not available to your session')).toBeTruthy()
    expect(hoisted.queryAudit).not.toHaveBeenCalled()
  })

  it('writes trail filters into the User management URL', async () => {
    renderScreen()
    const actor = await screen.findByRole('searchbox', { name: 'Actor' })
    fireEvent.change(actor, { target: { value: 'jules' } })
    expect(hoisted.navCalls.at(-1)!.search({})).toMatchObject({ actor: 'jules' })
    expect(hoisted.navCalls.at(-1)!.params).toMatchObject({ screen: 'user-management' })
  })


  it('pages the delegation table at ten rows without a section footer', async () => {
    hoisted.delegations = Array.from({ length: 12 }, (_, index) => ({
      id: `dlg_${index}`, orgId: 'acme', principalId: `u.person.${index}`, scopeUnitId: '', capability: 'viewer' as const,
    }))
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Users & roles' })
    const table = await within(region).findByRole('table')
    expect(table.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(within(region).getByText('1 - 10 of 12')).toBeTruthy()
    expect(region.querySelector('.region__foot')).toBeNull()
    expect(within(region).queryByText('12 of 12 grants')).toBeNull()

    fireEvent.click(within(region).getByRole('button', { name: 'Next' }))
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(within(region).getByText('11 - 12 of 12')).toBeTruthy()
    expect((within(region).getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('pages the administrative trail at ten rows and still shows its status line', async () => {
    hoisted.queryAudit.mockResolvedValueOnce({
      count: 12,
      entries: Array.from({ length: 12 }, (_, index) => ({
        seq: index + 1, orgId: 'acme', requestId: `req_${index}`, actor: 'u.jules.kim',
        action: 'policy:write', target: 'registry', scope: 'acme',
        outcome: 'allow' as const, at: '2026-11-20T10:00:00.000Z', payload: '{}',
      })),
    })
    renderScreen()
    const region = await screen.findByRole('region', { name: 'Administrative trail' })
    const table = await within(region).findByRole('table')
    expect(table.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(within(region).getByText('1 - 10 of 12')).toBeTruthy()
    // The numbered pages sit between Previous and Next, and the current page is marked.
    expect(within(region).getByRole('button', { name: 'Page 1' }).getAttribute('aria-current')).toBe('page')
    expect(within(region).getByRole('button', { name: 'Previous' }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(within(region).getByRole('button', { name: 'Page 2' }))
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(within(region).getByText('11 - 12 of 12')).toBeTruthy()
    expect((within(region).getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(region).getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe('page')

    fireEvent.click(within(region).getByRole('button', { name: 'Page 1' }))
    expect(table.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(within(region).getByText('1 - 10 of 12')).toBeTruthy()
  })

  it('resolves audit names from the org units and uses neutral role chips', async () => {
    hoisted.delegations = [scoped]
    hoisted.queryAudit.mockResolvedValueOnce({
      count: 1,
      entries: [{
        seq: 7, orgId: 'acme', requestId: 'req_7', actor: 'u.jules.kim',
        action: 'org:write', target: 'u_ml', scope: 'acme/eng/ml',
        outcome: 'deny', at: '2026-11-20T10:00:00.000Z', payload: '{}',
      }],
    })
    renderScreen()
    const trail = await screen.findByRole('region', { name: 'Administrative trail' })
    expect(await within(trail).findByText('MLOps')).toBeTruthy()
    expect(within(trail).getByText('u.jules.kim')).toBeTruthy()
    expect(within(trail).getByText('1 - 1 of 1')).toBeTruthy()

    const delegation = await screen.findByRole('region', { name: 'Users & roles' })
    const row = within(delegation).getByRole('row', { name: 'Open details for the delegation to u.jules.kim' })
    expect(within(row).getByText('operator').closest('.chip')?.className).toContain('chip--mute')
  })

  it('keeps detail values plain: no monospaced names or ids in the drawer', async () => {
    hoisted.delegations = [scoped]
    renderScreen()
    fireEvent.click(await screen.findByRole('row', { name: 'Open details for the delegation to u.jules.kim' }))
    const drawer = await screen.findByRole('dialog', { name: 'Delegation — u.jules.kim' })
    const values = [...drawer.querySelectorAll('dd')]
    expect(values.length).toBe(5)
    expect(values.some(node => node.querySelector('.u-mono') !== null)).toBe(false)
    expect(values.map(node => node.textContent)).toEqual([
      'u.jules.kim', 'operator', 'acme/eng/ml', 'dlg_ml', 'acme',
    ])
  })
})
