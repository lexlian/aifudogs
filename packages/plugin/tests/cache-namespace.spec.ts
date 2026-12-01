// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createRequestScope, deriveCacheNamespace } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-plugin'

/**
 * One namespace derivation, owned by the scope.
 *
 * `createRequestScope` derives from `(tenant, principal)` on every path. A
 * fixture that wants a different namespace builds a different principal; no
 * call site passes an override, so a future rule applied to the one derivation
 * cannot silently miss the admission path or the fixtures.
 */

const principalOf = (orgUnitId?: string): Principal => ({
  tenant: 'acme',
  roles: ['developer'],
  ...(orgUnitId === undefined ? {} : { orgUnitId }),
})

/** A spread of tenants, org units and the root case — the D81 grammar. */
const principals: ReadonlyArray<readonly [string, Principal]> = [
  ['no org unit', principalOf()],
  ['org unit equals tenant', principalOf('acme')],
  ['one node', principalOf('chat')],
  ['tenant-defined kind', principalOf('apac/eng-bridge')],
  ['empty org unit', principalOf('')],
]

describe('one cache namespace derivation', () => {
  it.each(principals)('derives the fixture scope namespace for %s', async (_label, principal) => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-ns', tenant: principal.tenant, principal })
    expect(handle.scope.cacheNamespace).toBe(deriveCacheNamespace(handle.scope.tenant, handle.scope.principal))
    await handle.dispose()
  })

  it('keeps two credentials in different nodes isolated', async () => {
    const ctx = new Context()
    const chat = await createRequestScope(ctx, { requestId: 'chat', tenant: 'acme', principal: principalOf('chat') })
    const billing = await createRequestScope(ctx, { requestId: 'billing', tenant: 'acme', principal: principalOf('billing') })
    expect(chat.scope.cacheNamespace).toBe('acme/chat')
    expect(billing.scope.cacheNamespace).toBe('acme/billing')
    expect(chat.scope.cacheNamespace).not.toBe(billing.scope.cacheNamespace)
    await chat.dispose()
    await billing.dispose()
  })

  it('leaves exactly one request-path derivation, in createRequestScope', () => {
    const scopeSource = readFileSync(fileURLToPath(new URL('../src/scope.ts', import.meta.url)), 'utf8')
    const admissionSource = readFileSync(fileURLToPath(new URL('../../http/src/admission.ts', import.meta.url)), 'utf8')
    // No override option is left on the scope's public surface.
    expect(scopeSource).not.toContain('cacheNamespace?: string')
    // The only request-path call is inside createRequestScope itself.
    expect(scopeSource.match(/deriveCacheNamespace\(options\./g) ?? []).toHaveLength(1)
    // Admission delegates: it no longer imports or calls the derivation.
    expect(admissionSource).not.toContain('deriveCacheNamespace')
    expect(admissionSource).toContain('createRequestScope(')
  })
})
