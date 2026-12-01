// SPDX-License-Identifier: Apache-2.0
/** The budget scenario provisions its own limits and always tears them down. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { provisionBudget } from '../lib/budget-provision.ts'

interface Sent {
  path: string
  method: string
  body?: unknown
}

function stubAdmin(responses: Record<string, unknown>): { sent: Sent[] } {
  const sent: Sent[] = []
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input)
    sent.push({
      path,
      method: init?.method ?? 'GET',
      ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) as unknown }),
    })
    const key = `${init?.method ?? 'GET'} ${path.split('/admin/api/admin')[1] ?? ''}`
    const body = responses[key] ?? {}
    return { ok: true, status: 200, text: async () => JSON.stringify(body) } as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return { sent }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('perf budget provisioning', () => {
  it('creates a tag, limits, a key, and deletes them on cleanup', async () => {
    const { sent } = stubAdmin({
      'POST /budgets/tags': { id: 'bt-1' },
      'POST /budgets/limits': { id: 'lim-1' },
      'POST /budgets/rate-limits': { id: 'rl-1' },
      'POST /keys': { plaintext: 'sk-perf-1', record: { id: 'key-1' } },
    })

    const provisioning = await provisionBudget({
      controlUrl: 'http://127.0.0.1:9080',
      adminKey: 'admin-token',
      tag: 'perf-tag',
      modelAddress: 'mock/mock-chat',
      warnUsd: 0.01,
      hardUsd: 1,
      rpm: 2,
      tpm: 100,
    })

    expect(provisioning.key).toBe('sk-perf-1')
    expect(provisioning.tagId).toBe('bt-1')
    expect(sent.map(entry => entry.method)).toEqual(['POST', 'POST', 'POST', 'POST'])
    const limitBody = sent[1]?.body as Record<string, unknown>
    expect(limitBody).toMatchObject({
      targetKind: 'budget_tag', targetId: 'bt-1', window: 'daily',
      warnMicros: 10_000, hardMicros: 1_000_000,
    })
    const keyBody = sent[3]?.body as Record<string, unknown>
    expect(keyBody).toMatchObject({ models: ['mock/mock-chat'], budgetTags: ['bt-1'] })

    await provisioning.cleanup()
    const deleted = sent.filter(entry => entry.method === 'DELETE').map(entry => entry.path)
    expect(deleted).toEqual([
      'http://127.0.0.1:9080/admin/api/admin/keys/key-1',
      'http://127.0.0.1:9080/admin/api/admin/budgets/rate-limits/rl-1',
      'http://127.0.0.1:9080/admin/api/admin/budgets/limits/lim-1',
      'http://127.0.0.1:9080/admin/api/admin/budgets/tags/bt-1',
    ])
  })

  it('omits limits that were not requested', async () => {
    const { sent } = stubAdmin({
      'POST /budgets/tags': { id: 'bt-2' },
      'POST /keys': { plaintext: 'sk-perf-2' },
    })
    await provisionBudget({
      controlUrl: 'http://127.0.0.1:9080',
      adminKey: 'admin-token',
      tag: 'perf-tag-2',
      modelAddress: 'mock/mock-chat',
    })
    expect(sent.filter(entry => entry.path.includes('/budgets/')).map(entry => entry.path)).toHaveLength(1)
  })

  it('cleans up a partially created setup when key issuance fails', async () => {
    const { sent } = stubAdmin({
      'POST /budgets/tags': { id: 'bt-3' },
      'POST /keys': { error: { code: 'forbidden' } },
    })
    stubFailureFor('POST /keys', 403)
    await expect(provisionBudget({
      controlUrl: 'http://127.0.0.1:9080',
      adminKey: 'admin-token',
      tag: 'perf-tag-3',
      modelAddress: 'mock/mock-chat',
      warnUsd: 0.01,
    })).rejects.toThrow(/budget provisioning failed/)
    expect(sent.some(entry => entry.method === 'DELETE' && entry.path.includes('/budgets/tags/bt-3'))).toBe(true)
  })
})

/** Flip one route to a failing response while keeping the recorded call log. */
function stubFailureFor(route: string, status: number): void {
  const current = globalThis.fetch as unknown as (input: string, init?: RequestInit) => Promise<Response>
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input).split('/admin/api/admin')[1] ?? ''}`
    if (key === route) {
      return { ok: false, status, text: async () => JSON.stringify({ error: { code: 'forbidden', message: 'nope' } }) } as Response
    }
    return current(input, init)
  })
}
