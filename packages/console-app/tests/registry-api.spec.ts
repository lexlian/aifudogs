// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { getPriceCatalog, publishRegistry } from '../src/lib/api.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  document.cookie = 'aifudogs_csrf=; Path=/; Max-Age=0'
})

describe('the registry publish client', () => {
  it('POSTs the complete candidate with the same-origin CSRF token', async () => {
    document.cookie = 'aifudogs_csrf=csrf-test; Path=/'
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true, generation: 12 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const candidate = {
      providers: [{ id: 'openai', protocol: 'openai' as const, baseUrl: 'https://api.example.test/v1', credentialRef: 'OPENAI_API_KEY' }],
      models: [{ id: 'gpt-4o', capabilities: ['chat'], tiers: ['balanced'], targets: [{ provider: 'openai', weight: 1 }] }],
    }

    await expect(publishRegistry(candidate)).resolves.toEqual({ accepted: true, generation: 12 })
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/registry/bundle', expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test' }),
      body: JSON.stringify(candidate),
    }))
  })

  it('surfaces the control plane validation rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'invalid_request', message: 'the model needs at least one capability' },
    }), { status: 400, headers: { 'content-type': 'application/json' } })))

    await expect(publishRegistry({ providers: [], models: [] })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'the model needs at least one capability',
    })
  })
})

describe('the price catalog read client', () => {
  it('GETs the active price section without a CSRF token', async () => {
    const body = { generation: 4, source: 'bundle', stale: false, skus: ['openai:gpt-4o:-:-:text'] }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(getPriceCatalog()).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/price-catalog', expect.objectContaining({
      method: 'GET',
      credentials: 'same-origin',
    }))
    expect(fetchMock.mock.calls[0]![1]?.headers).not.toHaveProperty('x-csrf-token')
  })
})
