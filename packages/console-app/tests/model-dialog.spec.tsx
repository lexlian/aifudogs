// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

/**
 * The Direct models Edit dialog: manual health override, the advisory server
 * probe, and notes as registry data. The dialog never publishes — Routing owns
 * the signed publish and both mappers must carry the notes it edits here.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '../src/lib/api.ts'
import type { CatalogModel } from '../src/lib/api.ts'
import { ModelDialog } from '../src/components/registry/ModelDialog.tsx'
import { draftFromCatalog, emitRegistryYaml } from '../src/lib/registry-draft.ts'
import type { DraftRegistry } from '../src/lib/registry-draft.ts'

const hoisted = vi.hoisted(() => ({
  probeProviderHealth: vi.fn(),
  publishRegistry: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    probeProviderHealth: hoisted.probeProviderHealth,
    publishRegistry: hoisted.publishRegistry,
  }
})

const MODEL: CatalogModel = {
  id: 'gpt-4o',
  canonicalId: 'openai/gpt-4o',
  capabilities: ['chat'],
  tiers: ['balanced'],
  targets: [{ provider: 'openai', weight: 1 }],
}

beforeAll(() => {
  // jsdom does not implement the native dialog methods the primitive uses.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function draftOf(notes?: string): DraftRegistry {
  return draftFromCatalog([notes === undefined ? MODEL : { ...MODEL, notes }])
}

function renderDialog(draft: DraftRegistry) {
  const onChange = vi.fn()
  const onClose = vi.fn()
  const view = render(
    <ModelDialog
      open
      draft={draft}
      modelId="gpt-4o"
      targetIndex={0}
      onChange={onChange}
      onClose={onClose}
    />,
  )
  return { onChange, onClose, rerender: view.rerender }
}

/** The named status area the probe writes into. */
function status(): HTMLElement {
  return screen.getByRole('status', { name: 'Health poll status' })
}

