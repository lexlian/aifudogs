// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  Context,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  PLUGIN_ERROR_EVENT,
  PLUGIN_ORDER_EVENT,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-plugin'

/**
 * The runtime's ordering, inspector and event edges.
 *
 * The stream lifecycle itself belongs to the HTTP routes (a chat request
 * learns its dispatch source only after the opening phases), so the
 * closing-on-abort property is proven at the route in
 * `packages/http/tests/`. What remains here is the runtime's total
 * order, including the tie-break a plugin's own handlers hit, and the two
 * observability events.
 */

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

function request(requestId: string): GatewayRequest {
  return {
    requestId,
    model: 'mock-chat',
    messages: [],
    stream: true,
    metadata: new Map(),
  }
}

describe('the stream lifecycle', () => {
  it('orders a tie by priority, then plugin name, then registration order', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'zeta',
      phase: 'route',
      priority: 5,
      apply(_ctx, hooks) {
        hooks.on('route', () => log.push('zeta:first'))
        // Same plugin, same phase, same priority: the plan's comparator answers 0.
        hooks.on('route', () => log.push('zeta:second'))
      },
    }))
    runtime.use(definePlugin({
      name: 'alpha',
      phase: 'route',
      priority: 5,
      apply(_ctx, hooks) {
        hooks.on('route', () => log.push('alpha'))
      },
    }))
    runtime.use(definePlugin({
      name: 'early',
      phase: 'route',
      priority: 1,
      apply(_ctx, hooks) {
        hooks.on('route', () => log.push('early'))
      },
    }))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'), ['route'])

    expect(log).toEqual(['early', 'alpha', 'zeta:first', 'zeta:second'])
  })

  it('keeps two inspectors of one plugin in registration order', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'one',
      phase: 'streamChunk',
      apply(_ctx, hooks) {
        hooks.contributeChunk({ name: 'first', inspect: () => ({ action: 'pass' }) })
        hooks.contributeChunk({ name: 'second', inspect: () => ({ action: 'pass' }) })
      },
    }))
    await runtime.ready()

    expect(runtime.chunkInspectors().map(entry => entry.inspector.name)).toEqual(['first', 'second'])
  })

  it('reports a plugin-order listener failure to the error sink', async () => {
    const sink = createMemoryErrorSink()
    const ctx = new Context()
    ctx.on(PLUGIN_ORDER_EVENT, () => {
      throw new Error('order listener exploded')
    })
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })

    runtime.use(definePlugin({ name: 'quiet', phase: 'route', apply() { /* nothing */ } }))

    expect(sink.reports).toEqual([
      expect.objectContaining({
        plugin: PLUGIN_ORDER_EVENT,
        policy: 'fail-open',
        error: expect.objectContaining({ message: 'order listener exploded' }),
      }),
    ])
  })

  it('reports a plugin-error listener failure after the contained plugin failure', async () => {
    const sink = createMemoryErrorSink()
    const ctx = new Context()
    ctx.on(PLUGIN_ERROR_EVENT, () => {
      throw new Error('error listener exploded')
    })
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    runtime.use(definePlugin({
      name: 'boom',
      phase: 'route',
      onError: 'fail-open',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          throw new Error('boom exploded')
        })
      },
    }))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'))

    expect(sink.reports.map(report => report.plugin)).toEqual(['boom', PLUGIN_ERROR_EVENT])
    expect(sink.reports[1]?.error).toMatchObject({ message: 'error listener exploded' })
    // The contained failure is still counted and the request still succeeded.
    expect(runtime.pluginFailureCount).toBe(1)
  })

  it('names a non-Error throw by its string form', async () => {
    const sink = createMemoryErrorSink()
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: sink })
    runtime.use(definePlugin({
      name: 'rude',
      phase: 'route',
      onError: 'fail-open',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          throw 'a plain string'
        })
      },
    }))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'))

    expect(sink.reports[0]?.error).toBe('a plain string')
    expect(runtime.phaseSpans()[0]?.error).toBe('a plain string')
  })

  it('unloads one hook through the disposer the plugin was handed', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    let dispose: (() => void) | undefined
    runtime.use(definePlugin({
      name: 'partial',
      phase: 'route',
      apply(_ctx, hooks) {
        dispose = hooks.on('route', () => { /* nothing */ })
      },
    }))
    await runtime.ready()
    expect(runtime.plan('route')).toHaveLength(1)

    dispose?.()
    await runtime.ready()

    expect(runtime.plan('route')).toHaveLength(0)
    // The plugin itself is still registered; only its contribution unwound.
    expect(runtime.registeredPlugins).toHaveLength(1)
  })

  it('unloads one chunk inspector through its own disposer', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    let dispose: (() => void) | undefined
    runtime.use(definePlugin({
      name: 'partial',
      phase: 'streamChunk',
      apply(_ctx, hooks) {
        dispose = hooks.contributeChunk({ name: 'observer', inspect: () => ({ action: 'pass' }) })
      },
    }))
    await runtime.ready()
    expect(runtime.chunkInspectors()).toHaveLength(1)

    dispose?.()
    await runtime.ready()

    expect(runtime.chunkInspectors()).toHaveLength(0)
  })
})
