import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createRequestScope, deriveCacheNamespace } from '@aifudogs/gateway-plugin'

/** The principal every test scope carries; admission is what produces it in the shipped path (D29). */
const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }


describe('the request scope (A3)', () => {
  it('derives one scope per request', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })

    expect(first.scope.requestId).toBe('req-1')
    expect(second.scope.requestId).toBe('req-2')
    expect(first.scope).not.toBe(second.scope)
  })

  it('keeps degradations per request', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })

    first.scope.markDegraded('plugin', 'route', 'degraded')

    expect(first.scope.degradations).toHaveLength(1)
    expect(second.scope.degradations).toHaveLength(0)
  })

  it('does not let one request observe another request\'s data', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })

    first.scope.setData('secret', 'value')

    expect(first.scope.getData('secret')).toBe('value')
    expect(second.scope.getData('secret')).toBeUndefined()
  })

  it('unwinds the registrations made under the scope when it is disposed', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    let calls = 0
    handle.ctx.on('gateway/scoped', () => {
      calls++
    })

    ctx.emit('gateway/scoped')
    expect(calls).toBe(1)

    await handle.dispose()
    ctx.emit('gateway/scoped')
    expect(calls).toBe(1)
  })

  it('disables a plugin for the rest of the request', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })

    expect(handle.scope.isDisabled('plugin')).toBe(false)
    handle.scope.disable('plugin', 'failed once')
    expect(handle.scope.isDisabled('plugin')).toBe(true)
    expect(handle.scope.degradations).toHaveLength(1)
  })

  it('derives the cache namespace from the tenant and org unit', () => {
    expect(deriveCacheNamespace('acme')).toBe('acme')
    expect(deriveCacheNamespace('acme', { tenant: 'acme', roles: [], orgUnitId: 'chat' })).toBe('acme/chat')
  })
})
