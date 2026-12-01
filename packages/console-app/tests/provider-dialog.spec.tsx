// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The provider Add/Edit dialog: server-side discovery with named states,
 * an editable per-row import, and no publish until Routing says so.
 */

import type { ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { ProviderDialog } from '../src/components/registry/ProviderDialog.tsx'
import { useProviderWorkspace, reset as resetWorkspace } from '../src/lib/provider-workspace.ts'
import type { ProviderWorkspaceState } from '../src/lib/provider-workspace.ts'
import type { Session } from '../src/lib/api.ts'

const hoisted = vi.hoisted(() => ({
  catalog: {
    generatedAt: '2026-11-23T10:00:00.000Z',
    models: [{
      id: 'gpt-4o',
      capabilities: ['chat'],
      tiers: ['balanced'],
      targets: [{ provider: 'openai', model: 'gpt-4o-2024-08-06', weight: 2 }],
    }],
    providers: [{
      id: 'openai',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      credentialRef: 'OPENAI_API_KEY',
    }],
    rateCard: null,
  },
  getCatalog: vi.fn(),
  discoverProviderModels: vi.fn(),
  getRegistryBundle: vi.fn(),
  publishRegistry: vi.fn(),
}))

hoisted.getCatalog.mockImplementation(async () => hoisted.catalog)
hoisted.getRegistryBundle.mockImplementation(async () => ({ generation: 1 }))
hoisted.publishRegistry.mockImplementation(async () => ({ accepted: true, generation: 7 }))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getCatalog: hoisted.getCatalog,
    discoverProviderModels: hoisted.discoverProviderModels,
    getRegistryBundle: hoisted.getRegistryBundle,
    publishRegistry: hoisted.publishRegistry,
  }
})

afterEach(() => {
  cleanup()
  resetWorkspace()
  vi.clearAllMocks()
})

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

/** A read-only view of the module store, so import assertions are behavioural. */
function WorkspaceProbe(): ReactNode {
  const workspace = useProviderWorkspace()
  return <output data-testid="workspace">{JSON.stringify(workspace)}</output>
}

function workspaceState(): ProviderWorkspaceState {
  return JSON.parse(screen.getByTestId('workspace').textContent ?? '{}') as ProviderWorkspaceState
}

function renderDialog(id = 'openai', onClose = vi.fn(), existingModelIds?: readonly string[]): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <WorkspaceProbe />
          <ProviderDialog open id={id} onClose={onClose} {...(existingModelIds === undefined ? {} : { existingModelIds })} />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

function report(...ids: string[]): void {
  hoisted.discoverProviderModels.mockResolvedValueOnce({
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    models: ids.map(id => ({ id })),
    capabilitiesInferred: false,
    warning: 'model ids only — no capabilities were inferred',
  })
}

async function retrieve(): Promise<void> {
  await screen.findByLabelText('Provider id (fixed)')
  fireEvent.click(screen.getByRole('button', { name: 'Retrieve models' }))
}

