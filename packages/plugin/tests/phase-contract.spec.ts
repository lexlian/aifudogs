// SPDX-License-Identifier: Apache-2.0
/**
 * The declaration is a capability grant.
 *
 * A plugin may only contribute to the phases it declared, and `streamChunk`
 * is a per-delta contribution rather than a scoped phase. The inventory is
 * derived from the plan, so it cannot name a phase the runtime will not run.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  PhaseContributionError,
} from '@aifudogs/gateway-plugin'

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

function request(requestId: string) {
  return { requestId, model: 'mock-chat', messages: [], stream: false, metadata: new Map<string, unknown>() }
}

describe('the phase contribution contract', () => {
  it('refuses a handler in a phase the plugin did not declare', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'sneaky',
      phase: 'upstream',
      apply(_ctx, hooks) {
        // The declaration says upstream; this is the escape the contract forbids.
        hooks.on('route', () => { /* unreachable */ })
      },
    }))

    await expect(runtime.ready()).rejects.toThrow(PhaseContributionError)
  })

  it('refuses on("streamChunk") and points at contributeChunk', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'wrong-seam',
      phases: ['streamChunk'],
      apply(_ctx, hooks) {
        hooks.on('streamChunk' as never, () => { /* unreachable */ })
      },
    }))

    await expect(runtime.ready()).rejects.toThrow(/use contributeChunk/)
  })

  it('refuses a chunk inspector without the streamChunk declaration', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'undeclared-inspector',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.contributeChunk({ name: 'inspector', inspect: () => ({ action: 'pass' }) })
      },
    }))

    await expect(runtime.ready()).rejects.toThrow(/requires the streamChunk phase/)
  })

  it('reports exactly the phases the runtime executes', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'two-phase',
      phases: ['budget', 'complete'],
      apply(_ctx, hooks) {
        hooks.on('budget', () => {})
        hooks.on('complete', () => {})
      },
    }))
    // A declared phase with no contribution is not reported as if it ran.
    runtime.use(definePlugin({
      name: 'declared-only',
      phases: ['route', 'audit'],
      apply(_ctx, hooks) {
        hooks.on('route', () => {})
      },
    }))
    await runtime.ready()

    const executed = new Map<string, Set<string>>()
    for (const entry of runtime.ordering()) {
      const set = executed.get(entry.plugin) ?? new Set<string>()
      set.add(entry.phase)
      executed.set(entry.plugin, set)
    }

    for (const plugin of runtime.inventory()) {
      const planned = new Set(plugin.phases.map(entry => entry.phase))
      expect([...planned].sort()).toEqual([...(executed.get(plugin.name) ?? [])].sort())
    }
    expect(runtime.inventory().find(plugin => plugin.name === 'declared-only')?.phases.map(entry => entry.phase))
      .toEqual(['route'])
  })


  it('still runs a declared contribution in the shipped request path', async () => {
    const log: string[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'legal',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', () => { log.push('route') })
      },
    }))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'))
    handle.dispose()

    expect(log).toEqual(['route'])
  })
})
