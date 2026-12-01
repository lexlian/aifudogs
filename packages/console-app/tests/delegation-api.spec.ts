// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { deleteDelegation } from '../src/lib/api.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  document.cookie = 'aifudogs_csrf=; Path=/; Max-Age=0'
})

describe('the delegation revoke client', () => {
  it('DELETEs one delegation with the same-origin CSRF token', async () => {
    document.cookie = 'aifudogs_csrf=csrf-test; Path=/'
    const result = {
      deleted: true,
      delegationId: 'dlg_ml',
      bundle: { generation: 'gen_2_test', version: 2 },
    }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(deleteDelegation('dlg_ml')).resolves.toEqual(result)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/delegations/dlg_ml', expect.objectContaining({
      method: 'DELETE',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-csrf-token': 'csrf-test' }),
    }))
  })

  it('accepts an already-absent 200 without assuming a bundle was produced', async () => {
    const result = { deleted: false, delegationId: 'dlg_missing' }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(deleteDelegation('dlg_missing')).resolves.toEqual(result)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/admin/delegations/dlg_missing', expect.objectContaining({
      method: 'DELETE',
    }))
  })
})
