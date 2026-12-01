// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Keys } from '../src/screens/Keys.tsx'
import type { KeyRecord, Session } from '../src/lib/api.ts'

/**
 * The Keys screen's failure and authority edges.
 *
 * The issue dialog's validation is covered beside it; these cases are the
 * other half: an empty store, a revoked row, a session that may read but not
 * mutate, and a control-plane refusal for each of the three mutations. A
 * refusal is a toast and a dialog that stays open — never a silent close.
 */

const hoisted = vi.hoisted(() => ({
  keys: [] as KeyRecord[],
  catalog: {
    generatedAt: '2026-11-15T10:00:00.000Z',
    models: [{ id: 'gpt-4o', capabilities: ['chat'], targets: [{ provider: 'azure-us' }] }],
    rateCard: null,
  },
  virtualModels: {
    virtualModels: [
      {
        id: 'v_chat',
        models: [{ model: 'gpt-4o', providers: ['azure-us'] }],
        upstreamRouting: { strategy: 'disabled' },
        disabled: false,
        maxAttempts: 2,
        referencingKeys: 1,
      },
    ],
  },
  listKeys: vi.fn(),
  listOrgUnits: vi.fn(),
  getCatalog: vi.fn(),
  listVirtualModels: vi.fn(),
  getBudgets: vi.fn(),
  issueKey: vi.fn(),
  rotateKey: vi.fn(),
  revokeKey: vi.fn(),
}))

hoisted.listOrgUnits.mockImplementation(async () => [
  { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
])
hoisted.getCatalog.mockImplementation(async () => hoisted.catalog)
hoisted.listVirtualModels.mockImplementation(async () => hoisted.virtualModels)
hoisted.getBudgets.mockImplementation(async () => ({
  version: 1,
  tags: [],
  limits: [],
  rateLimits: [],
  exceptions: [],
  units: [],
}))
hoisted.issueKey.mockImplementation(async () => { throw new Error('the control plane refused the issue') })
hoisted.rotateKey.mockImplementation(async () => { throw new Error('the key is revoked and cannot rotate') })
hoisted.revokeKey.mockImplementation(async () => { throw new Error('the key is already gone') })

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    listKeys: hoisted.listKeys,
    listOrgUnits: hoisted.listOrgUnits,
    getCatalog: hoisted.getCatalog,
    listVirtualModels: hoisted.listVirtualModels,
    getBudgets: hoisted.getBudgets,
    issueKey: hoisted.issueKey,
    rotateKey: hoisted.rotateKey,
    revokeKey: hoisted.revokeKey,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => () => Promise.resolve(),
    // `status=all` so a revoked row is rendered beside the active ones.
    useSearch: () => ({ status: 'all' }),
  }
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

beforeEach(() => {
  hoisted.keys = []
  hoisted.listKeys.mockImplementation(async () => hoisted.keys)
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

const reader: Session = { ...admin, roles: [], capabilities: ['key:read'] }

const key: KeyRecord = {
  id: 'key_1',
  name: 'chat staging',
  environment: 'live',
  principalId: 'svc:chat',
  principalType: 'service_account',
  orgId: 'acme',
  virtualModels: ['v_chat'],
  operations: ['chat:complete'],
  disabled: false,
  createdAt: '2026-11-14T00:00:00.000Z',
  updatedAt: '2026-11-14T00:00:00.000Z',
}

function renderScreen(session: Session = admin): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <Keys />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** Open the issue dialog with a valid virtual-model + operation selection. */
async function openValidIssueDialog(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Issue key' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'chat staging' } })
  fireEvent.click(screen.getByLabelText('v_chat'))
  fireEvent.click(screen.getByLabelText('chat:complete'))
}

describe('the Keys screen at its edges', () => {
  it('names an empty store instead of drawing an empty table', async () => {
    renderScreen()
    expect(await screen.findByText('No key has been issued yet')).toBeTruthy()
  })

  it('marks a revoked key and keeps it in the table', async () => {
    hoisted.keys = [{ ...key, disabled: true }]
    renderScreen()
    expect(await screen.findByText('revoked')).toBeTruthy()
    expect(screen.getByText('chat staging')).toBeTruthy()
  })

  it('disables every mutation for a read-only session, and says which capability is missing', async () => {
    hoisted.keys = [key]
    renderScreen(reader)
    const issue = await screen.findByRole('button', { name: 'Issue key' })
    expect(issue.hasAttribute('disabled')).toBe(true)
    expect(issue.getAttribute('title')).toBe('needs key:issue')

    fireEvent.click(await screen.findByRole('button', { name: 'Open details for chat staging (key_1)' }))
    const rotate = await screen.findByRole('button', { name: 'Rotate' })
    const revoke = screen.getByRole('button', { name: 'Revoke' })
    expect(rotate.hasAttribute('disabled')).toBe(true)
    expect(revoke.hasAttribute('disabled')).toBe(true)
    expect(rotate.getAttribute('title')).toBe('needs key:rotate')
    expect(revoke.getAttribute('title')).toBe('needs key:revoke')
  })

  it('surfaces an issue refusal as a toast and leaves the dialog open', async () => {
    renderScreen()
    await openValidIssueDialog()
    const submits = screen.getAllByRole('button', { name: 'Issue key' })
    fireEvent.click(submits[submits.length - 1]!)

    expect(await screen.findByText('the control plane refused the issue')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('surfaces a rotate refusal as a toast and leaves the dialog open', async () => {
    hoisted.keys = [key]
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for chat staging (key_1)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }))

    expect(await screen.findByText('the key is revoked and cannot rotate')).toBeTruthy()
    expect(screen.getByText('Rotate key')).toBeTruthy()
  })

  it('surfaces a revoke refusal as a toast and stays behind the typed confirmation', async () => {
    hoisted.keys = [key]
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for chat staging (key_1)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))

    const confirm = await screen.findByLabelText('Type the key id to confirm')
    // The confirmation is a boundary of its own: nothing is sent until it matches.
    expect(screen.getByRole('button', { name: 'Revoke' }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(confirm, { target: { value: key.id } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke' }).hasAttribute('disabled')).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))

    expect(await screen.findByText('the key is already gone')).toBeTruthy()
    expect(screen.getByText('Revoke key')).toBeTruthy()
  })
})
