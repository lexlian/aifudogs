// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { getBudgetSnapshot, verifyBudgetSnapshot } from '../src/lib/api.ts'

/**
 * The two snapshot clients. The GET is the budget section the bundle carries;
 * the POST asks the control plane to validate that section's content, sending
 * the double-submit CSRF token like every other mutation.
 */

const signed = {
  snapshot: {
    generation: 7,
    compiledAt: '2026-11-18T08:00:00.000Z',
    timezones: { acme: 'UTC' },
    tags: [],
    limits: [],
    rateLimits: [],
    exceptions: [],
  },
  contentDigest: '9f8e7d6c5b4a3210fedcba9876543210',
}

const verdict = {
  ok: true,
  generation: 7,
  counts: { tags: 0, limits: 0, rateLimits: 0, exceptions: 0 },
  contentDigest: '9f8e7d6c5b4a3210fedcba9876543210',
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.cookie = 'aifudogs_csrf=; Path=/; Max-Age=0'
})

describe('the budget snapshot clients', () => {
  it('GETs the snapshot through the generated operation', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(signed), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(getBudgetSnapshot()).resolves.toEqual(signed)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/budgets/snapshot', expect.objectContaining({
      method: 'GET',
      credentials: 'same-origin',
    }))
  })

  it('carries the same stable content digest on GET and Verify for one generation', async () => {
    const fetchMock = vi.fn(async (input: string) => new Response(
      JSON.stringify(input.endsWith('/verify') ? verdict : signed),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    const snapshotDoc = await getBudgetSnapshot()
    const result = await verifyBudgetSnapshot()
    expect(snapshotDoc.contentDigest).toBe('9f8e7d6c5b4a3210fedcba9876543210')
    expect(result.contentDigest).toBe(snapshotDoc.contentDigest)
    expect(result).not.toHaveProperty('signaturePrefix')
    expect(snapshotDoc).not.toHaveProperty('signature')
  })

  it('POSTs the verification with the same-origin CSRF token', async () => {
    document.cookie = 'aifudogs_csrf=csrf-test; Path=/'
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(verdict), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(verifyBudgetSnapshot()).resolves.toEqual(verdict)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/budgets/snapshot/verify', expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test' }),
    }))
  })

  it('surfaces the control-plane refusal of a verification', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'invalid_request', message: 'budgets are not configured on this control plane' },
    }), { status: 400, headers: { 'content-type': 'application/json' } })))

    await expect(verifyBudgetSnapshot()).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'budgets are not configured on this control plane',
    })
  })
})
