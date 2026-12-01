import { Context } from '@aifudogs/cordis'
import { GatewayError } from '@aifudogs/gateway-core'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { FailurePolicy, GatewayRequest } from '@aifudogs/gateway-plugin'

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

/** A plugin that throws when its phase runs. */
function thrower(name: string, policy: FailurePolicy | undefined, log: string[]): ReturnType<typeof definePlugin> {
  return definePlugin({
    name,
    phase: 'route',
    ...(policy ? { onError: policy } : {}),
    apply(_ctx, hooks) {
      hooks.on('route', () => {
        log.push(name)
        throw new Error(`${name} exploded`)
      })
    },
  })
}

describe('the failure policy', () => {
  it('fails the request when the policy is fail-closed', async () => {
    const ctx = new Context()
    const sink = createMemoryErrorSink()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    const log: string[] = []
    runtime.use(thrower('boom', 'fail-closed', log))

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-1'))).rejects.toThrow(GatewayError)

    expect(sink.reports).toHaveLength(1)
    expect(sink.reports[0]?.plugin).toBe('boom')
    expect(sink.reports[0]?.phase).toBe('route')
    expect(sink.reports[0]?.policy).toBe('fail-closed')
    expect(sink.reports[0]?.deliberate).toBe(false)
    expect(handle.scope.degradations).toHaveLength(0)
  })

  it('marks a deliberate GatewayError so a decision is not counted as a fault', async () => {
    const ctx = new Context()
    const sink = createMemoryErrorSink()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    runtime.use(definePlugin({
      name: 'policy',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          throw new GatewayError('forbidden', 'the policy denied the request')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-0', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-0'))).rejects.toMatchObject({ code: 'forbidden' })

    expect(sink.reports).toHaveLength(1)
    expect(sink.reports[0]?.policy).toBe('fail-closed')
    expect(sink.reports[0]?.deliberate).toBe(true)
  })

  it('continues the request and records the degradation when the policy is fail-open', async () => {
    const ctx = new Context()
    const sink = createMemoryErrorSink()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    const log: string[] = []
    runtime.use(thrower('boom', 'fail-open', log))
    runtime.use(definePlugin({
      name: 'after',
      phase: 'upstream',
      apply(_ctx, hooks) {
        hooks.on('upstream', () => {
          log.push('after')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-2'))

    expect(log).toEqual(['boom', 'after'])
    expect(handle.scope.degradations).toHaveLength(1)
    expect(handle.scope.degradations[0]?.plugin).toBe('boom')
    expect(sink.reports[0]?.policy).toBe('fail-open')
  })

  it('disables the plugin for the rest of the request when the policy is skip', async () => {
    const ctx = new Context()
    const sink = createMemoryErrorSink()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    const log: string[] = []
    const plugin = thrower('boom', 'skip', log)
    runtime.use(plugin)
    runtime.use(definePlugin({
      name: 'later',
      phase: 'upstream',
      apply(_ctx, hooks) {
        hooks.on('upstream', () => {
          log.push('later')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-3', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-3'))

    expect(log).toEqual(['boom', 'later'])
    expect(handle.scope.isDisabled('boom')).toBe(true)
    expect(sink.reports[0]?.policy).toBe('skip')
  })

  it('defaults to fail-closed when a plugin declares no policy', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const log: string[] = []
    runtime.use(thrower('boom', undefined, log))

    const handle = await createRequestScope(ctx, { requestId: 'req-4', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-4'))).rejects.toThrow(GatewayError)
  })

  it('does not let a throwing plugin starve the listeners behind it', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const log: string[] = []
    runtime.use(thrower('boom', 'fail-open', log))
    runtime.use(definePlugin({
      name: 'policy',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          log.push('policy')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-5', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-5'))

    expect(log).toEqual(['boom', 'policy'])
  })

  it('applies a per-phase policy', async () => {
    const ctx = new Context()
    const sink = createMemoryErrorSink()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    runtime.use(definePlugin({
      name: 'per-phase',
      phases: ['route', 'audit'],
      onError: { route: 'fail-open', audit: 'fail-closed' },
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          throw new Error('route exploded')
        })
        hooks.on('audit', () => {
          throw new Error('audit exploded')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-6', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-6'))).rejects.toThrow(/audit exploded/)
    expect(sink.reports.map(report => report.phase)).toEqual(['route', 'audit'])
  })

  it('reports a contained failure with the request id', async () => {
    const ctx = new Context()
    const sink = createMemoryErrorSink()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    const log: string[] = []
    runtime.use(thrower('boom', 'fail-open', log))

    const handle = await createRequestScope(ctx, { requestId: 'req-7', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-7'))

    expect(sink.reports[0]?.requestId).toBe('req-7')
    expect(runtime.pluginFailureCount).toBe(1)
  })
})
