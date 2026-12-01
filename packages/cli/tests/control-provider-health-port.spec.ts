// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '@aifudogs/gateway-registry'
import { providerHealthPort } from '../src/control.ts'

/** A provider with a probe configured in registry.yaml. */
const OMLX: ModelProvider = {
  id: 'omlx',
  protocol: 'openai',
  baseUrl: 'http://127.0.0.1:8000/v1',
  headers: { 'x-runtime': 'local' },
  probe: {
    enabled: true,
    healthPath: '/ready',
    required: true,
    timeoutMs: 900,
  },
}

function fetchMock(status = 200) {
  return vi.fn(async () => new Response(null, { status }))
}

describe('control-plane provider-health adapter', () => {
  it('resolves the provider id server-side and dials the configured health path', async () => {
    const fetch = fetchMock(200)
    const port = providerHealthPort({ providers: () => [OMLX], fetch: fetch as unknown as typeof fetch })

    const report = await port({ provider: 'omlx' })

    expect(report?.provider).toBe('omlx')
    expect(report?.state).toBe('ready')
    expect(report?.required).toBe(true)
    expect(report?.detail).toContain('http 200')
    expect(Number.isNaN(Date.parse(report!.checkedAt))).toBe(false)

    // The only request field is an id; the URL comes from the loaded registry.
    expect(fetch).toHaveBeenCalledTimes(1)
    const dialed = fetch.mock.calls[0]![0] as string
    expect(dialed).toBe('http://127.0.0.1:8000/ready')
    expect(dialed).not.toContain('/v1')
    const init = fetch.mock.calls[0]![1] as RequestInit
    expect((init.headers as Record<string, string>)['x-runtime']).toBe('local')
    expect(JSON.stringify(report)).not.toContain('healthPath')
    expect(JSON.stringify(report)).not.toContain('baseUrl')
  })

  it('uses registry.yaml probe config when a published bundle replaced the provider list', async () => {
    const fetch = fetchMock(200)
    // A signed bundle carries endpoint facts but never a probe block — the
    // exact shape of the generation a publish installs.
    const published = {
      id: 'omlx', protocol: 'openai' as const, baseUrl: 'http://127.0.0.1:8000/v1',
    }
    const port = providerHealthPort({
      providers: () => [published],
      configuredProviders: () => [OMLX],
      fetch: fetch as unknown as typeof fetch,
    })

    const report = await port({ provider: 'omlx' })

    expect(report?.state).toBe('ready')
    expect(report?.required).toBe(true)
    expect((fetch.mock.calls[0]![0] as string)).toBe('http://127.0.0.1:8000/ready')
  })

  it('probes fresh on every call — no readiness TTL cache behind "poll now"', async () => {
    const fetch = fetchMock(200)
    const port = providerHealthPort({ providers: () => [OMLX], fetch: fetch as unknown as typeof fetch })

    await port({ provider: 'omlx' })
    await port({ provider: 'omlx' })

    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('carries a 503 through as the named loading state', async () => {
    const fetch = fetchMock(503)
    const port = providerHealthPort({ providers: () => [OMLX], fetch: fetch as unknown as typeof fetch })

    const report = await port({ provider: 'omlx' })

    expect(report?.state).toBe('loading')
    expect(report?.detail).toContain('503')
  })

  it('reports a disabled probe as skipped rather than fabricating a state', async () => {
    const fetch = fetchMock()
    const port = providerHealthPort({
      providers: () => [{ ...OMLX, probe: { ...OMLX.probe, enabled: false } }],
      fetch: fetch as unknown as typeof fetch,
    })

    const report = await port({ provider: 'omlx' })

    expect(report?.state).toBe('skipped')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('yields undefined — a 501 at the route — when the provider has no probe to run', async () => {
    const fetch = fetchMock()
    const port = providerHealthPort({
      providers: () => [
        { id: 'mock', protocol: 'openai' },
        { id: 'bare', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1' },
      ],
      fetch: fetch as unknown as typeof fetch,
    })

    expect(await port({ provider: 'unknown' })).toBeUndefined()
    expect(await port({ provider: 'mock' })).toBeUndefined()
    expect(await port({ provider: 'bare' })).toBeUndefined()

    // A console-added provider has bundle facts but no registry.yaml probe.
    const publishedOnly = providerHealthPort({
      providers: () => [{ id: 'bare', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1' }],
      configuredProviders: () => [],
      fetch: fetch as unknown as typeof fetch,
    })
    expect(await publishedOnly({ provider: 'bare' })).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })
})
