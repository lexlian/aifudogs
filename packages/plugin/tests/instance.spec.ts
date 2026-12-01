import { Context } from '@aifudogs/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { describe, expect, it } from 'vitest'
import { createRequestScope } from '@aifudogs/gateway-plugin'

/** The principal every test scope carries; admission is what produces it in the shipped path (D29). */
const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

/**
 * The Cordis instance boundary the scope filter depends on.
 *
 * These cases drive `dsh-scope`'s `scopeTarget` primitive directly — the same
 * contract `requestEventTarget` wraps — so the unit suite proves the property
 * without leaning on the plugin's test/support seam. The helper itself stays
 * for the built-artefact integration suite, which has no source-level aliases.
 */
describe('the Cordis instance boundary', () => {
  it('routes a request\'s events to that request\'s listeners only', async () => {
    const ctx = new Context()
    const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })

    const seen: string[] = []
    first.ctx.on('gateway/request-event', () => {
      seen.push('first')
    })
    second.ctx.on('gateway/request-event', () => {
      seen.push('second')
    })

    // The carrier is the dispatch's `thisArg`, so it is the filter every
    // listener is tested against. A listener owned by another request's
    // scope is excluded.
    ctx.emit(scopeTarget(ctx, first.key) as Context, 'gateway/request-event')

    expect(seen).toEqual(['first'])
    await first.dispose()
    await second.dispose()
  })

  it('keeps one Cordis instance across the scope primitive and the gateway', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })

    // `Context.is` is brand-checked with a global symbol, so it passes even
    // across two instances; the scope filter's symbol key would not. A
    // scoped dispatch proves the scope primitive and the gateway agree.
    expect(Context.is(handle.ctx)).toBe(true)

    let delivered = 0
    handle.ctx.on('gateway/instance-check', () => {
      delivered++
    })
    ctx.emit(scopeTarget(ctx, handle.key) as Context, 'gateway/instance-check')

    expect(delivered).toBe(1)
    await handle.dispose()
  })
})
