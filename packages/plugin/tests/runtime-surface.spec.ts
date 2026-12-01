import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createMemoryStateService,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-plugin'

/** The principal every test scope carries; admission is what produces it in the shipped path (D29). */
const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }


/** A request the runtime can run. */
function request(requestId: string): GatewayRequest {
  return {
    requestId,
    model: 'mock-chat',
    messages: [],
    stream: false,
    metadata: new Map(),
  }
}

function thrower(name: string): ReturnType<typeof definePlugin> {
  return definePlugin({
    name,
    phase: 'route',
    onError: 'fail-open',
    apply(_ctx, hooks) {
      hooks.on('route', () => {
        throw new Error(`${name} exploded`)
      })
    },
  })
}

describe('the Envoy-shaped failure-policy surface', () => {
  it('lets a route override a plugin\'s declared policy', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(thrower('lax'))
    // The route protects itself: on this route the plugin fails closed.
    runtime.setRouteOverride('payments', 'lax', 'fail-closed')

    const open = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(open.scope, request('req-1'), undefined, { route: 'default' })

    const protectedRoute = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
    await expect(runtime.run(protectedRoute.scope, request('req-2'), undefined, { route: 'payments' }))
      .rejects.toThrow(/failed in phase "route"/)
  })

  it('counts failure-mode-allowed outcomes per plugin', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(thrower('lax'))
    runtime.use(definePlugin({
      name: 'strict',
      phase: 'upstream',
      onError: 'fail-closed',
      apply(_ctx, hooks) {
        hooks.on('upstream', () => {
          throw new Error('strict exploded')
        })
      },
    }))

    for (let index = 0; index < 3; index++) {
      const handle = await createRequestScope(ctx, { requestId: `req-${index}`, tenant: 'acme', principal })
      try {
        await runtime.run(handle.scope, request(`req-${index}`))
      } catch {
        // the strict plugin fails the request; that is its declared policy
      }
    }

    expect(runtime.failureModeAllowed('lax')).toBe(3)
    expect(runtime.failureModeAllowed('strict')).toBe(0)
  })

  it('records per-phase latency spans in the access log', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'slow',
      phase: 'auth',
      apply(_ctx, hooks) {
        hooks.on('auth', () => {
          // ~5ms of work so the span has a measurable duration.
          const end = Date.now() + 5
          while (Date.now() < end) { /* busy wait */ }
        })
      },
    }))

    // The `auth` phase runs through admission, before the scope exists (D29).
    const admission = await runtime.admit({
      requestId: 'req-1',
      headers: {},
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    }, { route: 'chat' })
    expect(admission.ok).toBe(false)

    const spans = runtime.phaseSpans()
    expect(spans).toHaveLength(1)
    expect(spans[0]?.plugin).toBe('slow')
    expect(spans[0]?.phase).toBe('auth')
    expect(spans[0]?.route).toBe('chat')
    expect(spans[0]?.outcome).toBe('ok')
    expect(spans[0]?.durationMs).toBeGreaterThanOrEqual(4)
  })

  it('records a failure span with the outcome and error', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(thrower('lax'))

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'))

    const spans = runtime.phaseSpans()
    expect(spans).toHaveLength(1)
    expect(spans[0]?.outcome).toBe('fail-open')
    expect(spans[0]?.error).toBe('lax exploded')
  })

  it('feeds the plugin-error counter into the state service', async () => {
    const ctx = new Context()
    const state = createMemoryStateService()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
    runtime.use(thrower('lax'))

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'))

    expect(await state.get('gateway_plugin_error_total:lax')).toBe(1)
    expect(await state.get('gateway_plugin_degraded_allowed_total:lax')).toBe(1)
  })
})
