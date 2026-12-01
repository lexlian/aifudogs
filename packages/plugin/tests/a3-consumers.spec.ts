import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createRequestScope } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-plugin'

/**
 * The A3 spike's three consumers.
 *
 * The spike scoped a request to exactly three things: the principal chain,
 * the budget reservation handle, and the cache namespace. The scope carries
 * all three, and each is per-request — one request cannot read another's
 * principal, reservation, or namespace.
 */

const principal: Principal = {
  tenant: 'acme',
  organization: 'acme',
  orgUnitId: 'chat',
  path: 'acme/eng/gateway/chat',
  keyId: 'key-1',
  roles: ['admin'],
}

describe('the A3 consumers', () => {
  it('carries the principal chain per request', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, {
      requestId: 'req-1',
      tenant: 'acme', principal })
    const second = await createRequestScope(ctx, {
      requestId: 'req-2',
      tenant: 'acme',
      principal: { ...principal, keyId: 'key-2', orgUnitId: 'billing', path: 'acme/eng/billing' },
    })

    expect(first.scope.principal?.keyId).toBe('key-1')
    expect(first.scope.principal?.orgUnitId).toBe('chat')
    expect(second.scope.principal?.keyId).toBe('key-2')
    // The cache namespace is derived from the principal's org unit, so the
    // two requests are already isolated from each other.
    expect(first.scope.cacheNamespace).toBe('acme/chat')
    expect(second.scope.cacheNamespace).toBe('acme/billing')
    expect(first.scope.cacheNamespace).not.toBe(second.scope.cacheNamespace)
  })

  it('carries a distinct budget reservation handle per request', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, {
      requestId: 'req-1',
      tenant: 'acme',
      budget: { id: 'res_1', scope: 'team-a', amount: 100, settled: false }, principal })
    const second = await createRequestScope(ctx, {
      requestId: 'req-2',
      tenant: 'acme',
      budget: { id: 'res_2', scope: 'team-b', amount: 50, settled: false }, principal })

    expect(first.scope.budget?.id).toBe('res_1')
    expect(first.scope.budget?.scope).toBe('team-a')
    expect(second.scope.budget?.id).toBe('res_2')
    expect(second.scope.budget?.amount).toBe(50)
    expect(first.scope.budget).not.toBe(second.scope.budget)
  })

  it('scopes the cache namespace to the tenant and org unit', async () => {
    const ctx = new Context()
    const tenant = await createRequestScope(ctx, {
      requestId: 'req-1',
      tenant: 'acme',
      principal: { tenant: 'acme', principalId: 'tenant-wide', roles: ['developer'] },
    })
    const application = await createRequestScope(ctx, {
      requestId: 'req-2',
      tenant: 'acme',
      principal,
    })

    expect(tenant.scope.cacheNamespace).toBe('acme')
    expect(application.scope.cacheNamespace).toBe('acme/chat')
  })

  it('disposes each request\'s scope independently', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })

    let firstEvents = 0
    let secondEvents = 0
    first.ctx.on('gateway/request-events', () => {
      firstEvents++
    })
    second.ctx.on('gateway/request-events', () => {
      secondEvents++
    })

    await first.dispose()
    ctx.emit('gateway/request-events')
    expect(firstEvents).toBe(0)
    expect(secondEvents).toBe(1)
  })
})
