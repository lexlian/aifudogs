// SPDX-License-Identifier: Apache-2.0
/**
 * The activation body's second approver survives the API boundary.
 *
 * The API forwards the operator's `--approver` to the bundle service; the
 * service owns insertion, de-duplication and the distinct-from-author check
 * for `approvals: two`. Dropping it here would make the CLI flag a no-op.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Subject } from '@aifudogs/gateway-policy'
import type { AdminAudit, ControlPlaneStore } from '../src/index.ts'
import { ControlPlaneApi } from '../src/api.ts'
import type { GatewayBundleApiPort, GatewayBundleActivationInput } from '../src/api.ts'

const ADMIN: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: [],
}

function build(onActivate: (input: GatewayBundleActivationInput) => void) {
  const activate = vi.fn(async (_version: number, input: GatewayBundleActivationInput) => {
    onActivate(input)
    return { version: 7, active: 7 }
  })
  const rollback = vi.fn(async (_version: number, input: GatewayBundleActivationInput) => {
    onActivate(input)
    return { version: 6, active: 6 }
  })
  const port = {
    activate,
    rollback,
    versions: vi.fn(async () => []),
  } as unknown as GatewayBundleApiPort
  const audit = {
    append: vi.fn(async () => {}),
    query: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  } as unknown as AdminAudit
  const api = new ControlPlaneApi({
    store: {} as ControlPlaneStore,
    audit,
    policy: {
      authorize: () => ({ allowed: true, reason: 'role_grant' }),
      effectiveScope: (_principal, orgId) => ({ orgId }),
    },
    authenticate: async (headers) => {
      const raw = headers.authorization
      return typeof raw === 'string' && raw.replace(/^Bearer\s+/i, '') === 'admin-token' ? ADMIN : undefined
    },
    gatewayBundle: port,
  })
  return { api, activate, rollback }
}

function request(path: string, body: unknown) {
  return {
    method: 'POST' as const,
    path,
    headers: { authorization: 'Bearer admin-token' },
    body,
  }
}

describe('bundle activation approver', () => {
  it('forwards a non-empty approver on activate and rollback', async () => {
    const seen: GatewayBundleActivationInput[] = []
    const { api, activate, rollback } = build(input => seen.push(input))

    const activated = await api.handle(request('/admin/bundle/versions/7/activate', {
      expectedActive: 6,
      reason: 'two-person approval',
      approver: 'reviewer@acme',
    }))
    expect(activated.status).toBe(200)
    expect(activate.mock.calls[0]?.[1]).toEqual({
      actor: 'admin@acme',
      reason: 'two-person approval',
      expectedActive: 6,
      approver: 'reviewer@acme',
    })

    const rolled = await api.handle(request('/admin/bundle/versions/6/rollback', {
      reason: 'undo',
      approver: 'reviewer@acme',
    }))
    expect(rolled.status).toBe(200)
    expect(rollback.mock.calls[0]?.[1]).toEqual({
      actor: 'admin@acme',
      reason: 'undo',
      approver: 'reviewer@acme',
    })
    expect(seen).toHaveLength(2)
  })

  it('omits an absent or blank approver and refuses a non-string one', async () => {
    const seen: GatewayBundleActivationInput[] = []
    const { api } = build(input => seen.push(input))

    expect((await api.handle(request('/admin/bundle/versions/7/activate', { reason: 'solo' }))).status).toBe(200)
    expect((await api.handle(request('/admin/bundle/versions/7/activate', { reason: 'blank', approver: '   ' }))).status).toBe(200)
    expect(seen.every(input => input.approver === undefined)).toBe(true)

    const bad = await api.handle(request('/admin/bundle/versions/7/activate', { reason: 'bad', approver: 42 }))
    expect(bad.status).toBe(400)
    expect((bad.body as { error: { code: string } }).error.code).toBe('invalid_request')
    expect(seen).toHaveLength(2)
  })
})
