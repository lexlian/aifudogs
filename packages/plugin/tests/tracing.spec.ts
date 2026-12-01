import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createAlertErrorSink,
  createCompositeErrorSink,
  createMemoryErrorSink,
  createRequestScope,
  createTracingErrorSink,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, PhaseSpan, PluginErrorReport, SpanRecord } from '@aifudogs/gateway-plugin'

/** The principal every test scope carries; admission is what produces it in the shipped path (D29). */
const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }


/** A request the runtime can run. */
function request(requestId: string): GatewayRequest {
  return { requestId, model: 'mock-chat', messages: [], stream: false, metadata: new Map() }
}

/** A plugin that always throws in `route`. */
function thrower(policy: 'fail-open' | 'fail-closed' = 'fail-open') {
  return definePlugin({
    name: 'boom',
    phase: 'route',
    onError: policy,
    apply(_ctx, hooks) {
      hooks.on('route', () => {
        throw new Error('boom')
      })
    },
  })
}

describe('the OTel-shaped and alerting sinks', () => {
  it('turns a plugin failure into a span with the attribution', () => {
    const spans: SpanRecord[] = []
    const sink = createTracingErrorSink({ record: span => spans.push(span) })
    const report: PluginErrorReport = {
      plugin: 'boom',
      phase: 'route',
      policy: 'fail-open',
      requestId: 'req-1',
      error: new Error('exploded'),
      at: '2026-11-10T00:00:00.000Z',
    }
    sink.report(report)

    expect(spans).toHaveLength(1)
    expect(spans[0]?.name).toBe('gateway.plugin.failure')
    expect(spans[0]?.attributes).toMatchObject({
      'gateway.plugin': 'boom',
      'gateway.phase': 'route',
      'gateway.policy': 'fail-open',
      'gateway.request_id': 'req-1',
      'error.message': 'exploded',
    })
  })

  it('raises an alert for every failure', () => {
    const alerts: PluginErrorReport[] = []
    const sink = createAlertErrorSink(report => alerts.push(report))
    sink.report({
      plugin: 'boom', phase: 'route', policy: 'fail-open', requestId: 'req-1', error: 'x', at: 'now',
    })
    expect(alerts).toHaveLength(1)
  })

  it('does not let a broken alert handler escape', () => {
    const sink = createAlertErrorSink(() => {
      throw new Error('pager down')
    })
    expect(() => sink.report({
      plugin: 'boom', phase: 'route', policy: 'fail-open', requestId: 'req-1', error: 'x', at: 'now',
    })).not.toThrow()
  })

  it('fans one report out to every sink', () => {
    const spans: SpanRecord[] = []
    const memory = createMemoryErrorSink()
    const composite = createCompositeErrorSink(
      memory,
      createTracingErrorSink({ record: span => spans.push(span) }),
    )
    composite.report({
      plugin: 'boom', phase: 'route', policy: 'fail-open', requestId: 'req-1', error: 'x', at: 'now',
    })
    expect(memory.reports).toHaveLength(1)
    expect(spans).toHaveLength(1)
  })

  it('records a failed phase span for the tracer', async () => {
    const spans: PhaseSpan[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, {
      errorSink: createMemoryErrorSink(),
      spanSink: span => spans.push(span),
    })
    runtime.use(thrower())

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'), undefined, { route: 'chat' })

    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      plugin: 'boom',
      phase: 'route',
      route: 'chat',
      outcome: 'fail-open',
      error: 'boom',
    })
  })

  it('does not let a broken span sink break the request', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, {
      errorSink: createMemoryErrorSink(),
      spanSink: () => {
        throw new Error('tracer down')
      },
    })
    runtime.use(definePlugin({
      name: 'ok',
      phase: 'route',
      apply(_ctx, hooks) {
        hooks.on('route', () => { /* succeeds */ })
      },
    }))

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await expect(runtime.run(handle.scope, request('req-1'))).resolves.toBeUndefined()
  })
})
