// SPDX-License-Identifier: Apache-2.0
/**
 * D29 — the request scope's tenant is the principal's, never a wire value.
 *
 * Admission mints the principal from the transport before the scope exists and
 * every request-path caller passes `tenant: principal.tenant`. A caller that
 * tried to move a request into another tenant (a header, a model prefix, a body
 * field) must be refused loudly, not silently reassigned: a scope that says one
 * tenant while its principal says another would let isolation be decided by the
 * wire.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createRequestScope } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-plugin'

const acme: Principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

describe('the request scope binds tenant to the principal (D29)', () => {
  it('refuses a tenant that disagrees with the principal', async () => {
    const ctx = new Context()
    await expect(createRequestScope(ctx, {
      requestId: 'req-attacker',
      tenant: 'attacker',
      principal: acme,
    })).rejects.toThrow(/tenant "attacker" does not match principal tenant "acme"/)
  })

  it('derives the scope tenant from the principal when they agree', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, {
      requestId: 'req-legitimate',
      tenant: 'acme',
      principal: acme,
    })
    try {
      expect(handle.scope.tenant).toBe('acme')
      expect(handle.scope.principal).toBe(acme)
      expect(handle.scope.cacheNamespace).toBe('acme')
    } finally {
      await handle.dispose()
    }
  })

  it('keeps a principal-less fixture scoped to its explicit tenant', async () => {
    // The bench scripts and a few support fixtures still mint a scope without
    // a principal; the binding must not break them (least disruptive fix).
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-fixture', tenant: 'fixture' })
    try {
      expect(handle.scope.tenant).toBe('fixture')
    } finally {
      await handle.dispose()
    }
  })
})
