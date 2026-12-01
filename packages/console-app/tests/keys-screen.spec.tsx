// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Keys } from '../src/screens/Keys.tsx'
import { DIRECT_PAIR_GRANT_NOTE, VIRTUAL_MODEL_LIVE_NOTE } from '../src/lib/entitlement.ts'
import { createTranslate } from '../src/lib/translate.ts'
import type { KeyRecord, Session } from '../src/lib/api.ts'

/**
 * The Keys screen's entitlement work.
 *
 * What matters: the issue dialog shows the two grants separately, sends exactly
 * the selected lists, the effective view is live, an empty selection is refused
 * before submit, and the table shows direct models and virtual models in their
 * own columns.
 */

const hoisted = vi.hoisted(() => ({
  keys: [] as KeyRecord[],
  catalog: {
    generatedAt: '2026-11-14T10:00:00.000Z',
    models: [
      { id: 'gpt-4o', capabilities: ['chat'], targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }] },
      { id: 'embed-small', capabilities: ['embedding'], targets: [{ provider: 'openai' }] },
    ],
    rateCard: null,
  },
  virtualModels: {
    virtualModels: [
      {
        id: 'v_chat',
        models: [{ model: 'gpt-4o', providers: ['azure-us', 'azure-eu'] }],
        upstreamRouting: { strategy: 'disabled' },
        disabled: false,
        maxAttempts: 2,
        referencingKeys: 1,
      },
    ],
  },
  budgetTags: [
    { orgId: 'acme', id: 'bt_prod', name: 'Production', createdAt: '2026-11-01T00:00:00.000Z' },
    { orgId: 'acme', id: 'bt_mlops', name: 'MLOps', createdAt: '2026-11-01T00:00:00.000Z' },
  ],
  search: {} as Record<string, string>,
  listKeys: vi.fn(),
  listOrgUnits: vi.fn(),
  getCatalog: vi.fn(),
  listVirtualModels: vi.fn(),
  getBudgets: vi.fn(),
  issueKey: vi.fn(),
}))

hoisted.listOrgUnits.mockImplementation(async () => [
  { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
])
hoisted.getCatalog.mockImplementation(async () => hoisted.catalog)
hoisted.listVirtualModels.mockImplementation(async () => hoisted.virtualModels)
hoisted.getBudgets.mockImplementation(async () => ({
  version: 1,
  tags: hoisted.budgetTags,
  limits: [],
  rateLimits: [],
  exceptions: [],
  units: [],
}))
hoisted.issueKey.mockImplementation(async () => ({
  plaintext: 'sk-gw-test',
  record: {
    id: 'key_new',
    name: 'chat staging',
    role: 'developer',
    environment: 'live',
    principalId: 'svc:chat',
    principalType: 'service_account',
    orgId: 'acme',
    roles: [],
    disabled: false,
    createdAt: '2026-11-14T00:00:00.000Z',
    updatedAt: '2026-11-14T00:00:00.000Z',
  },
}))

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
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    // Model the URL search params so the explicit Search button and paging
    // can be exercised: setSearch passes an updater to navigate().
    useNavigate: () => (options: { search?: unknown }) => {
      if (typeof options?.search === 'function') {
        hoisted.search = (options.search as (previous: Record<string, string>) => Record<string, string>)(hoisted.search)
      }
      return Promise.resolve()
    },
    useSearch: () => hoisted.search,
  }
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

