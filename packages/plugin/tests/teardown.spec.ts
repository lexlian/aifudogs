import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'

describe('plugin lifetime', () => {
  it('unwinds a plugin\'s registrations when it is unloaded', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const log: string[] = []
    const unload = runtime.use(definePlugin({
      name: 'temporary',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          log.push('temporary')
        })
      },
    }))

    expect(runtime.plan('route')).toHaveLength(0)

    await runtime.ready()
    expect(runtime.plan('route')).toHaveLength(1)

    unload()
    await runtime.ready()

    expect(runtime.plan('route')).toHaveLength(0)
  })

  it('rejects a second plugin with the same name', () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const plugin = definePlugin({ name: 'only-once', phase: 'route', apply() { /* no contributions */ } })
    runtime.use(plugin)

    expect(() => runtime.use(plugin)).toThrow(/already registered/)
  })

  it('rejects an invalid phase declaration at registration', () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const plugin = definePlugin({ name: 'broken', phase: 'route', apply() { /* no contributions */ } })
    // A plugin whose declaration was mutated after validation is rejected by
    // the runtime, which is the enforcement point.
    const broken = { ...plugin, phases: ['route', 'auth'] as const }

    expect(() => runtime.use(broken)).toThrow(/must not follow/)
  })

  it('keeps the runtime\'s state behind the injected interface', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.state.increment('requests')

    expect(runtime.state.get('requests')).toBe(1)
  })

  it('reserves and settles budget through the state interface', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const reservation = await runtime.state.reserve('team-a', 100)

    expect(reservation.settled).toBe(false)
    await runtime.state.settle(reservation, 40)
    expect(reservation.settled).toBe(true)
    expect(reservation.amount).toBe(40)
  })

  it('gives each request its own scope', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme' })

    expect(handle.scope.tenant).toBe('acme')
    expect(runtime.registeredPlugins).toHaveLength(0)
  })
})
