// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { VirtualModelsPanel } from '../src/components/registry/VirtualModelsPanel.tsx'
import { ApiError } from '../src/lib/api.ts'
import type { VirtualModelDetail, VirtualModelSummary, Session } from '../src/lib/api.ts'

/**
 * The Virtual models panel.
 *
 * The properties: the list names the ordered providers, the strategy and the
 * blast radius; the detail renders before/after per key; an edit that would
 * empty a key or a referenced virtual model disables Save with the reason; a
 * refusal from the API is surfaced rather than swallowed; a referenced virtual
 * model has no delete; and the strategy picker sends the chosen strategy.
 */

const detail = (overrides: Partial<VirtualModelDetail> = {}): VirtualModelDetail => ({
  id: 'v_chat',
  models: [
    { model: 'chat-model', providers: ['p1', 'p2'] },
    { model: 'embed-model', providers: ['p1'] },
  ],
  upstreamRouting: { strategy: 'disabled' },
  disabled: false,
  maxAttempts: 2,
  impact: {
    referencingKeys: 1,
    keys: [{ keyId: 'key_1', pairsSize: 3, operationsSize: 1, droppedDirectRefs: [] }],
    emptyModels: [],
    emptyOperations: [],
  },
  keys: [{
    keyId: 'key_1',
    models: [],
    virtualModels: ['v_chat'],
    operations: ['chat:complete'],
    pairsAfter: ['p1/chat-model', 'p2/chat-model', 'p1/embed-model'],
    operationsAfter: ['chat:complete'],
    droppedDirectRefs: [],
  }],
  ...overrides,
})

const hoisted = vi.hoisted(() => ({
  listVirtualModels: vi.fn(),
  getVirtualModel: vi.fn(),
  getCatalog: vi.fn(),
  getRegistryBundle: vi.fn(),
  getSettings: vi.fn(),
  createVirtualModel: vi.fn(),
  updateVirtualModel: vi.fn(),
  deleteVirtualModel: vi.fn(),
}))

const virtualModels = {
  virtualModels: [{
    id: 'v_chat',
    state: 'active',
    models: [
      { model: 'chat-model', providers: ['p1', 'p2'] },
      { model: 'embed-model', providers: ['p1'] },
    ],
    upstreamRouting: { strategy: 'round_robin' },
    disabled: false,
    maxAttempts: 2,
    referencingKeys: 1,
  }],
}

