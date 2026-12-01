// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Routing } from '../src/screens/Routing.tsx'
import { ApiError } from '../src/lib/api.ts'
import type { Session } from '../src/lib/api.ts'
import { addImportedModels, reset as resetWorkspace, upsertProvider } from '../src/lib/provider-workspace.ts'

/**
 * The Routing screen as an editor.
 *
 * The assertions that matter: it renders the direct-model catalog, lists the
 * virtual models read-only, edits a draft, requires complete provider
 * configuration, calls the authenticated publish client, and reports either the
 * accepted generation or the server rejection.
 */

const hoisted = vi.hoisted(() => ({
  snapshot: {
    generatedAt: '2026-11-12T10:00:00.000Z',
    models: [
      {
        id: 'gpt-4o',
        state: 'active',
        canonicalId: 'openai/gpt-4o',
        capabilities: ['chat'],
        tiers: ['balanced'],
        notes: 'primary chat model',
        targets: [{ provider: 'openai', model: 'gpt-4o-2024-08-06', weight: 2, region: 'us-east-1' }],
      },
    ],
    providers: [{
      id: 'openai',
      state: 'active',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      credentialRef: 'OPENAI_API_KEY',
      region: 'us-east-1',
    }],
    rateCard: null,
  },
  virtualModels: {
    virtualModels: [{
      id: 'v_chat',
      state: 'active',
      models: [{ model: 'gpt-4o', providers: ['openai'] }],
      upstreamRouting: { strategy: 'round_robin' },
      disabled: false,
      maxAttempts: 2,
      referencingKeys: 3,
    }],
  },
  getCatalog: vi.fn(),
  listVirtualModels: vi.fn(),
  listKeys: vi.fn(),
  getRegistryBundle: vi.fn(),
  getRegistryDraft: vi.fn(),
  saveRegistryDraft: vi.fn(),
  publishRegistry: vi.fn(),
  discoverProviderModels: vi.fn(),
  probeProviderHealth: vi.fn(),
}))

hoisted.getCatalog.mockImplementation(async () => hoisted.snapshot)
hoisted.listVirtualModels.mockImplementation(async () => hoisted.virtualModels)
hoisted.listKeys.mockImplementation(async () => [])
hoisted.getRegistryBundle.mockImplementation(async () => ({ generation: 1 }))
hoisted.getRegistryDraft.mockImplementation(async () => null)
hoisted.saveRegistryDraft.mockImplementation(async (input: { models: readonly unknown[]; changed: readonly string[] }) => ({
  models: input.models,
  savedAt: new Date().toISOString(),
  updatedAt: Object.fromEntries(input.changed.map(id => [id, new Date().toISOString()])),
}))
hoisted.publishRegistry.mockImplementation(async () => ({ accepted: true, generation: 7 }))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getCatalog: hoisted.getCatalog,
    listVirtualModels: hoisted.listVirtualModels,
    listKeys: hoisted.listKeys,
    getRegistryBundle: hoisted.getRegistryBundle,
    getRegistryDraft: hoisted.getRegistryDraft,
    saveRegistryDraft: hoisted.saveRegistryDraft,
    publishRegistry: hoisted.publishRegistry,
    discoverProviderModels: hoisted.discoverProviderModels,
    probeProviderHealth: hoisted.probeProviderHealth,
  }
})

beforeEach(() => {
  // vi.clearAllMocks keeps implementations; restore the per-test defaults so a
  // persistent mock in one case cannot leak into the next.
  hoisted.listVirtualModels.mockImplementation(async () => hoisted.virtualModels)
  hoisted.listKeys.mockImplementation(async () => [])
})

