// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RETIRED_GROUP_ENDPOINTS,
  createVirtualModel,
  deleteVirtualModel,
  getVirtualModel,
  listVirtualModels,
  request,
  retiredGroupPath,
  updateVirtualModel,
} from '../src/lib/api.ts'

/**
 * The virtual-model client calls.
 *
 * The five operations come from the generated map, so this proves the method,
 * the path template, the `{id}` capture and the CSRF header the console sends.
 * The retired group paths are asserted to answer `410`, and the list reader is
 * proven to accept the v2 `groups` alias only as a read fallback.
 */

afterEach(() => {
  vi.unstubAllGlobals()
  document.cookie = 'aifudogs_csrf=; Path=/; Max-Age=0'
})

/** A JSON response with the given status. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const summary = {
  id: 'v_chat',
  models: [{ model: 'gpt-4o', providers: ['azure-us'] }],
  upstreamRouting: { strategy: 'round_robin' },
  disabled: false,
  maxAttempts: 3,
  referencingKeys: 1,
}

describe('the virtual-model client', () => {
  it('lists virtual models with GET, no CSRF header, and the v3 envelope', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({ virtualModels: [summary] }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(listVirtualModels()).resolves.toEqual({ virtualModels: [summary] })
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/virtual-models', expect.objectContaining({ method: 'GET' }))
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty('headers.x-csrf-token')
    // The retired collection path is never called by the console.
    expect(fetchMock.mock.calls.map(call => call[0])).not.toContain(RETIRED_GROUP_ENDPOINTS.collection)
  })

  it('accepts a bare list and the legacy `groups` alias only as a read fallback', async () => {
    const bare = vi.fn(async () => json([summary]))
    vi.stubGlobal('fetch', bare)
    await expect(listVirtualModels()).resolves.toEqual({ virtualModels: [summary] })

    const legacy = vi.fn(async () => json({ groups: [summary] }))
    vi.stubGlobal('fetch', legacy)
    await expect(listVirtualModels()).resolves.toEqual({ virtualModels: [summary] })

    // A v3 response wins over a stale alias beside it.
    const both = vi.fn(async () => json({ virtualModels: [], groups: [summary] }))
    vi.stubGlobal('fetch', both)
    await expect(listVirtualModels()).resolves.toEqual({ virtualModels: [] })
  })

  it('reads one virtual model through the id template and flattens the detail envelope', async () => {
    const virtualModel = { id: 'v_chat', models: [{ model: 'chat-model', providers: ['p1'] }], disabled: false, maxAttempts: 2 }
    const impact = { referencingKeys: 1, keys: [], emptyModels: [], emptyOperations: [] }
    const keys = [{ keyId: 'key_1', models: [], virtualModels: ['v_chat'], operations: ['chat:complete'], pairsAfter: [], operationsAfter: [], droppedDirectRefs: [] }]
    const fetchMock = vi.fn(async () => json({ virtualModel, impact, keys }))
    vi.stubGlobal('fetch', fetchMock)

    // The server nests the membership and keeps impact/keys beside it; the
    // reader returns one flat record either way.
    await expect(getVirtualModel('v_chat')).resolves.toEqual({ ...virtualModel, impact, keys })
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/virtual-models/v_chat', expect.objectContaining({ method: 'GET' }))
  })

  it('accepts a flat detail body unchanged', async () => {
    const flat = { id: 'v_chat', models: [], disabled: false }
    vi.stubGlobal('fetch', vi.fn(async () => json(flat)))

    await expect(getVirtualModel('v_chat')).resolves.toEqual(flat)
  })

  it('escapes the id in the path', async () => {
    const fetchMock = vi.fn(async () => json({ id: 'v_chat', models: [], disabled: false }))
    vi.stubGlobal('fetch', fetchMock)

    await getVirtualModel('v chat')
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/virtual-models/v%20chat', expect.objectContaining({ method: 'GET' }))
  })

  it('PUTs a virtual-model edit with the strategy and the double-submit CSRF token', async () => {
    document.cookie = 'aifudogs_csrf=csrf-vm; Path=/'
    const fetchMock = vi.fn(async () => json({ accepted: true, generation: 8, virtualModel: { id: 'v_chat' }, impact: {} }))
    vi.stubGlobal('fetch', fetchMock)
    const input = {
      models: [{ model: 'gpt-4o', providers: ['azure-us'] }],
      upstreamRouting: { strategy: 'round_robin' as const },
      maxAttempts: 3,
    }

    await updateVirtualModel('v_chat', input)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/virtual-models/v_chat', expect.objectContaining({
      method: 'PUT',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-csrf-token': 'csrf-vm' }),
      body: JSON.stringify(input),
    }))
  })

  it('POSTs a virtual-model create to the collection route with the CSRF token', async () => {
    document.cookie = 'aifudogs_csrf=csrf-vm; Path=/'
    const fetchMock = vi.fn(async () => json({
      accepted: true,
      generation: 9,
      virtualModel: { id: 'v_new', models: [{ model: 'gpt-4o' }], disabled: false },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const input = { id: 'v_new', models: [{ model: 'gpt-4o' }], upstreamRouting: { strategy: 'disabled' as const } }

    await createVirtualModel(input)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/virtual-models', expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-csrf-token': 'csrf-vm' }),
      body: JSON.stringify(input),
    }))
  })

  it('surfaces a duplicate-id refusal from the create route', async () => {
    document.cookie = 'aifudogs_csrf=csrf-vm; Path=/'
    vi.stubGlobal('fetch', vi.fn(async () => json({
      error: {
        code: 'invalid_request',
        message: 'a virtual model with the id "v_chat" already exists',
        details: { code: 'virtual_model_exists', id: 'v_chat' },
      },
    }, 400)))

    await expect(createVirtualModel({ id: 'v_chat', models: [{ model: 'gpt-4o' }] }))
      .rejects.toMatchObject({
        status: 400,
        code: 'invalid_request',
        detailCode: 'virtual_model_exists',
      })
  })

  it('DELETEs the virtual model and surfaces the named refusal', async () => {
    document.cookie = 'aifudogs_csrf=csrf-vm; Path=/'
    vi.stubGlobal('fetch', vi.fn(async () => json({
      error: { code: 'virtual_model_referenced', message: 'the virtual model "v_chat" is still referenced by 1 key(s): key_1' },
    }, 400)))

    await expect(deleteVirtualModel('v_chat')).rejects.toMatchObject({
      status: 400,
      code: 'virtual_model_referenced',
    })
  })

  it('surfaces the retired group paths as 410, never as an empty list', async () => {
    const fetchMock = vi.fn(async () => json({
      error: { code: 'gone', message: 'the model-group API was retired; use /admin/api/admin/registry/virtual-models' },
    }, 410))
    vi.stubGlobal('fetch', fetchMock)

    await expect(request(retiredGroupPath())).rejects.toMatchObject({ status: 410, code: 'gone' })
    await expect(request(retiredGroupPath('grp_chat'))).rejects.toMatchObject({ status: 410 })
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/groups', expect.objectContaining({ method: 'GET' }))
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/groups/grp_chat', expect.objectContaining({ method: 'GET' }))
  })
})