describe('the Direct models Edit dialog', () => {
  it('shows read-only identity and a capability/tier summary without publishing', async () => {
    renderDialog(draftOf('primary chat'))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model' })
    expect((within(dialog).getByLabelText('Model id (read-only)') as HTMLInputElement).readOnly).toBe(true)
    expect((within(dialog).getByLabelText('Provider id') as HTMLInputElement).readOnly).toBe(true)
    expect((within(dialog).getByLabelText('Model id (read-only)') as HTMLInputElement).value).toBe('gpt-4o')
    expect((within(dialog).getByLabelText('Provider id') as HTMLInputElement).value).toBe('openai')
    expect(within(dialog).getByText('chat')).toBeDefined()
    expect(within(dialog).getByText('balanced')).toBeDefined()
    expect(within(dialog).queryByRole('button', { name: 'Publish' })).toBeNull()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('buffers the declared health and applies it only on Save', async () => {
    const draft = draftOf()
    const { onChange, onClose, rerender } = renderDialog(draft)
    await screen.findByRole('dialog', { name: 'Edit model' })
    const select = screen.getByLabelText('Declared health') as HTMLSelectElement
    expect(select.value).toBe('')
    fireEvent.change(select, { target: { value: 'degraded' } })
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onClose).toHaveBeenCalled()
    const next = onChange.mock.calls[0]![0] as DraftRegistry
    expect(next.models[0]!.targets[0]!.health).toBe('degraded')
    // The original draft is immutable; Routing owns the new value.
    expect(draft.models[0]!.targets[0]!.health).toBeUndefined()

    rerender(
      <ModelDialog open draft={next} modelId="gpt-4o" targetIndex={0} onChange={onChange} onClose={onClose} />,
    )
    const reopened = screen.getByLabelText('Declared health') as HTMLSelectElement
    expect(reopened.value).toBe('degraded')
    fireEvent.change(reopened, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const cleared = onChange.mock.calls[1]![0] as DraftRegistry
    expect(cleared.models[0]!.targets[0]!.health).toBeUndefined()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('discards buffered edits on Cancel', async () => {
    const { onChange, onClose } = renderDialog(draftOf('original'))
    await screen.findByRole('dialog', { name: 'Edit model' })
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'scratch' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onChange).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('shows a successful probe result with state, detail, latency and checkedAt', async () => {
    hoisted.probeProviderHealth.mockResolvedValueOnce({
      provider: 'openai',
      state: 'ready',
      detail: 'HTTP 200 OK from the probe path',
      latencyMs: 23,
      checkedAt: '2026-11-23T10:00:00.000Z',
      required: true,
    })
    const { onChange } = renderDialog(draftOf())
    await screen.findByRole('dialog', { name: 'Edit model' })
    fireEvent.click(screen.getByRole('button', { name: 'Poll health' }))
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('result'))
    const area = within(status())
    expect(area.getByText('ready')).toBeDefined()
    expect(area.getByText('HTTP 200 OK from the probe path')).toBeDefined()
    expect(area.getByText('23 ms')).toBeDefined()
    expect(area.getByText('checked 2026-11-23T10:00:00.000Z')).toBeDefined()
    expect(hoisted.probeProviderHealth).toHaveBeenCalledWith({ provider: 'openai' }, expect.any(AbortSignal))
    // A ready probe sets the buffered declared-health choice; Save commits it.
    expect((screen.getByLabelText('Declared health') as HTMLSelectElement).value).toBe('healthy')
    expect(onChange).not.toHaveBeenCalled()
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('names 501 not_configured instead of inventing a probe result', async () => {
    hoisted.probeProviderHealth.mockRejectedValueOnce(new ApiError(501, 'not_configured', 'no health probe configured for openai'))
    renderDialog(draftOf())
    await screen.findByRole('dialog', { name: 'Edit model' })
    fireEvent.click(screen.getByRole('button', { name: 'Poll health' }))
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('not_configured'))
    expect(status().textContent).toContain('No health probe is configured')
    expect(status().textContent).toContain('not_configured')
    expect(status().textContent).toContain('no health probe configured for openai')
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('names a probe error without publishing', async () => {
    hoisted.probeProviderHealth.mockRejectedValueOnce(new Error('probe timed out'))
    renderDialog(draftOf())
    await screen.findByRole('dialog', { name: 'Edit model' })
    fireEvent.click(screen.getByRole('button', { name: 'Poll health' }))
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('error'))
    expect(status().textContent).toContain('Health probe failed: probe timed out')
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })

  it('round-trips notes into the draft and the registry YAML', async () => {
    const draft = draftOf('primary chat')
    const { onChange, rerender } = renderDialog(draft)
    await screen.findByRole('dialog', { name: 'Edit model' })
    const notes = screen.getByLabelText('Notes') as HTMLTextAreaElement
    expect(notes.value).toBe('primary chat')
    expect(notes.maxLength).toBe(240)

    fireEvent.change(notes, { target: { value: 'updated note' } })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = onChange.mock.calls[0]![0] as DraftRegistry
    expect(next.models[0]!.notes).toBe('updated note')

    // The catalog round-trip restores notes, and a portable YAML copy emits it.
    expect(draftFromCatalog([{ ...MODEL, notes: 'updated note' }]).models[0]!.notes).toBe('updated note')
    // The shared yaml() quoting helper quotes a scalar containing a space.
    expect(emitRegistryYaml(next)).toContain('notes: "updated note"')

    rerender(
      <ModelDialog
        open
        draft={next}
        modelId="gpt-4o"
        targetIndex={0}
        onChange={onChange}
        onClose={vi.fn()}
      />,
    )
    expect((screen.getByLabelText('Notes') as HTMLTextAreaElement).value).toBe('updated note')
    expect(hoisted.publishRegistry).not.toHaveBeenCalled()
  })
})
