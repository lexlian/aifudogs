// SPDX-License-Identifier: Apache-2.0
/**
 * T-PLUG-02 — the failure-policy matrix.
 *
 * The runtime's contract is: a plugin cannot crash the gateway, its silence is
 * never read as "allow", and the declared policy decides the outcome. This
 * suite walks the three policies against the same three observable facts:
 *
 * 1. what the request does (reject or continue);
 * 2. what the request scope records (degradation or disablement);
 * 3. what the runtime records (span outcome, failure counter, attribution).
 *
 * The fourth fact is the one an example test usually forgets: a later listener
 * must still run, or a single misbehaving plugin silently disables everything
 * registered after it.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { FailurePolicy, GatewayPlugin, GatewayRequest } from '@aifudogs/gateway-plugin'

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

/** A minimal request. */
function request(requestId: string): GatewayRequest {
  return { requestId, model: 'mock-chat', messages: [], stream: false, metadata: new Map() }
}

/** A plugin that throws on `route` and then tries to contribute again. */
function flaky(policy: FailurePolicy, trail: string[]): GatewayPlugin {
  return definePlugin({
    name: 'flaky',
    phase: 'route',
    onError: policy,
    apply(_ctx, hooks) {
      hooks.on('route', () => {
        trail.push('flaky:first')
        throw new Error('flaky exploded')
      })
      hooks.on('route', () => {
        trail.push('flaky:second')
      })
    },
  })
}

/** An unrelated plugin that must still run when the policy allows it. */
function observer(trail: string[]): GatewayPlugin {
  return definePlugin({
    name: 'observer',
    phase: 'route',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('route', () => {
        trail.push('observer')
      })
    },
  })
}

/** Build a runtime with the flaky plugin and an observer. */
function harness(policy: FailurePolicy): {
  runtime: GatewayRuntime
  scopeTrail: string[]
  sink: ReturnType<typeof createMemoryErrorSink>
  ctx: Context
} {
  const ctx = new Context()
  const sink = createMemoryErrorSink()
  const runtime = new GatewayRuntime(ctx, { errorSink: sink })
  const trail: string[] = []
  runtime.use(flaky(policy, trail))
  runtime.use(observer(trail))
  return { runtime, scopeTrail: trail, sink, ctx }
}

describe('the failure-policy matrix', () => {
  it('fail-closed refuses the request and stops later listeners', async () => {
    const { runtime, scopeTrail, sink, ctx } = harness('fail-closed')
    const handle = await createRequestScope(ctx, { requestId: 'req-closed', tenant: 'acme', principal })
    try {
      await expect(runtime.run(handle.scope, request('req-closed')))
        .rejects.toMatchObject({ code: 'plugin_failure', details: { plugin: 'flaky', phase: 'route', policy: 'fail-closed' } })
    } finally {
      handle.dispose()
    }

    expect(scopeTrail).toEqual(['flaky:first'])
    expect(sink.reports).toHaveLength(1)
    expect(sink.reports[0]).toMatchObject({ plugin: 'flaky', phase: 'route', policy: 'fail-closed' })
    expect(runtime.phaseSpans().at(-1)).toMatchObject({
      plugin: 'flaky',
      phase: 'route',
      outcome: 'fail-closed',
      requestId: 'req-closed',
    })
  })

  it('fail-open continues, records the degradation, and lets later listeners run', async () => {
    const { runtime, scopeTrail, sink, ctx } = harness('fail-open')
    const handle = await createRequestScope(ctx, { requestId: 'req-open', tenant: 'acme', principal })
    try {
      await runtime.run(handle.scope, request('req-open'))
      expect(handle.scope.degradations).toEqual([
        { plugin: 'flaky', phase: 'route', reason: 'flaky exploded' },
      ])
    } finally {
      handle.dispose()
    }

    expect(scopeTrail).toEqual(['flaky:first', 'flaky:second', 'observer'])
    expect(runtime.failureModeAllowed('flaky')).toBe(1)
    expect(sink.reports[0]).toMatchObject({ plugin: 'flaky', policy: 'fail-open' })
    expect(runtime.phaseSpans().map(span => span.outcome)).toEqual(['fail-open', 'ok', 'ok'])
  })

  it('skip continues, disables only that plugin for the rest of the request', async () => {
    const { runtime, scopeTrail, sink, ctx } = harness('skip')
    const handle = await createRequestScope(ctx, { requestId: 'req-skip', tenant: 'acme', principal })
    try {
      await runtime.run(handle.scope, request('req-skip'))
      expect(handle.scope.isDisabled('flaky')).toBe(true)
      expect(handle.scope.degradations).toContainEqual({
        plugin: 'flaky',
        phase: 'route',
        reason: 'flaky exploded',
      })
    } finally {
      handle.dispose()
    }

    // The plugin's own second handler is skipped; the other plugin is not.
    expect(scopeTrail).toEqual(['flaky:first', 'observer'])
    expect(runtime.failureModeAllowed('flaky')).toBe(1)
    expect(sink.reports[0]).toMatchObject({ plugin: 'flaky', policy: 'skip' })
    expect(runtime.phaseSpans().map(span => span.outcome)).toEqual(['skip', 'ok'])
  })

  it('attributes the failure to the plugin that threw, never to a neighbour', async () => {
    const { runtime, sink, ctx } = harness('fail-open')
    const handle = await createRequestScope(ctx, { requestId: 'req-attribution', tenant: 'acme', principal })
    try {
      await runtime.run(handle.scope, request('req-attribution'))
    } finally {
      handle.dispose()
    }
    expect(sink.reports.map(report => report.plugin)).toEqual(['flaky'])
    expect(runtime.pluginFailureCount).toBe(1)
  })

  it('lets a route override win over the declared policy', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(flaky('fail-open', []))
    runtime.setRouteOverride('strict', 'flaky', 'fail-closed')

    const open = await createRequestScope(ctx, { requestId: 'req-default', tenant: 'acme', principal })
    try {
      await runtime.run(open.scope, request('req-default'), undefined, { route: 'default' })
    } finally {
      open.dispose()
    }

    const strict = await createRequestScope(ctx, { requestId: 'req-strict', tenant: 'acme', principal })
    try {
      await expect(runtime.run(strict.scope, request('req-strict'), undefined, { route: 'strict' }))
        .rejects.toMatchObject({ details: { policy: 'fail-closed', route: 'strict' } })
    } finally {
      strict.dispose()
    }
  })
})