describe('the provider dialog', () => {
  it('opens a titled dialog with prefilled fields for an existing provider', async () => {
    renderDialog()
    expect(screen.getByRole('dialog', { name: 'Edit provider - openai' })).toBeDefined()
    expect(document.querySelectorAll('h1')).toHaveLength(0)
    const id = await screen.findByLabelText('Provider id (fixed)') as HTMLInputElement
    await waitFor(() => expect(id.value).toBe('openai'))
    expect(id.readOnly).toBe(true)
    expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe('https://api.openai.com/v1')
    expect((screen.getByLabelText('Credential reference') as HTMLInputElement).value).toBe('OPENAI_API_KEY')
  })

  it('lets a new provider name itself and saves it to the shared workspace', async () => {
    renderDialog('new')
    const id = screen.getByLabelText('Provider id') as HTMLInputElement
    expect(id.readOnly).toBe(false)
    fireEvent.change(id, { target: { value: 'omlx' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'http://127.0.0.1:8000/v1' } })
    fireEvent.change(screen.getByLabelText('Credential reference'), { target: { value: 'OMLX_KEY' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Provider omlx saved to the local draft')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Save' }).classList.contains('btn--primary')).toBe(true)
    expect(workspaceState().providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1', credentialRef: 'OMLX_KEY' }),
    ]))
  })

  it('names the idle state before discovery and the success state with the ids-only warning', async () => {
    report('gpt-4o', 'gemma-3-27b')
    renderDialog()
    expect(await screen.findByText('idle')).toBeDefined()
    await retrieve()
    expect(await screen.findByText('Ids only — no capabilities inferred')).toBeDefined()
    expect(screen.getByText('A provider list carries ids only — choose a capability, alias and tier before importing.')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Retrieve models' }).classList.contains('btn--primary')).toBe(true)
    expect(screen.queryByText('Import only edits the local draft; publishing happens on Routing.')).toBeNull()
    const models = screen.getByRole('region', { name: 'Models' })
    expect(within(models).getByText('gpt-4o')).toBeDefined()
    expect(within(models).getByText('gemma-3-27b')).toBeDefined()
    expect(within(models).getByText('success')).toBeDefined()
    // The discovered id is a read-only label, never an editable field.
    expect(screen.queryByDisplayValue('gemma-3-27b')).toBeNull()
    expect(hoisted.discoverProviderModels).toHaveBeenCalledWith({
      id: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      credentialRef: 'OPENAI_API_KEY',
    })
  })

  it('names an empty result instead of showing a blank list', async () => {
    report()
    renderDialog()
    await retrieve()
    expect(await screen.findByText('The provider reported no models')).toBeDefined()
    expect(screen.getByRole('region', { name: 'Models' }).querySelector('table')).toBeNull()
    expect(within(screen.getByRole('region', { name: 'Models' })).getByText('empty')).toBeDefined()
  })

  it('names a discovery failure and does not offer an import', async () => {
    hoisted.discoverProviderModels.mockRejectedValueOnce(new Error('endpoint refused the request'))
    renderDialog()
    await retrieve()
    expect(await screen.findByText('Model retrieval failed')).toBeDefined()
    expect(screen.getByText('endpoint refused the request')).toBeDefined()
    expect(screen.getByRole('region', { name: 'Models' }).querySelector('table')).toBeNull()
    expect(within(screen.getByRole('region', { name: 'Models' })).getByText('error')).toBeDefined()
    expect((screen.getByRole('button', { name: 'Import all' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('marks catalog models Existing, keeps them unselectable and imports only New rows on Import all', async () => {
    report('gpt-4o', 'gemma-3-27b')
    renderDialog()
    await retrieve()
    await screen.findByText('Ids only — no capabilities inferred')
    const models = screen.getByRole('region', { name: 'Models' })
    const existing = within(models).getByLabelText('Import gpt-4o') as HTMLInputElement
    expect(existing.disabled).toBe(true)
    expect(within(models).getAllByText('Existing')).toHaveLength(1)
    expect(within(models).getAllByText('New')).toHaveLength(1)
    fireEvent.click(within(models).getByRole('button', { name: 'Import all' }))
    expect((await screen.findAllByText('1 model(s) added to the local draft')).length).toBeGreaterThan(0)
    expect(workspaceState().importedModels).toEqual([{
      id: 'gemma-3-27b',
      canonicalId: 'openai/gemma-3-27b',
      capabilities: ['chat'],
      tiers: [],
      targets: [{ provider: 'openai', model: 'gemma-3-27b', weight: 1 }],
    }])
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('treats a catalog model the draft deleted as importable again', async () => {
    report('gpt-4o', 'gemma-3-27b')
    // Routing passes the effective draft's ids: gpt-4o is waiting to be deleted
    // at the next publish, so discovery may import it again.
    renderDialog('openai', vi.fn(), [])
    await retrieve()
    await screen.findByText('Ids only — no capabilities inferred')
    const models = screen.getByRole('region', { name: 'Models' })
    const importable = within(models).getByLabelText('Import gpt-4o') as HTMLInputElement
    expect(importable.disabled).toBe(false)
    expect(within(models).queryAllByText('Existing')).toHaveLength(0)
    expect(within(models).getAllByText('New')).toHaveLength(2)
  })

  it('imports only checked New rows with the alias, capability and tier the operator stated', async () => {
    report('gemma-3-27b', 'qwen-3-32b')
    renderDialog()
    await retrieve()
    await screen.findByText('Ids only — no capabilities inferred')
    fireEvent.change(screen.getByLabelText('Alias for gemma-3-27b'), { target: { value: 'gemma-local' } })
    fireEvent.change(screen.getByLabelText('Capability for gemma-3-27b'), { target: { value: 'embedding' } })
    fireEvent.change(screen.getByLabelText('Tier for gemma-3-27b'), { target: { value: 'balanced' } })
    fireEvent.click(screen.getByLabelText('Import gemma-3-27b'))
    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))
    expect((await screen.findAllByText('1 model(s) added to the local draft')).length).toBeGreaterThan(0)
    expect(workspaceState().importedModels).toEqual([{
      id: 'gemma-local',
      canonicalId: 'openai/gemma-3-27b',
      capabilities: ['embedding'],
      tiers: ['balanced'],
      targets: [{ provider: 'openai', model: 'gemma-3-27b', weight: 1 }],
    }])
    // Import never publishes: the operator still has to press Publish on Routing.
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('closes through its footer action without publishing', () => {
    const onClose = vi.fn()
    renderDialog('openai', onClose)
    const closeButtons = screen.getAllByRole('button', { name: 'Close' })
    fireEvent.click(closeButtons[closeButtons.length - 1]!)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })


  it('states the provider family without changing the OpenAI-compatible dispatch', async () => {
    renderDialog()
    await screen.findByLabelText('Provider id (fixed)')
    fireEvent.change(screen.getByLabelText('Protocol'), { target: { value: 'anthropic' } })
    expect((screen.getByLabelText('Protocol') as HTMLSelectElement).value).toBe('anthropic')
    expect(workspaceState().providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'openai', protocol: 'anthropic' }),
    ]))
    await retrieve()
    expect(hoisted.discoverProviderModels).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai' }))
  })




})