afterEach(() => {
  cleanup()
  resetWorkspace()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// jsdom does not implement the native dialog methods the component uses.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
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
          <Routing />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** The Direct models section is the one editable table (no tabs). */
async function openDraft(): Promise<void> {
  await screen.findByRole('region', { name: 'Direct models' })
}

/** The Direct models region, for scoping assertions. */
function panelOf(_tabName: string): HTMLElement {
  return screen.getByRole('region', { name: 'Direct models' })
}

/** Make a real model edit so the draft differs from the active bundle. */
async function editModelHealth(modelId = 'gpt-4o', health = 'healthy'): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${modelId}` }))
  const dialog = await screen.findByRole('dialog', { name: 'Edit model' })
  fireEvent.change(within(dialog).getByLabelText('Declared health'), { target: { value: health } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
}

/** Wait until the Draft panel has rendered its table rows. */
async function draftReady(modelId = 'gpt-4o'): Promise<void> {
  await within(panelOf('Draft')).findByText(modelId)
}

describe('the Routing screen', () => {
  it('renders the direct-model catalog without a page title or a credentials alert', async () => {
    renderScreen()
    expect(await within(panelOf('Registry')).findByText('gpt-4o')).toBeDefined()
    expect(await screen.findByLabelText('Base URL')).toBeDefined()
    expect(await screen.findByLabelText('Credential reference')).toBeDefined()
    // No visible title header; the rail label survives as the accessible h1.
    expect(document.querySelector('.pagehead__title')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: 'Routing' }).classList.contains('visually-hidden')).toBe(true)
    expect(screen.getByRole('region', { name: 'Direct models' })).toBeDefined()
    // The active registry row is marked in the Bundle column, next to the
    // provider that serves it.
    expect(within(panelOf('Registry')).getAllByText('active').length).toBeGreaterThan(0)
    // The model-provider table comes first, then the single Direct models section.
    const regions = [...document.querySelectorAll('.region')].map(region => region.getAttribute('aria-label'))
    expect(regions.slice(0, 2)).toEqual(['Model providers', 'Direct models'])
    expect(screen.queryByRole('region', { name: 'Draft registry' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Validate & publish' })).toBeNull()
    // No tabs: the editable direct-model table is the section, and its actions
    // sit in the section header.
    expect(screen.queryByRole('tablist')).toBeNull()
    const direct = screen.getByRole('region', { name: 'Direct models' })
    for (const name of ['Add model', 'Validate draft', 'Publish']) {
      expect(within(direct).getByRole('button', { name })).toBeDefined()
    }
    expect(screen.queryByText('Provider credentials are references, never secrets')).toBeNull()
    expect(screen.queryByText('Reported catalog')).toBeNull()
  })

  it('renders when the catalog omits the optional provider facts', async () => {
    // A data plane that predates the field reports models without a provider
    // list; that is a "not reported" state, not a reason to throw out of render.
    hoisted.getCatalog.mockImplementationOnce(async () => ({
      generatedAt: hoisted.snapshot.generatedAt,
      models: hoisted.snapshot.models,
      rateCard: null,
    }))
    renderScreen()
    expect(await within(panelOf('Registry')).findByText('gpt-4o')).toBeDefined()
  })

  it('marks registry rows that only a bundle draft carries', async () => {
    hoisted.getCatalog.mockResolvedValueOnce({
      ...hoisted.snapshot,
      models: [{ ...hoisted.snapshot.models[0]!, state: 'drafted' }],
      providers: [{ ...hoisted.snapshot.providers[0]!, state: 'drafted' }],
    })
    renderScreen()
    await screen.findByRole('region', { name: 'Direct models' })
    await within(panelOf('Draft')).findByText('gpt-4o')
    // One chip on the provider table, one on the model row.
    expect(screen.getAllByText('drafted').length).toBeGreaterThanOrEqual(2)
  })


  it('puts Provider second, keeps Health read-only and opens the Edit model dialog per row', async () => {
    renderScreen()
    await openDraft()
    await draftReady()
    const table = within(panelOf('Draft')).getByRole('table')
    expect(within(table).getAllByRole('columnheader').map(head => head.textContent)).toEqual([
      'Model', 'Provider', 'Canonical', 'Capabilities', 'Health', 'Update time', 'Bundle state', 'Actions',
    ])
    const row = within(table).getAllByRole('row').find(candidate => candidate.textContent?.includes('gpt-4o'))!
    // Provider is the per-target second column; the model metadata stays grouped.
    const cells = within(row).getAllByRole('cell').map(cell => cell.textContent)
    expect(cells[1]).toBe('openai')
    expect(cells[2]).toBe('openai/gpt-4o')
    // Health is a read-only value, never an inline control.
    expect(within(row).queryByRole('combobox')).toBeNull()
    expect(within(row).queryByLabelText(/Health for/)).toBeNull()
    expect(within(row).getByText('not declared')).toBeDefined()
    const edit = within(row).getByRole('button', { name: 'Edit gpt-4o' })
    fireEvent.click(edit)
    expect(await screen.findByRole('dialog', { name: 'Edit model' })).toBeDefined()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })


  it('validates provider endpoints locally and does not send an incomplete draft', async () => {
    renderScreen()
    await openDraft()
    await draftReady()
    // Clear the reported facts in the edit dialog to exercise the local guard.
    fireEvent.click(await screen.findByRole('button', { name: 'Edit openai' }))
    fireEvent.change(await screen.findByLabelText('Base URL'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Credential reference'), { target: { value: '' } })
    const closeButtons = screen.getAllByRole('button', { name: 'Close' })
    fireEvent.click(closeButtons[closeButtons.length - 1]!)
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Validate draft' }))
    expect(await screen.findByText('the provider needs an HTTP(S) base URL')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
    expect(hoisted.getCatalog).toHaveBeenCalled()
  })

  it('prefills the reported provider facts so an untouched draft validates', async () => {
    renderScreen()
    await openDraft()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit openai' }))
    const baseUrl = await screen.findByLabelText('Base URL') as HTMLInputElement
    await waitFor(() => expect(baseUrl.value).toBe('https://api.openai.com/v1'))
    expect((screen.getByLabelText('Credential reference') as HTMLInputElement).value).toBe('OPENAI_API_KEY')
    expect((screen.getByLabelText('Protocol') as HTMLSelectElement).value).toBe('openai')
    const closeButtons = screen.getAllByRole('button', { name: 'Close' })
    fireEvent.click(closeButtons[closeButtons.length - 1]!)
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Validate draft' }))
    expect((await screen.findAllByText('The draft would install')).length).toBeGreaterThan(0)
    expect(screen.queryByText('the provider needs an HTTP(S) base URL')).toBeNull()
  })

  it('disables publish when the control plane has no registry signer', async () => {
    hoisted.getRegistryBundle.mockRejectedValueOnce(new ApiError(501, 'not_configured', 'registry distribution is not configured'))
    renderScreen()
    await openDraft()
    expect(await screen.findByText('Registry publication is not configured')).toBeDefined()
    const publish = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement
    expect(publish.disabled).toBe(true)
    // The draft can still be validated without a signer.
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Validate draft' }))
    expect((await screen.findAllByText('The draft would install')).length).toBeGreaterThan(0)
  })

  it('publishes the complete draft and reports the accepted generation', async () => {
    renderScreen()
    await openDraft()
    const baseUrl = await screen.findByLabelText('Base URL')
    fireEvent.change(baseUrl, { target: { value: 'https://api.openai.com/v1' } })
    fireEvent.change(screen.getByLabelText('Credential reference'), { target: { value: 'OPENAI_API_KEY' } })
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    expect(await screen.findByText('Registry generation 7 accepted and signed by the control plane.')).toBeDefined()
    expect(hoisted.publishRegistry).toHaveBeenCalledWith(expect.objectContaining({
      // A model edit must not clear the generation's virtual models; only the
      // publishable projection travels, never the console's referencingKeys.
      virtualModels: [{
        id: 'v_chat',
        models: [{ model: 'gpt-4o', providers: ['openai'] }],
        upstreamRouting: { strategy: 'round_robin' },
        disabled: false,
        maxAttempts: 2,
      }],
      providers: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', credentialRef: 'OPENAI_API_KEY', region: 'us-east-1' }],
      models: [expect.objectContaining({
        id: 'gpt-4o',
        notes: 'primary chat model',
        targets: [expect.objectContaining({ provider: 'openai', weight: 2 })],
      })],
    }))
  })

  it('stages a bundle draft instead of reporting a live publish', async () => {
    hoisted.publishRegistry.mockResolvedValueOnce({ accepted: true, generation: 7, draft: true, draftVersion: 4 })
    renderScreen()
    await openDraft()
    await draftReady()
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    expect(await screen.findByText('Staged as bundle draft v4 — activate it in Gateway bundle config')).toBeDefined()
    expect(screen.getByText('The change is not live yet. Validate and activate this draft to apply it.')).toBeDefined()
    expect(await screen.findByText('Registry staged as bundle draft v4')).toBeDefined()
    expect(screen.queryByText('Registry generation 7 accepted and signed by the control plane.')).toBeNull()
    expect(screen.queryByText('Registry generation 7 published')).toBeNull()
  })

  it('keeps the accepted-generation wording when the publish is not a draft', async () => {
    hoisted.publishRegistry.mockResolvedValueOnce({ accepted: true, generation: 7, draft: false })
    renderScreen()
    await openDraft()
    await draftReady()
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    expect(await screen.findByText('Registry generation 7 accepted and signed by the control plane.')).toBeDefined()
    expect(await screen.findByText('Registry generation 7 published')).toBeDefined()
    expect(screen.queryByText(/Staged as bundle draft/)).toBeNull()
  })

  it('reports a control-plane rejection instead of a fake success', async () => {
    hoisted.publishRegistry.mockRejectedValueOnce(new Error('model names an unknown provider'))
    renderScreen()
    await openDraft()
    fireEvent.change(await screen.findByLabelText('Base URL'), { target: { value: 'https://api.openai.com/v1' } })
    fireEvent.change(screen.getByLabelText('Credential reference'), { target: { value: 'OPENAI_API_KEY' } })
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect((await screen.findAllByText('Registry publish rejected: model names an unknown provider')).length).toBeGreaterThan(0)
  })


  it('leads each table with a count-free prompt, has no section footers, and pages providers at ten', async () => {
    const original = hoisted.getCatalog.getMockImplementation()
    const providers = Array.from({ length: 12 }, (_, index) => ({
      id: index === 0 ? 'openai' : `provider-${String(index).padStart(2, '0')}`,
      state: 'active',
      protocol: 'openai',
      baseUrl: index === 0 ? 'https://api.openai.com/v1' : `https://provider-${index}.example/v1`,
      credentialRef: index === 0 ? 'OPENAI_API_KEY' : `PROVIDER_${index}_KEY`,
    }))
    hoisted.getCatalog.mockImplementation(async () => ({ ...hoisted.snapshot, providers }))
    try {
      renderScreen()
      const providersRegion = await screen.findByRole('region', { name: 'Model providers' })
      await within(providersRegion).findByText('provider-01')
      expect(within(providersRegion).getByText('Models could be automatically discovered and imported from provider in edit dialog')).toBeDefined()
      expect(within(providersRegion).getByText('1 - 10 of 12')).toBeDefined()
      expect(within(providersRegion).getAllByRole('row').length).toBe(11)
      const providerTable = within(providersRegion).getByRole('table')
      for (const label of ['Provider', 'Protocol', 'Base URL', 'Active models', 'Bundle state']) {
        const head = within(providerTable).getByRole('columnheader', { name: label })
        expect(within(head).getByRole('button', { name: new RegExp(`Sort by ${label}`) })).toBeDefined()
      }
      // The table opens in provider-name order, ascending.
      const providerHead = within(providerTable).getByRole('columnheader', { name: 'Provider' })
      expect(providerHead.getAttribute('aria-sort')).toBe('ascending')
      expect(within(providerTable).getAllByRole('row')[1]?.textContent).toContain('openai')
      fireEvent.click(within(providerTable).getByRole('button', { name: 'Sort by Provider (descending)' }))
      expect(within(providerTable).getAllByRole('row')[1]?.textContent).toContain('provider-11')
      fireEvent.click(within(providerTable).getByRole('button', { name: 'Sort by Provider (ascending)' }))
      expect(within(providerTable).getAllByRole('row')[1]?.textContent).toContain('openai')

      expect(await within(panelOf('Draft')).findByText('gpt-4o')).toBeDefined()
      const draft = await screen.findByRole('region', { name: 'Direct models' })
      const draftPrompt = within(draft).getByText('Models are edited in the draft and published together in one signed generation.')
      expect(draftPrompt.className).toContain('table-prompt')
      expect(screen.queryByText(/model\(s\) from/)).toBeNull()

      for (const removed of [
        'each provider publishes with its registry generation',
        'reported by the data plane, not edited here',
      ]) {
        expect(screen.queryByText(removed)).toBeNull()
      }
    } finally {
      hoisted.getCatalog.mockImplementation(original ?? (async () => hoisted.snapshot))
    }
  })


  it('keeps a pager row on both tables when each fits on one page', async () => {
    renderScreen()
    const providers = await screen.findByRole('region', { name: 'Model providers' })
    expect(await within(providers).findByText('1 - 1 of 1')).toBeDefined()
    expect((within(providers).getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(providers).getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)

    const draft = await screen.findByRole('region', { name: 'Direct models' })
    await within(draft).findByText('gpt-4o')
    expect(within(draft).getByText('1 - 1 of 1')).toBeDefined()
    expect((within(draft).getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(draft).getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('adds a model through the dialog', async () => {
    renderScreen()
    await openDraft()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }))
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'local-chat' } })
    // Capabilities are stated by the operator; the dialog seeds none.
    fireEvent.click(screen.getByLabelText('chat'))
    // Two buttons carry the label: the header action and the dialog's submit.
    const buttons = screen.getAllByRole('button', { name: 'Add model' })
    fireEvent.click(buttons[buttons.length - 1]!)
    expect(await within(panelOf('Draft')).findByText('local-chat')).toBeDefined()
    const row = within(within(panelOf('Draft')).getByRole('table')).getAllByRole('row')
      .find(candidate => candidate.textContent?.includes('local-chat'))!
    // An added model is a draft until Publish.
    expect(within(row).getByText('drafted')).toBeDefined()
  })

  it('rejects a duplicate model name case-insensitively in the add dialog', async () => {
    renderScreen()
    await openDraft()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }))
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'GPT-4O' } })
    fireEvent.click(screen.getByLabelText('chat'))
    expect(await screen.findByText('A model with this id is already in the draft.')).toBeDefined()
    const buttons = screen.getAllByRole('button', { name: 'Add model' })
    expect(buttons[buttons.length - 1]!.hasAttribute('disabled')).toBe(true)
  })

  it('names the real publish path in the add-model dialog', async () => {
    renderScreen()
    await openDraft()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }))
    expect(screen.getByText('Added to the local draft. Press Validate draft, then Publish to sign the next generation.')).toBeDefined()
    expect(screen.queryByText(/download and commit/)).toBeNull()
  })

  it('pages the direct-model table at ten rows', async () => {
    const original = hoisted.getCatalog.getMockImplementation()
    hoisted.getCatalog.mockImplementation(async () => ({
      ...hoisted.snapshot,
      models: Array.from({ length: 12 }, (_, index) => ({
        id: `model-${String(index).padStart(2, '0')}`,
        capabilities: ['chat'],
        tiers: ['balanced'],
        targets: [{ provider: 'openai', weight: 1 }],
      })),
    }))
    try {
      renderScreen()
      const table = panelOf('Draft')
      await within(table).findByText('1 - 10 of 12')
      expect(within(table).getAllByRole('row').length).toBe(11) // header + ten rows
      fireEvent.click(within(table).getByRole('button', { name: 'Next' }))
      expect(within(table).getByText('11 - 12 of 12')).toBeDefined()
      expect(within(table).getByText('model-10')).toBeDefined()
    } finally {
      hoisted.getCatalog.mockImplementation(original ?? (async () => hoisted.snapshot))
    }
  })


  it('sorts the direct-model rows by any column, Model ascending by default', async () => {
    const original = hoisted.getCatalog.getMockImplementation()
    hoisted.getCatalog.mockImplementation(async () => ({
      ...hoisted.snapshot,
      models: [
        { id: 'zulu', capabilities: ['chat'], tiers: [], targets: [{ provider: 'openai', weight: 1 }] },
        { id: 'alpha', capabilities: ['chat'], tiers: [], targets: [{ provider: 'openai', weight: 1 }] },
      ],
    }))
    try {
      renderScreen()
      await draftReady('zulu')
      const draft = panelOf('Draft')
      const modelCells = (): string[] => within(draft).getAllByRole('row').slice(1)
        .map(row => row.querySelector('td')?.textContent ?? '')
      expect(modelCells()).toEqual(['alpha', 'zulu'])
      expect(within(draft).getByRole('columnheader', { name: /Model/ }).getAttribute('aria-sort')).toBe('ascending')
      fireEvent.click(within(draft).getByRole('button', { name: 'Sort by Model (descending)' }))
      expect(modelCells()).toEqual(['zulu', 'alpha'])
      // Every data column is a sort control. Scope to the draft panel: the
      // provider table above it has its own Bundle state sort button.
      for (const label of ['Provider', 'Canonical', 'Capabilities', 'Health', 'Update time', 'Bundle state']) {
        expect(within(draft).getByRole('button', { name: new RegExp(`Sort by ${label}`) })).toBeDefined()
      }
      // The icon sits directly after its label, not at the far end of a
      // full-width header button.
      const bundleSort = within(draft).getByRole('button', { name: /Sort by Bundle state/ })
      expect(bundleSort.className).not.toContain('sortbtn--block')
      expect(bundleSort.lastElementChild?.tagName.toLowerCase()).toBe('svg')
    } finally {
      hoisted.getCatalog.mockImplementation(original ?? (async () => hoisted.snapshot))
    }
  })

  it('says there is nothing to validate or publish when no model is drafted', async () => {
    renderScreen()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Validate draft' }))
    expect(await screen.findByText('Nothing to validate — no model is in the draft state')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect(await screen.findByText('Nothing to publish — no model is in the draft state')).toBeDefined()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('shows the server update time after a live publish, not the session edit time', async () => {
    let calls = 0
    hoisted.getCatalog.mockImplementation(async () => {
      calls += 1
      return calls === 1
        ? hoisted.snapshot
        : { ...hoisted.snapshot, models: hoisted.snapshot.models.map(model => ({ ...model, updatedAt: '2026-12-01T00:00:00.000Z' })) }
    })
    try {
      renderScreen()
      await draftReady()
      await editModelHealth()
      fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
      expect(await screen.findByText('Registry generation 7 accepted and signed by the control plane.')).toBeDefined()
      await waitFor(() => expect(within(panelOf('Draft')).getByText('2026-12-01 00:00:00')).toBeDefined())
    } finally {
      hoisted.getCatalog.mockImplementation(async () => hoisted.snapshot)
    }
  })

  it('seeds the editable draft from the saved copy after a reload', async () => {
    hoisted.getRegistryDraft.mockResolvedValueOnce({
      models: [
        {
          id: 'gpt-4o',
          canonicalId: 'openai/gpt-4o',
          capabilities: ['chat'],
          tiers: ['balanced'],
          notes: 'saved before the reload',
          targets: [{ provider: 'openai', model: 'gpt-4o-2024-08-06', weight: 2, region: 'us-east-1' }],
        },
        {
          id: 'saved-only',
          capabilities: ['chat'],
          tiers: [],
          targets: [{ provider: 'openai', weight: 1 }],
        },
      ],
      savedAt: '2026-12-01T00:00:00.000Z',
      updatedAt: {
        'gpt-4o': '2026-12-01T00:00:00.000Z',
        'saved-only': '2026-12-01T00:00:00.000Z',
      },
    })
    renderScreen()
    // The saved-only model is absent from the catalog: seeing it proves the
    // editor seeded from the persisted draft, not from the catalog report.
    await draftReady('saved-only')
    const table = within(panelOf('Draft')).getByRole('table')
    const row = within(table).getAllByRole('row').find(candidate => candidate.textContent?.includes('gpt-4o'))!
    // A saved edit is not live yet, and the persisted time survives the reload.
    expect(within(row).getByText('drafted')).toBeDefined()
    expect(within(row).getByText('2026-12-01 00:00:00')).toBeDefined()
  })

  it('writes every draft save to the server', async () => {
    renderScreen()
    await draftReady()
    await editModelHealth()
    await waitFor(() => expect(hoisted.saveRegistryDraft).toHaveBeenCalled())
    const input = hoisted.saveRegistryDraft.mock.calls.at(-1)?.[0] as {
      models: Array<{ id: string; targets: Array<{ health?: string }> }>
      changed: readonly string[]
    }
    expect(input.changed).toContain('gpt-4o')
    expect(input.models.find(model => model.id === 'gpt-4o')?.targets[0]?.health).toBe('healthy')
  })

  it('marks an edited model drafted until publish', async () => {
    renderScreen()
    await draftReady()
    const table = within(panelOf('Draft')).getByRole('table')
    const row = within(table).getAllByRole('row').find(candidate => candidate.textContent?.includes('gpt-4o'))!
    expect(within(row).getByText('active')).toBeDefined()

    fireEvent.click(within(row).getByRole('button', { name: 'Edit gpt-4o' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model' })
    fireEvent.change(within(dialog).getByLabelText('Notes'), { target: { value: 'tweaked' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      const updated = within(panelOf('Draft')).getByRole('table')
      const changed = within(updated).getAllByRole('row').find(candidate => candidate.textContent?.includes('gpt-4o'))!
      expect(within(changed).getByText('drafted')).toBeDefined()
    })
  })

  it('refuses to delete a model a virtual model contains', async () => {
    renderScreen()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Delete gpt-4o' }))
    expect(await screen.findByText(/Cannot delete gpt-4o: it is referenced by virtual model\(s\)/)).toBeDefined()
    expect(within(panelOf('Draft')).getByText('gpt-4o')).toBeDefined()
  })

  it('refuses to delete a model an API key references', async () => {
    hoisted.listVirtualModels.mockResolvedValueOnce({ virtualModels: [] })
    hoisted.listKeys.mockResolvedValueOnce([{ id: 'k1', models: ['openai/gpt-4o'] }])
    renderScreen()
    await draftReady()
    // Let the key read settle before the guard runs.
    await waitFor(() => expect(hoisted.listKeys).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 10))
    fireEvent.click(screen.getByRole('button', { name: 'Delete gpt-4o' }))
    expect(await screen.findByText(/Cannot delete gpt-4o: it is referenced by 1 API key\(s\)/)).toBeDefined()
  })

  it('deletes an imported model from the draft and the shared workspace', async () => {
    addImportedModels([{
      id: 'imported-chat',
      capabilities: ['chat'],
      tiers: [],
      targets: [{ provider: 'openai', model: 'imported-upstream', weight: 1 }],
    }])
    hoisted.listVirtualModels.mockResolvedValueOnce({ virtualModels: [] })
    renderScreen()
    await draftReady('imported-chat')
    fireEvent.click(screen.getByRole('button', { name: 'Delete imported-chat' }))
    expect(await screen.findByText('Model imported-chat removed from the draft — publish to apply')).toBeDefined()
    await waitFor(() => expect(within(panelOf('Draft')).queryByText('imported-chat')).toBeNull())
  })

  it('keeps a deleted model visible as a pending deletion until publish, and restores it', async () => {
    hoisted.listVirtualModels.mockResolvedValueOnce({ virtualModels: [] })
    renderScreen()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Delete gpt-4o' }))
    expect(await screen.findByText('Model gpt-4o removed from the draft — publish to apply')).toBeDefined()
    // The model is out of the draft and out of the save payload, but it is
    // still served by the active generation: the row stays, marked deleted,
    // with a Restore action instead of Edit/Delete.
    const table = within(panelOf('Draft')).getByRole('table')
    const pendingRow = within(table).getAllByRole('row').find(candidate => candidate.textContent?.includes('gpt-4o'))!
    expect(within(pendingRow).getByText('deleted')).toBeDefined()
    expect(within(pendingRow).getByRole('button', { name: 'Restore gpt-4o' })).toBeDefined()
    const saved = hoisted.saveRegistryDraft.mock.calls.at(-1)?.[0] as { models: Array<{ id: string }> }
    expect(saved.models.map(model => model.id)).not.toContain('gpt-4o')

    fireEvent.click(within(pendingRow).getByRole('button', { name: 'Restore gpt-4o' }))
    expect(await screen.findByText('Model gpt-4o restored to the draft — publish to apply')).toBeDefined()
    await waitFor(() => expect(within(panelOf('Draft')).queryByText('deleted')).toBeNull())
    expect(within(panelOf('Draft')).getByText('gpt-4o')).toBeDefined()
  })

  it('omits a pending deletion from the published registry', async () => {
    hoisted.listVirtualModels.mockResolvedValueOnce({ virtualModels: [] })
    renderScreen()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Delete gpt-4o' }))
    await screen.findByText('Model gpt-4o removed from the draft — publish to apply')
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(hoisted.publishRegistry).toHaveBeenCalled())
    const input = hoisted.publishRegistry.mock.calls.at(-1)?.[0] as { models: Array<{ id: string }> }
    expect(input.models.map(model => model.id)).not.toContain('gpt-4o')
  })



  it('puts a read-only Model providers table first, with Add and Edit dialog actions', async () => {
    renderScreen()
    await within(panelOf('Registry')).findByText('gpt-4o')
    const regions = [...document.querySelectorAll('.region')].map(region => region.getAttribute('aria-label'))
    expect(regions.slice(0, 2)).toEqual(['Model providers', 'Direct models'])

    const providers = screen.getByRole('region', { name: 'Model providers' })
    const table = within(providers).getByRole('table')
    expect(within(table).getByText('Protocol')).toBeDefined()
    expect(within(table).getByText('Base URL')).toBeDefined()
    expect(within(table).getByText('OpenAI')).toBeDefined()
    expect(within(table).getByText('Active models')).toBeDefined()
    expect(within(table).queryByText('Credential reference')).toBeNull()
    const stateHeader = within(table).getByRole('columnheader', { name: 'Bundle state' })
    expect(within(stateHeader).getByRole('button', { name: /Sort by Bundle state/ })).toBeDefined()
    const row = within(table).getByRole('row', { name: /openai/ })
    expect(within(row).getByText('1')).toBeDefined()
    // Read-only: no inline endpoint fields in the table.
    expect(within(table).queryByLabelText('Credential reference')).toBeNull()
    expect(within(table).queryByRole('textbox')).toBeNull()
    expect(within(providers).getByRole('button', { name: 'Add provider' })).toBeDefined()
    fireEvent.click(within(providers).getByRole('button', { name: 'Edit openai' }))
    expect(await screen.findByRole('dialog', { name: 'Edit provider - openai' })).toBeDefined()
    expect(screen.queryByText('Provider endpoints')).toBeNull()
    expect(screen.queryByText('baseUrl plus credentialRef · no secret values')).toBeNull()
    expect(screen.queryByText("the registry's own descriptor rules · server-side signed generation")).toBeNull()
  })

  it('publishes every known provider, including one no model target names', async () => {
    upsertProvider({ id: 'standalone', baseUrl: 'https://standalone.example/v1', credentialRef: 'STANDALONE_KEY' })
    renderScreen()
    await openDraft()
    await draftReady()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect(await screen.findByText('Registry generation 7 accepted and signed by the control plane.')).toBeDefined()
    expect(hoisted.publishRegistry).toHaveBeenCalledWith(expect.objectContaining({
      providers: expect.arrayContaining([
        { id: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', credentialRef: 'OPENAI_API_KEY', region: 'us-east-1' },
        { id: 'standalone', protocol: 'openai', baseUrl: 'https://standalone.example/v1', credentialRef: 'STANDALONE_KEY' },
      ]),
    }))
  })

  it('omits an endpointless reported provider instead of blocking publish', async () => {
    const original = hoisted.getCatalog.getMockImplementation()
    hoisted.getCatalog.mockImplementation(async () => ({
      ...hoisted.snapshot,
      providers: [...(hoisted.snapshot.providers ?? []), { id: 'mock', protocol: 'openai' }],
    }))
    try {
      renderScreen()
      await openDraft()
      await draftReady()
      await editModelHealth()
      fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
      expect(await screen.findByText('Registry generation 7 accepted and signed by the control plane.')).toBeDefined()
      expect(hoisted.publishRegistry).toHaveBeenCalledWith(expect.objectContaining({
        providers: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', credentialRef: 'OPENAI_API_KEY', region: 'us-east-1' }],
      }))
    } finally {
      hoisted.getCatalog.mockImplementation(original ?? (async () => hoisted.snapshot))
    }
  })

  it('publishes models imported on the detail route alongside the catalog models', async () => {
    addImportedModels([{
      id: 'discovered-chat',
      capabilities: ['chat'],
      tiers: ['balanced'],
      targets: [{ provider: 'openai', model: 'discovered-upstream', weight: 1 }],
    }])
    renderScreen()
    await openDraft()
    expect(await within(panelOf('Draft')).findByText('discovered-chat')).toBeDefined()
    const importedRow = within(within(panelOf('Draft')).getByRole('table')).getAllByRole('row')
      .find(candidate => candidate.textContent?.includes('discovered-chat'))!
    expect(within(importedRow).getByText('drafted')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect(await screen.findByText('Registry generation 7 accepted and signed by the control plane.')).toBeDefined()
    expect(hoisted.publishRegistry).toHaveBeenCalledTimes(1)
    expect(hoisted.publishRegistry).toHaveBeenCalledWith(expect.objectContaining({
      models: expect.arrayContaining([
        expect.objectContaining({ id: 'discovered-chat', targets: [expect.objectContaining({ model: 'discovered-upstream', weight: 1 })] }),
      ]),
    }))
  })

  it('carries a registry price source into the publish payload', async () => {
    const priced = {
      ...hoisted.snapshot.models[0]!,
      priceSource: 'registry' as const,
      pricing: { unit: 'per1m' as const, input: 1.5, output: 6 },
    }
    hoisted.getCatalog.mockImplementation(async () => ({ ...hoisted.snapshot, models: [priced] }))
    renderScreen()
    await openDraft()
    await draftReady()
    await editModelHealth()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(hoisted.publishRegistry).toHaveBeenCalled())
    expect(hoisted.publishRegistry).toHaveBeenCalledWith(expect.objectContaining({
      models: [expect.objectContaining({
        id: 'gpt-4o', priceSource: 'registry', pricing: { unit: 'per1m', input: 1.5, output: 6 },
      })],
    }))
  })
})
