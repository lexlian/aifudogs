// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest'
import { DISCOVERY_WARNING } from '../src/commands/registry-discover.ts'
import { providerModelsPort } from '../src/control.ts'

describe('control-plane provider discovery adapter', () => {
  it('resolves the credential reference server-side and returns ids only', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'gemma-4-e4b-it-4bit', owned_by: 'omlx', max_model_len: 8192 },
        { id: '' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const secret = 'sk-server-only-value'
    const port = providerModelsPort({
      fetch: fetchMock as unknown as typeof fetch,
      env: { OMLX_API_KEY: secret },
    })

    const report = await port({
      id: 'omlx',
      baseUrl: 'http://127.0.0.1:8000/v1',
      credentialRef: 'OMLX_API_KEY',
    })

    expect(report).toEqual({
      provider: 'omlx',
      baseUrl: 'http://127.0.0.1:8000/v1',
      models: [{ id: 'gemma-4-e4b-it-4bit', ownedBy: 'omlx', maxModelLen: 8192 }],
      capabilitiesInferred: false,
      warning: DISCOVERY_WARNING,
    })
    // The browser sent a reference; only the server turns it into a header.
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${secret}`)
    const wire = JSON.stringify(report)
    expect(wire).not.toContain('credentialRef')
    expect(wire).not.toContain(secret)
    expect(wire).not.toContain('capabilities":')
  })

  it('lets a failed discovery surface so the route can name it upstream_error', async () => {
    const port = providerModelsPort({ env: {} })
    await expect(port({
      id: 'omlx',
      baseUrl: 'http://127.0.0.1:8000/v1',
      credentialRef: 'OMLX_API_KEY',
    })).rejects.toThrow(/OMLX_API_KEY/)
  })
})