hoisted.listVirtualModels.mockImplementation(async () => virtualModels)
hoisted.getVirtualModel.mockImplementation(async () => detail())
hoisted.getRegistryBundle.mockImplementation(async () => ({ generation: 1 }))
hoisted.getSettings.mockImplementation(async () => ({ maxAttempts: 3 }))
hoisted.getCatalog.mockImplementation(async () => ({
  generatedAt: '2026-11-14T10:00:00.000Z',
  models: [
    { id: 'chat-model', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] },
    { id: 'embed-model', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
    { id: 'vision-model', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
    { id: 'rerank-model', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
  ],
  rateCard: null,
}))
hoisted.updateVirtualModel.mockImplementation(async () => ({
  accepted: true,
  generation: 8,
  virtualModel: { id: 'v_chat', models: [], disabled: false },
  impact: { referencingKeys: 1, keys: [], emptyModels: [], emptyOperations: [] },
}))
hoisted.deleteVirtualModel.mockImplementation(async () => ({
  accepted: true,
  generation: 9,
  deleted: true,
  id: 'v_chat',
  impact: { referencingKeys: 0, keys: [], emptyModels: [], emptyOperations: [] },
}))
hoisted.createVirtualModel.mockImplementation(async () => ({
  accepted: true,
  generation: 10,
  virtualModel: { id: 'v_new', models: [{ model: 'chat-model' }], disabled: false },
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    listVirtualModels: hoisted.listVirtualModels,
    getVirtualModel: hoisted.getVirtualModel,
    getCatalog: hoisted.getCatalog,
    getRegistryBundle: hoisted.getRegistryBundle,
    getSettings: hoisted.getSettings,
    createVirtualModel: hoisted.createVirtualModel,
    updateVirtualModel: hoisted.updateVirtualModel,
    deleteVirtualModel: hoisted.deleteVirtualModel,
  }
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

beforeEach(() => {
  hoisted.getVirtualModel.mockImplementation(async () => detail())
  hoisted.getRegistryBundle.mockImplementation(async () => ({ generation: 1 }))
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

/** The shipped console stylesheet, for the disabled-primary hover contract. */
const consoleCssPath = [
  resolve(process.cwd(), 'packages/console-app/src/styles/console.css'),
  resolve(process.cwd(), 'src/styles/console.css'),
].find(existsSync)!
const consoleCss = readFileSync(consoleCssPath, 'utf8')

/** Render the panel with an explicit capability set, for write-gate checks. */
function renderPanelWithCapabilities(capabilities: readonly string[]): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={{ ...session, capabilities: [...capabilities] }}>
        <ToastProvider>
          <VirtualModelsPanel />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** Render the panel inside the providers the shell supplies. */
function renderPanel(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <VirtualModelsPanel />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** A list-row fixture; overrides vary the sort keys without touching the detail. */
function summary(id: string, overrides: Partial<VirtualModelSummary> = {}): VirtualModelSummary {
  return {
    id,
    models: [{ model: `${id}-model`, providers: ['p1'] }],
    upstreamRouting: { strategy: 'disabled' },
    disabled: false,
    maxAttempts: 2,
    referencingKeys: 0,
    ...overrides,
  }
}

/** Temporarily replace the listed virtual models; the returned fn restores the default. */
function withVirtualModels(list: readonly VirtualModelSummary[]): () => void {
  const original = hoisted.listVirtualModels.getMockImplementation()
  hoisted.listVirtualModels.mockImplementation(async () => ({ virtualModels: list }))
  return () => hoisted.listVirtualModels.mockImplementation(original ?? (async () => virtualModels))
}

/** Open the virtual model's drawer from the list. */
async function openVirtualModel(): Promise<void> {
  const buttons = await screen.findAllByRole('button', { name: 'v_chat' })
  fireEvent.click(buttons[0]!)
  await screen.findByText(/Impact on referencing keys/)
}

describe('the virtual-models panel', () => {
  it('lists the first member with its count, the strategy and the referencing-key count', async () => {
    renderPanel()
    expect(await screen.findByText('chat-model (2)')).toBeDefined()
    expect(screen.getAllByText(/round_robin/).length).toBeGreaterThan(0)
    expect(screen.getAllByText('1').length).toBeGreaterThan(0)
  })

  it('aligns Status, Bundle state and Referencing keys with their row values', async () => {
    const restore = withVirtualModels([
      summary('v_enabled', { state: 'active', referencingKeys: 7 }),
      summary('v_disabled', { state: 'drafted', disabled: true, referencingKeys: 3 }),
    ])
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      const headers = await within(region).findAllByRole('columnheader')
      expect(headers.slice(4, 7).map(header => header.textContent))
        .toEqual(['Status', 'Bundle state', 'Referencing keys'])

      const enabled = within(region).getByText('v_enabled').closest('tr')!
      const disabled = within(region).getByText('v_disabled').closest('tr')!
      expect(within(enabled).getAllByRole('cell').slice(4, 7).map(cell => cell.textContent))
        .toEqual(['enabled', 'active', '7'])
      expect(within(disabled).getAllByRole('cell').slice(4, 7).map(cell => cell.textContent))
        .toEqual(['disabled', 'drafted', '3'])
    } finally {
      restore()
    }
  })

  it('renders the impact before and after with Save enabled', async () => {
    renderPanel()
    await openVirtualModel()

    // Before: the two chat pairs and the embedding pair. The row is rendered in
    // the table as the joined pair list.
    expect((await screen.findAllByText('p1/chat-model, p2/chat-model, p1/embed-model')).length).toBe(2)
    expect(screen.getByText('key_1')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false)
    const dialog = screen.getByRole('dialog', { name: 'Edit virtual model - v_chat' })
    expect(within(dialog).getByRole('button', { name: 'Disable' })).toBeDefined()
  })

  it('disables Save when the edit would empty a key', async () => {
    // An edit that drops the only chat-capable model leaves the referencing key
    // with an embedding pair but no operation it can perform.
    hoisted.getVirtualModel.mockImplementationOnce(async () => detail({
      models: [{ model: 'embed-model', providers: ['p1'] }],
    }))
    renderPanel()
    await openVirtualModel()

    expect(await screen.findByText(/Save is disabled: this edit would empty a key/)).toBeDefined()
    expect(screen.getByText(/empty_key_operations/)).toBeDefined()
    expect(screen.getByText(/No operation from the virtual model/)).toBeDefined()
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
  })

  it('surfaces an API refusal to empty a referenced virtual model', async () => {
    hoisted.updateVirtualModel.mockRejectedValueOnce(new ApiError(
      400,
      'invalid_request',
      'the virtual model "v_chat" cannot be emptied while 1 key references it',
      { code: 'virtual_model_requires_members', id: 'v_chat' },
    ))
    renderPanel()
    await openVirtualModel()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('The write was refused — virtual_model_requires_members')).toBeDefined()
    expect(screen.getByText('the virtual model "v_chat" cannot be emptied while 1 key references it')).toBeDefined()
    expect(screen.getByText(/cannot be emptied\. Disable it instead/)).toBeDefined()
  })

  it('does not offer delete while a key references the virtual model', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).toBeNull()
    // No placeholder label in the footer: the one notice at the top carries
    // the count, the refusal rule and the emergency stop.
    expect(within(dialog).queryByText('referenced — Disable instead of delete')).toBeNull()
    expect(within(dialog).queryByText('Save refuses; Disable is the stop')).toBeNull()
    expect(within(dialog).getByText('Notice')).toBeDefined()
    expect(within(dialog).getByText('Impact on referencing keys: (1)')).toBeDefined()
    expect(within(dialog).getByText(/An edit that would empty a referencing key is refused/)).toBeDefined()
    expect(within(dialog).getByText(/Disable is the emergency stop: it keeps the keys/)).toBeDefined()
    expect(within(dialog).getByText(/403 virtual_model_disabled/)).toBeDefined()
  })

  it('offers delete only when the virtual model is unreferenced', async () => {
    hoisted.getVirtualModel.mockImplementation(async () => detail({
      impact: { referencingKeys: 0, keys: [], emptyModels: [], emptyOperations: [] },
      keys: [],
    }))
    renderPanel()
    await openVirtualModel()
    const remove = await screen.findByRole('button', { name: 'Delete' })
    fireEvent.click(remove)
    await waitFor(() => expect(hoisted.deleteVirtualModel).toHaveBeenCalledWith('v_chat'))
  })

  it('names the root-only refusal for a delegated admin', async () => {
    hoisted.updateVirtualModel.mockRejectedValueOnce(new ApiError(403, 'virtual_model_requires_org_root', 'a virtual-model edit needs registry:write at the organization root'))
    renderPanel()
    await openVirtualModel()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A virtual-model edit needs registry:write at the organization root')).toBeDefined()
  })

  it('gates the create affordance on registry:write, not policy:write', async () => {
    renderPanelWithCapabilities(['registry:write'])
    const launch = await screen.findByRole('button', { name: 'Create virtual model' })
    expect(launch.hasAttribute('disabled')).toBe(false)

    fireEvent.click(launch)
    const dialog = await screen.findByRole('dialog', { name: 'Create a virtual model' })
    await fillCreate(dialog, 'v_new')
    const create = within(dialog).getByRole('button', { name: 'Create' })
    expect(create.hasAttribute('disabled')).toBe(false)
    expect(create.getAttribute('title')).toContain('signed generation')
  })

  it('refuses create with policy:write alone and names registry:write', async () => {
    renderPanelWithCapabilities(['policy:write'])
    const launch = await screen.findByRole('button', { name: 'Create virtual model' })
    expect(launch.hasAttribute('disabled')).toBe(true)
    expect(launch.getAttribute('title')).toContain('needs registry:write')
  })

  it('gates the edit affordances on registry:write too', async () => {
    renderPanelWithCapabilities(['registry:write'])
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    expect(within(dialog).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false)
  })


  it('disables Create and names the missing signer when publishing is not configured', async () => {
    hoisted.getRegistryBundle.mockRejectedValueOnce(new ApiError(
      501,
      'not_configured',
      'registry publishing is not configured with an Ed25519 signer',
    ))
    renderPanel()

    expect(await screen.findByText('Registry publishing is not configured')).toBeDefined()
    expect(screen.getByText(/controlPlane\.registry\.signingKey/)).toBeDefined()

    const launch = screen.getByRole('button', { name: 'Create virtual model' })
    expect(launch.hasAttribute('disabled')).toBe(true)
    expect(launch.getAttribute('title')).toContain('controlPlane.registry.signingKey')
  })

  it('pages the virtual-model list at ten named rows', async () => {
    const original = hoisted.listVirtualModels.getMockImplementation()
    hoisted.listVirtualModels.mockImplementation(async () => ({
      virtualModels: Array.from({ length: 12 }, (_, index) => ({
        id: `v_${String(index).padStart(2, '0')}`,
        models: [{ model: 'chat-model', providers: ['p1'] }],
        disabled: false,
        maxAttempts: 2,
        referencingKeys: 0,
      })),
    }))
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      await waitFor(() => expect(within(region).getAllByRole('row').length).toBe(11))
      expect(within(region).getByText('1 - 10 of 12')).toBeDefined()
      const button = within(region).getByRole('button', { name: 'v_00' })
      expect(button.classList.contains('u-mono')).toBe(false)
      fireEvent.click(within(region).getByRole('button', { name: 'Next' }))
      expect(within(region).getByText('11 - 12 of 12')).toBeDefined()
      expect(within(region).getByRole('button', { name: 'v_10' })).toBeDefined()
    } finally {
      hoisted.listVirtualModels.mockImplementation(original ?? (async () => virtualModels))
    }
  })


  it('keeps the pager row when the list fits on one page', async () => {
    renderPanel()
    const region = await screen.findByRole('region', { name: 'Virtual models' })
    await waitFor(() => expect(within(region).getAllByRole('row').length).toBe(2))
    expect(within(region).getByText('1 - 1 of 1')).toBeDefined()
    expect((within(region).getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(region).getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the edited model in the title and merges the id line into the callout', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    expect(within(dialog).queryByText('Virtual model · v_chat')).toBeNull()
    const title = within(dialog).getByText('Notice')
    expect(title.classList.contains('callout__title')).toBe(true)
    // The child title is lifted into the icon/title row, not left in the body.
    expect(title.parentElement?.classList.contains('callout__head')).toBe(true)
    expect(within(dialog).getByText('Impact on referencing keys: (1)')).toBeDefined()
    expect(title.parentElement?.querySelector('svg')).not.toBeNull()
    expect(title.closest('.callout')?.querySelector('.callout__body')?.textContent).toContain('An edit that would empty a referencing key')
  })

  it('marks the title saved after a successful Save and clears it when a field changes', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    const savedDialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat · saved' })
    expect(savedDialog).toBe(dialog)
    expect(within(dialog).getByText('Edit virtual model - v_chat · saved')).toBeDefined()

    fireEvent.change(within(dialog).getByLabelText('Upstream routing'), { target: { value: 'round_robin' } })
    expect(screen.getByRole('dialog', { name: 'Edit virtual model - v_chat' })).toBe(dialog)
    expect(within(dialog).queryByText(/· saved/)).toBeNull()
  })


  it('sorts by virtual model name ascending on first paint and toggles on header click', async () => {
    const restore = withVirtualModels([
      summary('v_zulu', { models: [{ model: 'z-model' }] }),
      summary('v_alpha', { models: [{ model: 'a-model', providers: ['p1', 'p2', 'p3'] }] }),
      summary('v_mike', { models: [{ model: 'm-model' }] }),
    ])
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      await waitFor(() => expect(within(region).getAllByRole('row').length).toBe(4))
      const ids = (): (string | null)[] => within(region)
        .getAllByRole('button', { name: /^v_(zulu|alpha|mike)$/ })
        .map(button => button.textContent)

      expect(ids()).toEqual(['v_alpha', 'v_mike', 'v_zulu'])
      const headers = within(region).getAllByRole('columnheader')
      expect(headers[0]!.getAttribute('aria-sort')).toBe('ascending')
      expect(headers[1]!.getAttribute('aria-sort')).toBe('none')
      expect(within(headers[0]!).getByRole('button', { name: 'Sort by Virtual model (descending)' })).toBeDefined()

      fireEvent.click(within(headers[0]!).getByRole('button'))
      expect(ids()).toEqual(['v_zulu', 'v_mike', 'v_alpha'])
      expect(headers[0]!.getAttribute('aria-sort')).toBe('descending')

      fireEvent.click(within(headers[1]!).getByRole('button'))
      expect(headers[0]!.getAttribute('aria-sort')).toBe('none')
      expect(headers[1]!.getAttribute('aria-sort')).toBe('ascending')
    } finally {
      restore()
    }
  })

  it('exposes every named header as a sort control over the full list', async () => {
    const restore = withVirtualModels([
      summary('v_heavy', { referencingKeys: 9, maxAttempts: 10, disabled: true }),
      summary('v_light', { referencingKeys: 0, maxAttempts: 1 }),
    ])
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      const headers = await within(region).findAllByRole('columnheader')
      expect(headers.slice(0, 7).every(header => header.querySelector('button.sortbtn') !== null)).toBe(true)
      expect(headers.slice(0, 7).every(header => header.hasAttribute('aria-sort'))).toBe(true)
      expect(headers[3]!.classList.contains('num')).toBe(true)
      expect(headers[6]!.classList.contains('num')).toBe(true)

      fireEvent.click(within(headers[6]!).getByRole('button'))
      expect(within(region).getAllByRole('button', { name: /^v_(heavy|light)$/ }).map(button => button.textContent))
        .toEqual(['v_light', 'v_heavy'])
      fireEvent.click(within(headers[3]!).getByRole('button'))
      expect(within(region).getAllByRole('button', { name: /^v_(heavy|light)$/ }).map(button => button.textContent))
        .toEqual(['v_light', 'v_heavy'])
    } finally {
      restore()
    }
  })

  it('names the Member models column and shows only the first member with its count', async () => {
    const restore = withVirtualModels([summary('v_chat', {
      models: [
        { model: 'gpt-4o', providers: ['p1'] },
        { model: 'claude', providers: ['p2'] },
        { model: 'gemini', providers: ['p3'] },
      ],
    })])
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      const header = await within(region).findByRole('columnheader', { name: /Member models/ })
      expect(header.textContent).toContain('Member models')
      expect(within(region).queryByText('Member models · provider order')).toBeNull()
      expect(within(region).getByText('gpt-4o (3)')).toBeDefined()
      expect(within(region).queryByText(/p1 → p2/)).toBeNull()
    } finally {
      restore()
    }
  })


  it('opens the editor from the row Edit button and shows the intro prompt', async () => {
    renderPanel()
    const region = await screen.findByRole('region', { name: 'Virtual models' })
    const prompt = within(region).getByText('A virtual model is the only address that selects among its member models.')
    expect(prompt.className).toContain('table-prompt')
    // The old footer (an address/namespace line plus a count) is gone.
    expect(screen.queryByText(/an address, never a namespace/)).toBeNull()
    expect(screen.queryByText(/virtual model\(s\)/)).toBeNull()

    const editButton = await within(region).findByRole('button', { name: 'Edit v_chat' })
    expect(editButton.className).toContain('iconbtn')
    expect(editButton.querySelector('svg')).not.toBeNull()
    const disableButton = await within(region).findByRole('button', { name: 'Disable v_chat' })
    expect(disableButton.className).toContain('iconbtn')
    expect(disableButton.querySelector('svg')).not.toBeNull()
    fireEvent.click(editButton)
    expect(await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })).toBeDefined()
  })

  it('disables a virtual model from the row action and toasts success', async () => {
    renderPanel()
    const region = await screen.findByRole('region', { name: 'Virtual models' })
    fireEvent.click(await within(region).findByRole('button', { name: 'Disable v_chat' }))

    await waitFor(() => expect(hoisted.updateVirtualModel).toHaveBeenCalledWith('v_chat', { disabled: true }))
    expect(await screen.findByText('Virtual model v_chat disabled')).toBeDefined()
  })

  it('offers Enable on a disabled row and re-enables it in one signed write', async () => {
    const restore = withVirtualModels([summary('v_chat', { disabled: true })])
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      // The row's action follows the state: a disabled model is not offered
      // "Disable" again.
      expect(within(region).queryByRole('button', { name: 'Disable v_chat' })).toBeNull()
      fireEvent.click(await within(region).findByRole('button', { name: 'Enable v_chat' }))

      await waitFor(() => expect(hoisted.updateVirtualModel).toHaveBeenCalledWith('v_chat', { disabled: false }))
      expect(await screen.findByText('Virtual model v_chat enabled')).toBeDefined()
    } finally {
      restore()
    }
  })

  it('toasts a visible failure when the row enable is refused', async () => {
    const restore = withVirtualModels([summary('v_chat', { disabled: true })])
    hoisted.updateVirtualModel.mockRejectedValueOnce(new Error('registry signer offline'))
    try {
      renderPanel()
      const region = await screen.findByRole('region', { name: 'Virtual models' })
      fireEvent.click(await within(region).findByRole('button', { name: 'Enable v_chat' }))

      expect(await screen.findByText('Could not enable v_chat: registry signer offline')).toBeDefined()
    } finally {
      restore()
    }
  })

  it('toasts a visible failure when the row disable is refused', async () => {
    hoisted.updateVirtualModel.mockRejectedValueOnce(new Error('registry signer offline'))
    renderPanel()
    const region = await screen.findByRole('region', { name: 'Virtual models' })
    fireEvent.click(await within(region).findByRole('button', { name: 'Disable v_chat' }))

    expect(await screen.findByText('Could not disable v_chat: registry signer offline')).toBeDefined()
  })

  it('renders member models with model actions in Actions and provider controls beside each tag', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    const table = within(dialog).getAllByRole('table')
      .find(candidate => within(candidate).queryByRole('columnheader', { name: 'Provider order' }) !== null)!
    expect(table).toBeDefined()
    expect(within(table).getByRole('columnheader', { name: 'Model' })).toBeDefined()
    expect(within(table).getByRole('columnheader', { name: 'Provider order' })).toBeDefined()
    expect(within(table).getByRole('columnheader', { name: 'Actions' })).toBeDefined()
    expect(within(table).getByText('chat-model')).toBeDefined()
    expect(within(table).queryByRole('button', { name: 'Remove entry' })).toBeNull()

    const orderGroup = within(table).getByRole('group', { name: 'Provider order for chat-model' })
    const order = (): (string | null)[] => within(orderGroup).getAllByText(/^p[12]$/).map(tag => tag.textContent)
    expect(order()).toEqual(['p1', 'p2'])
    expect(within(orderGroup).getAllByRole('button').length).toBeGreaterThan(0)

    // The Actions cell is the three member-model controls; provider controls
    // live beside their tag and disappear once a chain has one provider.
    const actions = within(table).getByRole('group', { name: 'Member model actions for chat-model' })
    expect(actions.closest('td')?.className).toContain('actions')
    expect(within(actions).getAllByRole('button').length).toBe(3)
    expect(within(actions).queryByRole('button', { name: /in chat-model/ })).toBeNull()

    const earlier = within(table).getByRole('button', { name: 'Move p1 earlier in chat-model' })
    expect(earlier.hasAttribute('disabled')).toBe(true)
    expect(within(table).getByRole('button', { name: 'Move p2 later in chat-model' }).hasAttribute('disabled')).toBe(true)
    expect(within(table).getByRole('group', { name: 'Actions for p1 in chat-model' })).toBeDefined()
    expect(within(table).getByRole('group', { name: 'Actions for p2 in chat-model' })).toBeDefined()

    fireEvent.click(within(table).getByRole('button', { name: 'Move p1 later in chat-model' }))
    expect(order()).toEqual(['p2', 'p1'])
    fireEvent.click(within(table).getByRole('button', { name: 'Remove p2 from chat-model' }))
    expect(order()).toEqual(['p1'])
    expect(within(table).queryByRole('group', { name: 'Actions for p1 in chat-model' })).toBeNull()
    expect(within(table).queryByRole('button', { name: 'Remove p1 from chat-model' })).toBeNull()
    fireEvent.change(within(table).getByRole('combobox', { name: 'Add a provider to chat-model' }), { target: { value: 'p2' } })
    expect(order()).toEqual(['p1', 'p2'])
  })

  it('reorders and removes member models with the row ↑ / ↓ / × actions', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    const table = within(dialog).getAllByRole('table')
      .find(candidate => within(candidate).queryByRole('columnheader', { name: 'Provider order' }) !== null)!
    const order = (): string[] => within(table)
      .getAllByRole('group', { name: /^Member model actions for / })
      .map(group => group.getAttribute('aria-label')!.replace('Member model actions for ', ''))

    expect(order()).toEqual(['chat-model', 'embed-model'])
    expect(within(table).getByRole('button', { name: 'Move chat-model up' }).hasAttribute('disabled')).toBe(true)
    expect(within(table).getByRole('button', { name: 'Move embed-model down' }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(within(table).getByRole('button', { name: 'Move chat-model down' }))
    expect(order()).toEqual(['embed-model', 'chat-model'])
    fireEvent.click(within(table).getByRole('button', { name: 'Move chat-model up' }))
    expect(order()).toEqual(['chat-model', 'embed-model'])

    // The reordered model list is the one published; with routing disabled the
    // first model is the one every call takes.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(hoisted.updateVirtualModel).toHaveBeenCalledWith('v_chat', expect.objectContaining({
      models: expect.arrayContaining([{ model: 'chat-model', providers: ['p1', 'p2'] }]),
    })))
    const published = hoisted.updateVirtualModel.mock.calls.at(-1)?.[1] as { models: readonly { model: string }[] }
    expect(published.models.map(entry => entry.model)).toEqual(['chat-model', 'embed-model'])

    fireEvent.click(within(table).getByRole('button', { name: 'Remove embed-model from this virtual model' }))
    expect(order()).toEqual(['chat-model'])
    expect(within(table).getByRole('button', { name: 'Move chat-model up' }).hasAttribute('disabled')).toBe(true)
    expect(within(table).getByRole('button', { name: 'Move chat-model down' }).hasAttribute('disabled')).toBe(true)
    expect(within(table).getByRole('button', { name: 'Remove chat-model from this virtual model' }).hasAttribute('disabled')).toBe(true)
  })

  it('composes provider ↑ / ↓ / × clicks against the current order', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    const table = within(dialog).getAllByRole('table')
      .find(candidate => within(candidate).queryByRole('columnheader', { name: 'Provider order' }) !== null)!
    const group = (): HTMLElement => within(table).getByRole('group', { name: 'Provider order for chat-model' })
    const order = (): (string | null)[] => within(group()).getAllByText(/^p[12]$/).map(tag => tag.textContent)

    expect(order()).toEqual(['p1', 'p2'])
    expect(within(table).getByRole('button', { name: 'Move p1 earlier in chat-model' }).hasAttribute('disabled')).toBe(true)
    expect(within(table).getByRole('button', { name: 'Move p2 later in chat-model' }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(within(table).getByRole('button', { name: 'Move p2 earlier in chat-model' }))
    await waitFor(() => expect(order()).toEqual(['p2', 'p1']))
    fireEvent.click(within(table).getByRole('button', { name: 'Move p2 later in chat-model' }))
    await waitFor(() => expect(order()).toEqual(['p1', 'p2']))

    fireEvent.click(within(table).getByRole('button', { name: 'Remove p1 from chat-model' }))
    await waitFor(() => expect(order()).toEqual(['p2']))
    expect(within(table).queryByRole('group', { name: 'Actions for p1 in chat-model' })).toBeNull()
    expect(within(table).queryByRole('button', { name: 'Remove p2 from chat-model' })).toBeNull()

    fireEvent.change(within(table).getByRole('combobox', { name: 'Add a provider to chat-model' }), { target: { value: 'p1' } })
    await waitFor(() => expect(order()).toEqual(['p2', 'p1']))
  })

  it('makes each provider action an actionable icon button with a title and a live order change', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    const table = within(dialog).getAllByRole('table')
      .find(candidate => within(candidate).queryByRole('columnheader', { name: 'Provider order' }) !== null)!
    const group = (): HTMLElement => within(table).getByRole('group', { name: 'Provider order for chat-model' })
    const order = (): (string | null)[] => within(group()).getAllByText(/^p[12]$/).map(tag => tag.textContent)

    const later = within(table).getByRole('button', { name: 'Move p1 later in chat-model' })
    expect(later.classList.contains('iconbtn')).toBe(true)
    expect(later.getAttribute('title')).toBe('Move p1 later')
    expect(later.querySelector('svg')).not.toBeNull()
    fireEvent.click(later)
    await waitFor(() => expect(order()).toEqual(['p2', 'p1']))

    const earlier = within(table).getByRole('button', { name: 'Move p1 earlier in chat-model' })
    expect(earlier.classList.contains('iconbtn')).toBe(true)
    expect(earlier.getAttribute('title')).toBe('Move p1 earlier')
    fireEvent.click(earlier)
    await waitFor(() => expect(order()).toEqual(['p1', 'p2']))

    const remove = within(table).getByRole('button', { name: 'Remove p2 from chat-model' })
    expect(remove.classList.contains('iconbtn')).toBe(true)
    expect(remove.getAttribute('title')).toBe('Remove p2')
    fireEvent.click(remove)
    await waitFor(() => expect(order()).toEqual(['p1']))

    // A one-provider chain has nothing to reorder or remove, so it shows no
    // provider icons; the model-level controls stay in the Actions column.
    expect(within(table).queryByRole('button', { name: 'Move p1 earlier in chat-model' })).toBeNull()
    expect(within(table).queryByRole('button', { name: 'Move p1 later in chat-model' })).toBeNull()
    expect(within(table).queryByRole('button', { name: 'Remove p1 from chat-model' })).toBeNull()
    expect(within(table).getByRole('group', { name: 'Member model actions for chat-model' })).toBeDefined()
  })


  it('stages models from a live search and commits the chips as member entries', async () => {
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    const search = within(dialog).getByLabelText('Search models to add')
    const options = (): (string | null)[] => {
      const list = within(dialog).queryByRole('listbox')
      return list === null ? [] : within(list).getAllByRole('option').map(option => option.textContent)
    }
    expect(within(dialog).queryByRole('listbox')).toBeNull()

    fireEvent.change(search, { target: { value: 'vision' } })
    expect(options()).toEqual(['vision-model'])
    fireEvent.change(search, { target: { value: 'nothing-matches' } })
    expect(within(dialog).queryByRole('listbox')).toBeNull()

    fireEvent.change(search, { target: { value: 'model' } })
    // Already-published members are not on offer again.
    expect(options()).toEqual(['vision-model', 'rerank-model'])
    fireEvent.click(within(dialog).getByRole('option', { name: 'vision-model' }))
    fireEvent.change(search, { target: { value: 'rerank' } })
    fireEvent.click(within(dialog).getByRole('option', { name: 'rerank-model' }))

    const selected = within(dialog).getByRole('group', { name: 'Selected models' })
    expect(within(selected).getAllByRole('button', { name: /from selection$/ }).length).toBe(2)
    fireEvent.click(within(selected).getByRole('button', { name: 'Remove vision-model from selection' }))
    expect(within(selected).queryByText('vision-model')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Add model entry' }).hasAttribute('disabled')).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
    const table = within(dialog).getAllByRole('table')
      .find(candidate => within(candidate).queryByRole('columnheader', { name: 'Provider order' }) !== null)!
    expect(within(table).getByText('rerank-model')).toBeDefined()
    expect(within(dialog).queryByRole('group', { name: 'Selected models' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Add model entry' }).hasAttribute('disabled')).toBe(true)
  })


  it('prefills the edit cap from settings when the published model has none', async () => {
    hoisted.getSettings.mockResolvedValueOnce({ maxAttempts: 7 })
    hoisted.getVirtualModel.mockResolvedValueOnce(detail({ maxAttempts: undefined }))
    renderPanel()
    await openVirtualModel()
    const dialog = await screen.findByRole('dialog', { name: 'Edit virtual model - v_chat' })
    const input = within(dialog).getByLabelText('maxAttempts') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('7'))
  })
})

/** Open the create dialog and return the dialog element the fields live in. */
async function openCreate(): Promise<HTMLElement> {
  const launch = await screen.findByRole('button', { name: 'Create virtual model' })
  fireEvent.click(launch)
  return screen.findByRole('dialog', { name: 'Create a virtual model' })
}

/** Type a name into a picker and click its live result. */
function pickModel(dialog: HTMLElement, searchLabel: string, name: string): void {
  fireEvent.change(within(dialog).getByLabelText(searchLabel), { target: { value: name } })
  fireEvent.click(within(dialog).getByRole('option', { name }))
}

/** Fill the create dialog with an id and one model entry. */
async function fillCreate(dialog: HTMLElement, id: string): Promise<void> {
  fireEvent.change(within(dialog).getByLabelText('Virtual model id'), { target: { value: id } })
  pickModel(dialog, 'Search models for the new virtual model', 'chat-model')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
}

describe('the create-virtual-model dialog', () => {
  it('names the missing field in the disabled Create title until the draft is valid', async () => {
    renderPanel()
    const dialog = await openCreate()
    const create = (): HTMLElement => within(dialog).getByRole('button', { name: 'Create' })

    // Hover is the only place an operator can see why a disabled affordance is
    // off; the title must name the field, not fall back to a generic string.
    expect(create().hasAttribute('disabled')).toBe(true)
    expect(create().getAttribute('title')).toBe('a virtual model needs an id')

    fireEvent.change(within(dialog).getByLabelText('Virtual model id'), { target: { value: 'v_new' } })
    expect(create().hasAttribute('disabled')).toBe(true)
    expect(create().getAttribute('title')).toBe('a virtual model needs at least one model entry')

    pickModel(dialog, 'Search models for the new virtual model', 'chat-model')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
    expect(create().hasAttribute('disabled')).toBe(false)
    expect(create().getAttribute('title')).toContain('signed generation')
  })

  it('validates the id grammar and the membership before it submits', async () => {
    renderPanel()
    const dialog = await openCreate()
    const submit = (): HTMLElement => within(dialog).getByRole('button', { name: 'Create' })

    // Nothing typed yet: the affordance is disabled rather than failing on send.
    expect(submit().hasAttribute('disabled')).toBe(true)

    // A slash is not part of the id grammar: the refusal is a field error, and
    // no request is made.
    fireEvent.change(within(dialog).getByLabelText('Virtual model id'), { target: { value: 'v_chat/gpt-4o' } })
    expect(await within(dialog).findByText(/must be a lower-case, slash-free slug/)).toBeDefined()
    expect(within(dialog).getByLabelText('Virtual model id').getAttribute('aria-invalid')).toBe('true')
    expect(submit().hasAttribute('disabled')).toBe(true)

    // A legal id needs no prefix; it still needs at least one entry.
    fireEvent.change(within(dialog).getByLabelText('Virtual model id'), { target: { value: 'v_new' } })
    expect(within(dialog).queryByText(/must be a lower-case, slash-free slug/)).toBeNull()
    expect(submit().hasAttribute('disabled')).toBe(true)

    pickModel(dialog, 'Search models for the new virtual model', 'chat-model')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
    expect(submit().hasAttribute('disabled')).toBe(false)
    expect(hoisted.createVirtualModel).not.toHaveBeenCalled()
  })

  it('refuses an id the list already declares, without a round trip', async () => {
    renderPanel()
    const dialog = await openCreate()
    await fillCreate(dialog, 'v_chat')

    expect(await within(dialog).findByText('the virtual model "v_chat" already exists')).toBeDefined()
    expect(within(dialog).getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(true)
    expect(hoisted.createVirtualModel).not.toHaveBeenCalled()
  })

  it('defaults the strategy to disabled and omits it from the payload', async () => {
    renderPanel()
    const dialog = await openCreate()
    await fillCreate(dialog, 'v_new')

    const strategy = within(dialog).getByLabelText('Upstream routing') as HTMLSelectElement
    expect(strategy.value).toBe('disabled')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(hoisted.createVirtualModel).toHaveBeenCalled())
    const payload = hoisted.createVirtualModel.mock.calls[0]?.[0]
    expect(payload).toEqual({ id: 'v_new', models: [{ model: 'chat-model' }], maxAttempts: 3 })
    expect(payload).not.toHaveProperty('upstreamRouting')
  })

  it('sends round_robin when the picker selects it', async () => {
    renderPanel()
    const dialog = await openCreate()
    await fillCreate(dialog, 'v_new')

    fireEvent.change(within(dialog).getByLabelText('Upstream routing'), { target: { value: 'round_robin' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(hoisted.createVirtualModel).toHaveBeenCalledWith({
      id: 'v_new',
      models: [{ model: 'chat-model' }],
      maxAttempts: 3,
      upstreamRouting: { strategy: 'round_robin' },
    }))
    // A create closes its own dialog; it never jumps into the new model's editor.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create a virtual model' })).toBeNull())
    expect(hoisted.getVirtualModel).not.toHaveBeenCalledWith('v_new', expect.anything())
    expect(screen.queryByText(/Impact on referencing keys/)).toBeNull()
    expect(await screen.findByText('Virtual model v_new published as generation 10')).toBeDefined()
  })

  it('prefills maxAttempts from the gateway settings and keeps the manual-blank note accurate', async () => {
    hoisted.getSettings.mockResolvedValueOnce({ maxAttempts: 6 })
    renderPanel()
    const dialog = await openCreate()
    const input = within(dialog).getByLabelText('maxAttempts') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('6'))
    expect(within(dialog).getByText(/clear the field to omit it and use the eligible pair count/)).toBeDefined()

    await fillCreate(dialog, 'v_new')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(hoisted.createVirtualModel).toHaveBeenCalledWith(expect.objectContaining({ maxAttempts: 6 })))
  })

  it('omits maxAttempts when the operator clears the prefilled field', async () => {
    renderPanel()
    const dialog = await openCreate()
    await fillCreate(dialog, 'v_new')
    fireEvent.change(within(dialog).getByLabelText('maxAttempts'), { target: { value: '' } })
    expect((within(dialog).getByLabelText('maxAttempts') as HTMLInputElement).value).toBe('')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(hoisted.createVirtualModel).toHaveBeenCalledWith({ id: 'v_new', models: [{ model: 'chat-model' }] }))
  })

  it('renders a duplicate-id refusal on the id field, not as a generic toast', async () => {
    hoisted.createVirtualModel.mockRejectedValueOnce(new ApiError(
      400,
      'invalid_request',
      'a virtual model with the id "v_taken" already exists',
      { code: 'virtual_model_exists', id: 'v_taken' },
    ))
    renderPanel()
    const dialog = await openCreate()
    await fillCreate(dialog, 'v_taken')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    expect(await within(dialog).findByText('a virtual model with the id "v_taken" already exists')).toBeDefined()
    expect(within(dialog).getByLabelText('Virtual model id').getAttribute('aria-invalid')).toBe('true')
    expect(within(dialog).queryByText(/The create was refused/)).toBeNull()
  })

  it('uses the editor member-model table with three Actions icons in create too', async () => {
    renderPanel()
    const dialog = await openCreate()
    expect(within(dialog).queryByRole('table')).toBeNull()
    pickModel(dialog, 'Search models for the new virtual model', 'chat-model')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))

    const table = within(dialog).getByRole('table')
    expect(within(table).getByRole('columnheader', { name: 'Model' })).toBeDefined()
    expect(within(table).getByRole('columnheader', { name: 'Provider order' })).toBeDefined()
    expect(within(table).getByRole('columnheader', { name: 'Actions' })).toBeDefined()
    expect(within(table).getByText('registry target order')).toBeDefined()
    expect(within(table).getByRole('group', { name: 'Provider order for chat-model' })).toBeDefined()

    const actions = within(table).getByRole('group', { name: 'Member model actions for chat-model' })
    expect(actions.closest('td')?.className).toContain('actions')
    expect(within(actions).getAllByRole('button').length).toBe(3)
    expect(within(actions).getByRole('button', { name: 'Move chat-model up' }).hasAttribute('disabled')).toBe(true)
    expect(within(actions).getByRole('button', { name: 'Move chat-model down' }).hasAttribute('disabled')).toBe(true)
    expect(within(actions).getByRole('button', { name: 'Remove chat-model from this virtual model' }).hasAttribute('disabled')).toBe(true)
  })

  it('reorders member models before create and refuses to remove the last one', async () => {
    renderPanel()
    const dialog = await openCreate()
    fireEvent.change(within(dialog).getByLabelText('Virtual model id'), { target: { value: 'v_new' } })
    pickModel(dialog, 'Search models for the new virtual model', 'chat-model')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
    expect(within(dialog).getByRole('button', { name: 'Remove chat-model from this virtual model' }).hasAttribute('disabled')).toBe(true)

    pickModel(dialog, 'Search models for the new virtual model', 'embed-model')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
    const order = (): string[] => within(dialog)
      .getAllByRole('group', { name: /^Member model actions for / })
      .map(group => group.getAttribute('aria-label')!.replace('Member model actions for ', ''))
    expect(order()).toEqual(['chat-model', 'embed-model'])

    fireEvent.click(within(dialog).getByRole('button', { name: 'Move chat-model down' }))
    expect(order()).toEqual(['embed-model', 'chat-model'])

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(hoisted.createVirtualModel).toHaveBeenCalledWith(expect.objectContaining({
      id: 'v_new',
      models: [{ model: 'embed-model' }, { model: 'chat-model' }],
    })))
  })

  it('filters the picker live, stages chips and clears them after commit', async () => {
    renderPanel()
    const dialog = await openCreate()
    const search = within(dialog).getByLabelText('Search models for the new virtual model')
    const options = (): (string | null)[] => {
      const list = within(dialog).queryByRole('listbox')
      return list === null ? [] : within(list).getAllByRole('option').map(option => option.textContent)
    }
    expect(within(dialog).queryByRole('listbox')).toBeNull()

    fireEvent.change(search, { target: { value: 'embed' } })
    expect(options()).toEqual(['embed-model'])

    // No matches and an empty query both render no result DOM.
    fireEvent.change(search, { target: { value: 'nothing-matches' } })
    expect(within(dialog).queryByRole('listbox')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Add model entry' }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(search, { target: { value: '' } })
    expect(within(dialog).queryByRole('listbox')).toBeNull()

    fireEvent.change(search, { target: { value: 'model' } })
    expect(options()).toEqual(['chat-model', 'embed-model', 'vision-model', 'rerank-model'])
    pickModel(dialog, 'Search models for the new virtual model', 'chat-model')
    fireEvent.change(search, { target: { value: 'embed' } })
    pickModel(dialog, 'Search models for the new virtual model', 'embed-model')

    const selected = within(dialog).getByRole('group', { name: 'Selected models' })
    expect(within(selected).getAllByRole('button', { name: /from selection$/ }).length).toBe(2)
    fireEvent.click(within(selected).getByRole('button', { name: 'Remove chat-model from selection' }))
    expect(within(selected).queryByText('chat-model')).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add model entry' }))
    expect(within(dialog).queryByRole('group', { name: 'Selected models' })).toBeNull()
    expect(within(dialog).getByText('embed-model')).toBeDefined()
    expect(within(dialog).getByRole('button', { name: 'Add model entry' }).hasAttribute('disabled')).toBe(true)
  })
})