beforeEach(() => {
  hoisted.keys = []
  hoisted.search = {}
  hoisted.listKeys.mockImplementation(async () => hoisted.keys)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

/** Render the screen inside the providers the shell supplies. */
function renderScreen(): void {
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

/** Open the issue dialog and give it a name. */
async function openIssueDialog(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Issue key' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'chat staging' } })
}

/** Submit the issue dialog's own button (the header carries the same label). */
function submitIssue(): void {
  const submits = screen.getAllByRole('button', { name: 'Issue key' })
  fireEvent.click(submits[submits.length - 1]!)
}

describe('the keys screen', () => {
  it('names the screen in its section and issues from the section action', async () => {
    renderScreen()
    const region = await screen.findByRole('region', { name: 'API Keys' })
    // The screen's name is the hidden level-1 heading; the page header does
    // not repeat the name.
    expect(within(region).getByRole('heading', { level: 2, name: 'API Keys' })).toBeDefined()
    expect(screen.getByRole('heading', { level: 1, name: 'API Keys' }).className).toBe('visually-hidden')
    expect(document.querySelector('.pagehead__title')).toBeNull()
    const issue = within(region).getByRole('button', { name: 'Issue key' })
    fireEvent.click(issue)
    expect(await screen.findByRole('dialog', { name: 'Issue a key' })).toBeDefined()
  })
})

describe('the issue dialog', () => {
  it('shows the two grants separately, with the note that a direct pair is not a virtual-model grant', async () => {
    renderScreen()
    await openIssueDialog()

    expect(screen.getByRole('group', { name: 'Virtual models' })).toBeDefined()
    expect(screen.getByRole('group', { name: 'Direct model addresses' })).toBeDefined()
    expect(screen.getByText(createTranslate('en')(DIRECT_PAIR_GRANT_NOTE))).toBeDefined()
    expect(screen.getByText(createTranslate('en')(VIRTUAL_MODEL_LIVE_NOTE))).toBeDefined()
  })

  it('sends a direct pair as a model grant and no virtual-model ref', async () => {
    renderScreen()
    await openIssueDialog()

    fireEvent.click(screen.getByLabelText('azure-us/gpt-4o'))
    fireEvent.click(screen.getByLabelText('chat:complete'))

    // The pair is callable, but the VM address is not granted.
    expect(await screen.findByText(/none — a direct pair does not grant one/)).toBeDefined()

    submitIssue()
    await waitFor(() => expect(hoisted.issueKey).toHaveBeenCalled())
    const payload = hoisted.issueKey.mock.calls[0]?.[0]
    expect(payload).toMatchObject({ models: ['azure-us/gpt-4o'], operations: ['chat:complete'] })
    expect(payload).not.toHaveProperty('virtualModels')
    expect(payload).not.toHaveProperty('groups')
  })

  it('sends a virtual-model ref as a VM grant and no direct pair', async () => {
    renderScreen()
    await openIssueDialog()

    fireEvent.click(screen.getByLabelText('v_chat'))
    fireEvent.click(screen.getByLabelText('chat:complete'))

    const addresses = await screen.findByText(/virtual-model addresses:/)
    expect(addresses.parentElement?.textContent).toContain('v_chat')

    submitIssue()
    await waitFor(() => expect(hoisted.issueKey).toHaveBeenCalled())
    const payload = hoisted.issueKey.mock.calls[0]?.[0]
    expect(payload).toMatchObject({ virtualModels: ['v_chat'], operations: ['chat:complete'] })
    expect(payload).not.toHaveProperty('models')
    expect(payload).not.toHaveProperty('groups')
  })

  it('previews the effective entitlement live and sends both selected lists', async () => {
    renderScreen()
    await openIssueDialog()

    fireEvent.click(screen.getByLabelText('v_chat'))
    fireEvent.click(screen.getByLabelText('azure-us/gpt-4o'))
    fireEvent.click(screen.getByLabelText('chat:complete'))
    fireEvent.click(screen.getByLabelText(/bt_prod/))

    // The virtual model expands to its provider order; the direct ref names a
    // pair the virtual model already carries, so it appears once (the ceiling,
    // Q10).
    expect(await screen.findByText('azure-us/gpt-4o, azure-eu/gpt-4o')).toBeDefined()

    submitIssue()

    await waitFor(() => expect(hoisted.issueKey).toHaveBeenCalled())
    expect(hoisted.issueKey.mock.calls[0]?.[0]).toEqual({
      name: 'chat staging',
      environment: 'live',
      models: ['azure-us/gpt-4o'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
      budgetTags: ['bt_prod'],
      path: 'acme',
      orgUnitId: 'org',
    })
  })

  it('refuses a selection that resolves to no model before submitting', async () => {
    renderScreen()
    await openIssueDialog()
    fireEvent.click(screen.getByLabelText('openai/embed-small'))
    fireEvent.click(screen.getByLabelText('chat:complete'))

    expect(await screen.findByText(/This selection resolves to zero models/)).toBeDefined()
    const submits = screen.getAllByRole('button', { name: 'Issue key' })
    expect(submits[submits.length - 1]!.hasAttribute('disabled')).toBe(true)
    expect(hoisted.issueKey).not.toHaveBeenCalled()
  })

  it('refuses a selection with no operation before submitting', async () => {
    renderScreen()
    await openIssueDialog()
    fireEvent.click(screen.getByLabelText('v_chat'))

    expect(await screen.findByText(/No operation granted/)).toBeDefined()
    const submits = screen.getAllByRole('button', { name: 'Issue key' })
    expect(submits[submits.length - 1]!.hasAttribute('disabled')).toBe(true)
  })


  it('keeps All beside a gateway-owned operation it does not imply', async () => {
    renderScreen()
    await openIssueDialog()
    fireEvent.click(screen.getByLabelText('v_chat'))
    fireEvent.click(screen.getByLabelText(/^All/))
    // `All` covers the model operations and discovery; the server refuses a
    // grant that names one of them too.
    expect((screen.getByLabelText('chat:complete') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('models:list') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('files:read'))

    const submits = screen.getAllByRole('button', { name: 'Issue key' })
    expect(submits[submits.length - 1]!.hasAttribute('disabled')).toBe(false)
    fireEvent.click(submits[submits.length - 1]!)
    await waitFor(() => expect(hoisted.issueKey).toHaveBeenCalled())
    expect(hoisted.issueKey.mock.calls[0]?.[0]).toMatchObject({ operations: ['All', 'files:read'] })
  })

  it('shows a model-supported operation as covered while All is on', async () => {
    renderScreen()
    await openIssueDialog()
    fireEvent.click(screen.getByLabelText('v_chat'))
    fireEvent.click(screen.getByLabelText(/^All/))
    expect(screen.getAllByText('covered by All').length).toBeGreaterThan(0)
    // The gateway-owned families are never implied: they stay selectable.
    expect((screen.getByLabelText('files:write') as HTMLInputElement).disabled).toBe(false)
  })
})

describe('the key table', () => {
  it('shows direct models and virtual models in their own columns', async () => {
    hoisted.keys = [
      {
        id: 'key_multi',
        name: 'multi-tag',
        state: 'drafted',
        environment: 'live',
        principalId: 'svc:multi',
        principalType: 'service_account',
        orgId: 'acme',
        models: ['azure-us/gpt-4o'],
        virtualModels: ['v_chat'],
        operations: ['chat:complete'],
        budgetTags: ['bt_prod', 'bt_mlops'],
        budgetTagId: 'bt_prod',
        disabled: false,
        createdAt: '2026-11-14T00:00:00.000Z',
        updatedAt: '2026-11-14T00:00:00.000Z',
      },
      {
        id: 'key_legacy',
        name: 'legacy-tag',
        state: 'active',
        environment: 'live',
        principalId: 'svc:legacy',
        principalType: 'service_account',
        orgId: 'acme',
        budgetTagId: 'bt_legacy',
        disabled: false,
        createdAt: '2026-11-14T00:00:00.000Z',
        updatedAt: '2026-11-14T00:00:00.000Z',
      },
    ]
    renderScreen()

    const table = within(await screen.findByRole('table'))
    // The two grants are separate columns, not one folded cell.
    expect(table.getByRole('columnheader', { name: 'Direct models' })).toBeDefined()
    expect(table.getByRole('columnheader', { name: 'Virtual models' })).toBeDefined()
    expect(table.getByRole('columnheader', { name: 'Operations' })).toBeDefined()
    // Publication state is its own column: a saved-but-unpublished key is not
    // presented as active just because its record exists.
    const stateHeader = table.getByRole('columnheader', { name: 'Bundle state' })
    expect(stateHeader).toBeDefined()
    // Bundle state sorts like every other data column, and stays immediately
    // before the actions column.
    expect(within(stateHeader).getByRole('button', { name: /Sort by Bundle state/ })).toBeDefined()
    fireEvent.click(within(stateHeader).getByRole('button'))
    expect(stateHeader.getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(within(stateHeader).getByRole('button'))
    expect(stateHeader.getAttribute('aria-sort')).toBe('descending')
    expect(screen.getByRole('table').querySelectorAll('tbody tr')[0]?.textContent).toContain('multi-tag')
    // Row details is an icon button: the arrow is decorative, and the
    // accessible name comes from the key it opens.
    const detail = screen.getByRole('button', { name: 'Open details for multi-tag (key_multi)' })
    expect(detail.className).toBe('iconbtn')
    expect(detail.querySelector('svg')).not.toBeNull()
    expect(detail.textContent).toBe('')
    const headerCells = screen.getByRole('table').querySelectorAll('thead th')
    expect(headerCells[headerCells.length - 2]?.textContent).toBe('Bundle state')
    expect(table.getByText('drafted')).toBeDefined()
    expect(table.queryByRole('columnheader', { name: 'Principal' })).toBeNull()
    expect(table.getByText('azure-us/gpt-4o (1)')).toBeDefined()
    expect(table.getAllByText('v_chat').length).toBeGreaterThan(0)
    expect(table.getByText('Production')).toBeDefined()
    expect(table.getByText('MLOps')).toBeDefined()
    expect(table.queryByText('bt_prod')).toBeNull()
    expect(table.queryByText('bt_mlops')).toBeNull()
    // A legacy row still shows its singular tag, read through the alias. A
    // short unresolved id stays readable instead of being hidden.
    expect(table.getByText('bt_legacy')).toBeDefined()
    // The second key has no model and no operation: it fails closed.
    expect(table.getByText('fails closed — grant is not current')).toBeDefined()
    expect(table.getByText(/open this key to review its grant/)).toBeDefined()
  })

  it('labels a live key enabled and keeps revoked as its own status', async () => {
    hoisted.search = { status: 'all' }
    const base = {
      environment: 'live',
      principalId: 'svc:status',
      principalType: 'service_account',
      orgId: 'acme',
      operations: ['chat:complete'],
      createdAt: '2026-11-14T00:00:00.000Z',
      updatedAt: '2026-11-14T00:00:00.000Z',
    }
    hoisted.keys = [
      { ...base, id: 'key_on', name: 'live key', disabled: false },
      { ...base, id: 'key_off', name: 'retired key', disabled: true },
    ]
    renderScreen()

    const table = within(await screen.findByRole('table'))
    const live = table.getByText('key_on').closest('tr')!
    const retired = table.getByText('key_off').closest('tr')!
    // The ordinary key state is "enabled"; revocation stays a distinct word.
    expect(within(live).getByText('enabled')).toBeDefined()
    expect(within(retired).getByText('revoked')).toBeDefined()
    expect(within(live).queryByText('active')).toBeNull()
  })

  it('reads a legacy key record through the `groups` alias without a second grant', async () => {
    hoisted.keys = [
      {
        id: 'key_v2',
        name: 'v2 row',
        environment: 'live',
        principalId: 'svc:v2',
        principalType: 'service_account',
        orgId: 'acme',
        groups: ['v_chat'],
        operations: ['chat:complete'],
        disabled: false,
        createdAt: '2026-11-14T00:00:00.000Z',
        updatedAt: '2026-11-14T00:00:00.000Z',
      },
    ]
    renderScreen()

    const table = within(await screen.findByRole('table'))
    expect(table.getAllByText('v_chat').length).toBeGreaterThan(0)
    // The alias is a read fallback, not a direct model ref.
    expect(table.queryByText('azure-us/gpt-4o')).toBeNull()
  })

  it('names the page API Keys and drops the credential note from key details', async () => {
    hoisted.keys = [{
      id: 'key_detail', name: 'detail', environment: 'live', principalId: 'svc:detail',
      principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }]
    renderScreen()
    expect((await screen.findAllByText('API Keys')).length).toBeGreaterThan(0)
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for detail (key_detail)' }))
    expect(await screen.findByText('The plaintext is not retrievable')).toBeTruthy()
    expect(screen.queryByText('This key is a data-plane credential')).toBeNull()
    expect(screen.queryByText(/carries no console role/)).toBeNull()
  })

  it('resolves named tags in key details and shortens a missing tag id', async () => {
    const missingTag = '827a0497-7f11-42eb-a33b-17e7bff1292b'
    hoisted.keys = [{
      id: 'key_tags', name: 'tagged key', environment: 'live', principalId: 'svc:tags',
      principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'],
      budgetTags: ['bt_prod', missingTag], disabled: false,
      createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }]
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for tagged key (key_tags)' }))
    const drawer = await screen.findByRole('dialog', { name: 'tagged key' })

    expect(await within(drawer).findByText('Production')).toBeTruthy()
    expect(within(drawer).getByText('827a0497…')).toBeTruthy()
    expect(within(drawer).queryByText('bt_prod')).toBeNull()
    expect(within(drawer).queryByText(missingTag)).toBeNull()
  })

  it('keeps revoke confirmation deliberate with a generic placeholder', async () => {
    hoisted.keys = [{
      id: 'key_confirm', name: 'confirm key', environment: 'live', principalId: 'svc:confirm',
      principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }]
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for confirm key (key_confirm)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('dialog', { name: 'Revoke key' })
    const confirmation = within(dialog).getByLabelText('Type the key id to confirm') as HTMLInputElement
    const revoke = within(dialog).getByRole('button', { name: 'Revoke' }) as HTMLButtonElement

    expect(confirmation.placeholder).toBe('Type the key id to confirm')
    expect(confirmation.value).toBe('')
    expect(within(dialog).getByText('key_confirm')).toBeTruthy()
    expect(revoke.disabled).toBe(true)
    fireEvent.change(confirmation, { target: { value: 'wrong-key' } })
    expect(revoke.disabled).toBe(true)
    fireEvent.change(confirmation, { target: { value: '' } })
    expect(revoke.disabled).toBe(true)
    fireEvent.change(confirmation, { target: { value: 'key_confirm' } })
    expect(revoke.disabled).toBe(false)
  })

  it('filters only when Search is clicked, not while typing', async () => {
    hoisted.keys = [
      { id: 'key_alpha', name: 'alpha', environment: 'live', principalId: 'svc:alpha', principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'], disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z' },
      { id: 'key_beta', name: 'beta', environment: 'live', principalId: 'svc:beta', principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'], disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z' },
    ]
    renderScreen()
    expect(await screen.findByRole('table')).toBeTruthy()
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2)

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'alpha' } })
    // A draft keystroke must not filter the list.
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /Search/ }))
    expect(hoisted.search.q).toBe('alpha')
    expect(hoisted.search.offset).toBe('0')
    // Re-render with the applied URL state to check what the operator sees.
    cleanup()
    renderScreen()
    await screen.findByRole('table')
    expect(document.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(within(document.querySelector('tbody')!).getByText('alpha')).toBeTruthy()
    expect(within(document.querySelector('tbody')!).queryByText('beta')).toBeNull()
  })

  it('pages the applied result ten records at a time', async () => {
    hoisted.keys = Array.from({ length: 12 }, (_, index) => ({
      id: `key_${index}`, name: `key-${index}`, environment: 'live', principalId: `svc:${index}`,
      principalType: 'service_account' as const, orgId: 'acme', operations: ['chat:complete'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }))
    renderScreen()
    expect(await screen.findByRole('table')).toBeTruthy()
    expect(document.querySelectorAll('tbody tr')).toHaveLength(10)
    // The shared pager: range, numbered pages, Previous/Next.
    expect(screen.getByText('1 - 10 of 12')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Page 2' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(hoisted.search.offset).toBe('10')
    cleanup()
    hoisted.search = { offset: '10' }
    renderScreen()
    await screen.findByRole('table')
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /Previous/ }))
    expect(hoisted.search.offset).toBe('0')
  })

  it('keeps the pager row when the result fits on one page', async () => {
    hoisted.keys = [{
      id: 'key_only', name: 'only-key', environment: 'live', principalId: 'svc:only',
      principalType: 'service_account' as const, orgId: 'acme', operations: ['chat:complete'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }]
    renderScreen()
    expect(await screen.findByRole('table')).toBeTruthy()
    expect(document.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(screen.getByText('1 - 1 of 1')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('opens the key table with a count-free prompt and no section footer', async () => {
    hoisted.keys = [{
      id: 'key_prompt', name: 'prompt-key', environment: 'live', principalId: 'svc:prompt',
      principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }]
    renderScreen()
    await screen.findByRole('table')
    const prompt = screen.getByText('The plaintext is shown once at issue; spend is attributed by budget tag.')
    expect(prompt.className).toContain('table-prompt')
    expect(screen.queryByText('1 issued')).toBeNull()
    expect(document.querySelector('.region__foot')).toBeNull()
  })

  it('shows only the first direct model and its count in the Direct models cell', async () => {
    hoisted.keys = [{
      id: 'key_models', name: 'models', environment: 'live', principalId: 'svc:models',
      principalType: 'service_account', orgId: 'acme', operations: ['chat:complete'],
      models: ['omlx/demo-sft2', 'omlx/gemma-4', 'omlx/deepseek', 'omlx/minimax'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    }]
    renderScreen()
    const table = within(await screen.findByRole('table'))
    expect(table.getByText('omlx/demo-sft2 (4)')).toBeTruthy()
    expect(table.queryByText('omlx/gemma-4')).toBeNull()
  })



  it('sorts every data column by clicking its header icon, toggling asc/desc', async () => {
    const key = (name: string) => ({
      id: `key_${name}`, name, environment: 'live', principalId: `svc:${name}`,
      principalType: 'service_account' as const, orgId: 'acme', operations: ['chat:complete'],
      disabled: false, createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z',
    })
    hoisted.keys = [key('charlie'), key('alpha'), key('bravo')]
    renderScreen()
    await screen.findByRole('table')

    const names = () => [...document.querySelectorAll('tbody tr')]
      .map(row => row.querySelectorAll('td')[1]?.textContent)
    // Name ascending on first paint, without an operator click.
    expect(names()).toEqual(['alpha', 'bravo', 'charlie'])
    expect(screen.getByRole('button', { name: 'Sort by Name (descending)' }).className).toContain('sortbtn--active')

    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name (descending)' }))
    expect(names()).toEqual(['charlie', 'bravo', 'alpha'])
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name (ascending)' }))
    expect(names()).toEqual(['alpha', 'bravo', 'charlie'])

    for (const label of ['Key id', 'Direct models', 'Virtual models', 'Operations', 'Budget tags', 'Status', 'Created']) {
      expect(screen.getByRole('button', { name: `Sort by ${label} (ascending)` })).toBeTruthy()
    }
  })
})
