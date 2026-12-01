import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import { createMemoryErrorSink, createRequestScope, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, Phase } from '@aifudogs/gateway-plugin'

/** The principal every test scope carries; admission is what produces it in the shipped path (D29). */
const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }


/** Build a plugin that appends its name to the shared log when its phase runs. */
function recorder(name: string, phase: Phase, log: string[], priority = 0): GatewayPlugin {
  return definePlugin({
    name,
    phase,
    priority,
    apply(_ctx, hooks) {
      if (phase === 'auth') {
        hooks.on('auth', () => {
          log.push(name)
        })
        return
      }
      hooks.on(phase, () => {
        log.push(name)
      })
    },
  })
}

/** Every ordering of three plugins, so registration order can be varied. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  const result: T[][] = []
  for (let index = 0; index < items.length; index++) {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)]
    for (const tail of permutations(rest)) result.push([items[index]!, ...tail])
  }
  return result
}

/** A request the runtime can run. */
function request(requestId: string) {
  return {
    requestId,
    model: 'mock-chat',
    messages: [],
    stream: false,
    metadata: new Map<string, unknown>(),
  }
}

describe('phase ordering', () => {
  it('produces the same execution order for every registration order', async () => {
    const expected = ['auth', 'route', 'audit']

    for (const order of permutations(['audit', 'auth', 'route'])) {
      const log: string[] = []
      const ctx = new Context()
      const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
      for (const name of order) {
        const phase = name as Phase
        runtime.use(recorder(name, phase, log))
      }
      await runtime.admit({
        requestId: 'req-1',
        headers: {},
        clientAddress: '127.0.0.1',
        trusted: true,
        listener: 'data',
      })
      const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
      await runtime.run(handle.scope, request('req-1'))
      expect(log).toEqual(expected)
    }
  })

  it('orders by priority before plugin name within a phase', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(recorder('late', 'route', log, 10))
    runtime.use(recorder('early', 'route', log, -5))
    runtime.use(recorder('aaa', 'route', log, 0))

    const handle = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-2'))

    expect(log).toEqual(['early', 'aaa', 'late'])
  })

  it('reports the canonical order', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(recorder('route', 'route', []))
    runtime.use(recorder('auth', 'auth', []))
    await runtime.ready()

    expect(runtime.ordering().map(entry => `${entry.phase}:${entry.plugin}`))
      .toEqual(['auth:auth', 'route:route'])
  })

  it('reports the inventory it enforces, with each phase\'s policy', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'route.registry',
      phase: 'route',
      priority: 10,
      onError: 'fail-closed',
      apply(_ctx, hooks) {
        hooks.on('route', () => {})
      },
    }))
    runtime.use(definePlugin({
      name: 'cache.lookup',
      phases: ['cacheLookup', 'complete'],
      onError: { cacheLookup: 'fail-open', complete: 'fail-closed' },
      apply(_ctx, hooks) {
        hooks.on('cacheLookup', () => {})
        hooks.on('complete', () => {})
      },
    }))
    await runtime.ready()

    const inventory = runtime.inventory()
    expect(inventory.map(entry => entry.name)).toEqual(['cache.lookup', 'route.registry'])
    expect(inventory[0]).toEqual({
      name: 'cache.lookup',
      priority: 0,
      phases: [
        { phase: 'cacheLookup', policy: 'fail-open', priority: 0 },
        { phase: 'complete', policy: 'fail-closed', priority: 0 },
      ],
      streamInspector: false,
    })
    // The plugin's default and its handler's effective priority are both 10
    // here; the next case proves they can differ.
    expect(inventory[1]).toEqual({
      name: 'route.registry',
      priority: 10,
      phases: [{ phase: 'route', policy: 'fail-closed', priority: 10 }],
      streamInspector: false,
    })
  })

  it('reports the minimum handler priority when one plugin joins a phase twice', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'budget.limits',
      phase: 'complete',
      priority: 5,
      apply(_ctx, hooks) {
        hooks.on('complete', () => {}, { priority: 10 })
        hooks.on('complete', () => {}, { priority: 2 })
      },
    }))
    await runtime.ready()

    // The plugin default (5), the first registered handler (10) and the
    // largest priority all differ from the reported value: the first handler
    // to run is priority 2, so that is the phase's effective priority.
    expect(runtime.inventory()[0]!.phases).toEqual([
      { phase: 'complete', policy: 'fail-closed', priority: 2 },
    ])
  })

  it('runs the phases in the canonical order regardless of the plugins involved', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(recorder('audit', 'audit', log))
    runtime.use(recorder('complete', 'complete', log))
    runtime.use(recorder('request', 'request', log))

    const handle = await createRequestScope(ctx, { requestId: 'req-3', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-3'))

    expect(log).toEqual(['request', 'complete', 'audit'])
  })

  it('a blocked egressGuard request never reaches budget, compress, cacheLookup or route', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(recorder('budget', 'budget', log))
    runtime.use(recorder('compress', 'compress', log))
    runtime.use(recorder('cacheLookup', 'cacheLookup', log))
    runtime.use(recorder('route', 'route', log))
    runtime.use(definePlugin({
      name: 'guard.block',
      phase: 'egressGuard',
      apply(_ctx, hooks) {
        hooks.on('egressGuard', () => {
          log.push('egressGuard')
          throw new GatewayError('forbidden', 'the request was blocked by the content guardrail')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-4', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-4'))).rejects.toMatchObject({ code: 'forbidden' })
    // The refusal is early-exit: no budget was reserved, no compression ran,
    // and no cache key was computed.
    expect(log).toEqual(['egressGuard'])
  })

  it('authorize still refuses a request before egressGuard inspects it', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(recorder('egressGuard', 'egressGuard', log))
    runtime.use(definePlugin({
      name: 'policy.deny',
      phase: 'authorize',
      apply(_ctx, hooks) {
        hooks.on('authorize', () => {
          log.push('authorize')
          throw new GatewayError('forbidden', 'the caller may not call this model')
        })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-5', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-5'))).rejects.toMatchObject({ code: 'forbidden' })
    // The cheap entitlement refusal still precedes the content scan.
    expect(log).toEqual(['authorize'])
  })
})
