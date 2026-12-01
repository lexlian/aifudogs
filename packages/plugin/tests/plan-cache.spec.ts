// SPDX-License-Identifier: Apache-2.0
/**
 * The static plugin total order is built once, not per request.
 *
 * The plan (phase → priority → plugin name) and the inspector projection only
 * change when a plugin registers or disposes. These specs prove the cached
 * frozen snapshot is built once across many requests and rebuilt only on a
 * registration change, with a built-once counter rather than a timing budget.
 */
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  PLUGIN_ORDER_EVENT,
} from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, GatewayRequest, Phase, PluginOrderEntry } from '@aifudogs/gateway-plugin'

/** The principal every test scope carries (D29). */
const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

/** A plugin that appends its name to `log` when its phase runs. */
function recorder(name: string, phase: Phase, log: string[], priority = 0): GatewayPlugin {
  return definePlugin({
    name,
    phase,
    priority,
    apply(_ctx, hooks) {
      if (phase === 'auth') {
        hooks.on('auth', () => { log.push(name) })
        return
      }
      hooks.on(phase, () => { log.push(name) })
    },
  })
}

function request(requestId: string): GatewayRequest {
  return { requestId, model: 'mock-chat', messages: [], stream: false, metadata: new Map() }
}

function admission(requestId: string) {
  return {
    requestId,
    headers: {},
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data' as const,
  }
}

describe('the cached plugin plan', () => {
  it('builds the plan exactly once across N run/admit calls', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(recorder('identity', 'auth', log))
    runtime.use(recorder('router', 'route', log))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-0', tenant: 'acme', principal })
    const before = runtime.planBuildCount

    const runs = 25
    for (let i = 0; i < runs; i++) {
      await runtime.admit(admission(`req-${i}`))
      await runtime.run(handle.scope, request(`req-${i}`))
    }

    // N admissions + N runs, one registration generation: exactly one build.
    expect(runtime.planBuildCount - before).toBe(1)
    expect(log.filter(name => name === 'router')).toHaveLength(runs)
    expect(log.filter(name => name === 'identity')).toHaveLength(runs)
  })

  it('rebuilds only when a contribution is added or removed', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const unload = runtime.use(definePlugin({
      name: 'temporary',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', () => undefined)
      },
    }))
    await runtime.ready()

    expect(runtime.plan('route')).toHaveLength(1)
    const afterRegister = runtime.planBuildCount
    runtime.plan('route')
    runtime.chunkInspectors()
    runtime.ordering()
    // Reads without a registration change reuse the same snapshot.
    expect(runtime.planBuildCount).toBe(afterRegister)

    unload()
    await runtime.ready()
    expect(runtime.plan('route')).toHaveLength(0)
    // The splice in the effect invalidated it: exactly one new build.
    expect(runtime.planBuildCount).toBe(afterRegister + 1)
  })

  it('emits the same plugin-order payload it reports at registration', async () => {
    const ctx = new Context()
    const emitted: PluginOrderEntry[][] = []
    ctx.on(PLUGIN_ORDER_EVENT, (payload: PluginOrderEntry[]) => { emitted.push(payload) })
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })

    runtime.use(recorder('late', 'route', [], 10))
    // The event payload and the reported order come from the same projection.
    expect(emitted[0]).toEqual(runtime.ordering())
    await runtime.ready()

    runtime.use(recorder('early', 'route', [], -5))
    expect(emitted[1]).toEqual(runtime.ordering())
    await runtime.ready()

    // Once ready, the full plan is still the canonical order: priority first.
    expect(runtime.ordering().map(entry => `${entry.phase}:${entry.plugin}`))
      .toEqual(['route:early', 'route:late'])
  })

  it('keeps run() refusing auth and streamChunk phases', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })

    await expect(runtime.run(handle.scope, request('req-1'), ['auth']))
      .rejects.toThrow(/auth.*admit/)
    await expect(runtime.run(handle.scope, request('req-1'), ['streamChunk']))
      .rejects.toThrow(/per-delta/)
  })
})
