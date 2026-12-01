// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GatewayMetrics, MetricRegistry } from '@aifudogs/gateway-http'
import type { PluginErrorReport } from '@aifudogs/gateway-plugin'

/** The registry and the design's metric set. */

describe('the Prometheus registry', () => {
  it('renders nothing for a family that was never observed', () => {
    const registry = new MetricRegistry()
    registry.counter('gateway_requests_total', 'requests')
    // A counter at zero has not been measured; rendering `0` would be a claim.
    expect(registry.render()).toBe('')
  })

  it('renders a counter with sorted labels and the exposition envelope', () => {
    const registry = new MetricRegistry()
    const counter = registry.counter('gateway_tokens_total', 'Tokens by class.')
    counter.inc({ class: 'output' }, 7)
    counter.inc({ class: 'input' }, 3)
    counter.inc({ class: 'input' }, 2)
    expect(registry.render()).toBe([
      '# HELP gateway_tokens_total Tokens by class.',
      '# TYPE gateway_tokens_total counter',
      'gateway_tokens_total{class="input"} 5',
      'gateway_tokens_total{class="output"} 7',
      '',
    ].join('\n'))
    expect(counter.value({ class: 'input' })).toBe(5)
  })

  it('treats a label set as unordered', () => {
    const registry = new MetricRegistry()
    const counter = registry.counter('gateway_cost_usd', 'Spend.')
    counter.inc({ tenant: 'acme', model: 'm1' }, 1)
    counter.inc({ model: 'm1', tenant: 'acme' }, 2)
    expect(registry.render()).toContain('gateway_cost_usd{model="m1",tenant="acme"} 3')
  })

  it('escapes a label value', () => {
    const registry = new MetricRegistry()
    registry.counter('gateway_requests_total', 'requests').inc({ route: 'a"b\nc' })
    expect(registry.render()).toContain('gateway_requests_total{route="a\\"b\\nc"} 1')
  })

  it('refuses a counter that counts down, and a name without _total', () => {
    const registry = new MetricRegistry()
    const counter = registry.counter('gateway_requests_total', 'requests')
    expect(() => counter.inc({}, -1)).toThrow(/cannot decrease/)
    expect(() => registry.counter('gateway_requests', 'requests')).toThrow(/_total/)
  })

  it('renders a histogram with cumulative buckets, sum and count', () => {
    const registry = new MetricRegistry()
    const histogram = registry.histogram('gateway_request_duration_ms', 'Latency.', [10, 100])
    histogram.observe(5)
    histogram.observe(50)
    histogram.observe(500)
    const text = registry.render()
    expect(text).toContain('gateway_request_duration_ms_bucket{le="10"} 1')
    expect(text).toContain('gateway_request_duration_ms_bucket{le="100"} 2')
    expect(text).toContain('gateway_request_duration_ms_bucket{le="+Inf"} 3')
    expect(text).toContain('gateway_request_duration_ms_sum 555')
    expect(text).toContain('gateway_request_duration_ms_count 3')
  })

  it('refuses two types for one family', () => {
    const registry = new MetricRegistry()
    registry.counter('gateway_requests_total', 'requests')
    expect(() => registry.gauge('gateway_requests_total', 'requests')).toThrow(/counter/)
  })
})

describe('the gateway metric set', () => {
  it('records tokens by class from the provider block', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 'acme',
      model: 'm1',
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 60,
        cacheWriteTokens: 5,
        reasoningTokens: 10,
      },
    })
    const text = metrics.render()
    expect(text).toContain('gateway_tokens_total{class="input"} 100')
    expect(text).toContain('gateway_tokens_total{class="output"} 40')
    expect(text).toContain('gateway_tokens_total{class="cache_read"} 60')
    expect(text).toContain('gateway_tokens_total{class="cache_write"} 5')
    expect(text).toContain('gateway_tokens_total{class="reasoning"} 10')
  })

  it('prices a request by tenant, org unit and model, in USD', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({ tenant: 'acme', orgUnit: 'research', model: 'm1', costMicros: 1_500_000 })
    expect(metrics.render()).toContain('gateway_cost_usd{model="m1",org_unit="research",tenant="acme"} 1.5')
  })

  it('counts a provider cache read as a hit and derives the ratio', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({ tenant: 'acme', model: 'm1', usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 90 } })
    metrics.usage({ tenant: 'acme', model: 'm1', usage: { inputTokens: 100, outputTokens: 1 } })
    const text = metrics.render()
    expect(text).toContain('gateway_cache_hits_total{layer="L0"} 1')
    expect(text).toContain('gateway_cache_misses_total{layer="L0"} 1')
    expect(text).toContain('gateway_cache_hit_ratio{layer="L0"} 0.5')
  })

  it('reports only the cache layers that were observed', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({ tenant: 'acme', model: 'm1', usage: { inputTokens: 1, outputTokens: 1 } })
    const text = metrics.render()
    expect(text).toContain('gateway_cache_hit_ratio{layer="L0"}')
    expect(text).not.toContain('gateway_cache_hit_ratio{layer="L1"}')
  })

  it('does not turn an L1 gateway hit into an L1 miss or ratio', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 'acme',
      model: 'm1',
      cacheLayer: 'L1',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      costMicros: 0,
    })
    metrics.observedL1Lookup('hit')
    const text = metrics.render()
    expect(text).not.toContain('gateway_cache_hits_total{layer="L1"}')
    expect(text).not.toContain('gateway_cache_misses_total{layer="L1"}')
    expect(text).not.toContain('gateway_cache_hit_ratio{layer="L1"}')
    expect(text).toContain('gateway_cache_l1_lookup_total{result="hit"} 1')
  })

  it('counts a guardrail decision, including the observe-only allow', () => {
    const metrics = new GatewayMetrics()
    metrics.decided({ rule: 'tool-call-assembly', action: 'allow', surface: 'streamChunk', durationMs: 0.5 })
    const text = metrics.render()
    expect(text).toContain('gateway_guardrail_total{action="allow",rule="tool-call-assembly",surface="streamChunk"} 1')
    expect(text).not.toContain('gateway_guardrail_degraded_total')
  })

  it('records a degraded guardrail decision', () => {
    const metrics = new GatewayMetrics()
    metrics.decided({ rule: 'tool-call-policy', action: 'degraded', surface: 'streamChunk', durationMs: 3 })
    const text = metrics.render()
    expect(text).toContain('gateway_guardrail_total{action="degraded",rule="tool-call-policy",surface="streamChunk"} 1')
    expect(text).toContain('gateway_guardrail_degraded_total{surface="streamChunk"} 1')
  })

  it('records a ledger write failure by the rows it dropped', () => {
    const metrics = new GatewayMetrics()
    metrics.ledgerAccepted(3)
    metrics.ledgerDropped(2)
    const text = metrics.render()
    expect(text).toContain('gateway_ledger_records_total 3')
    expect(text).toContain('gateway_ledger_write_failures_total 2')
  })

  it('turns a fail-closed plugin failure into a phase refusal, once attributed', () => {
    const metrics = new GatewayMetrics()
    const error = Object.assign(new Error('no headroom'), {
      code: 'budget_exceeded',
      details: { scope: 'team/research' },
    })
    const report: PluginErrorReport = {
      plugin: 'budget.limits',
      phase: 'budget',
      policy: 'fail-closed',
      requestId: 'req_1',
      error,
      at: new Date().toISOString(),
    }
    metrics.pluginFailed(report)
    const text = metrics.render()
    expect(text).toContain('gateway_plugin_error_total{phase="budget",plugin="budget.limits",policy="fail-closed"} 1')
    expect(text).toContain('gateway_phase_refusal_total{phase="budget",reason="budget_exceeded"} 1')
    expect(text).toContain('gateway_budget_rejections_total{scope="team/research"} 1')
  })

  it('does not count a fail-open failure as a refusal', () => {
    const metrics = new GatewayMetrics()
    metrics.pluginFailed({
      plugin: 'cache.lookup',
      phase: 'cacheLookup',
      policy: 'fail-open',
      requestId: 'req_1',
      error: new Error('cache is down'),
      at: new Date().toISOString(),
    })
    const text = metrics.render()
    expect(text).toContain('gateway_plugin_error_total')
    expect(text).not.toContain('gateway_phase_refusal_total')
  })
})

describe('gateway self time', () => {
  it('sums only gateway phase handlers, per request, and settles exactly once', () => {
    const metrics = new GatewayMetrics()
    // Two concurrent requests; the upstream wait and per-delta inspection are
    // not gateway work and must not enter the self-time total.
    metrics.observedPhase('auth', 'ok', 2, 'req_1')
    metrics.observedPhase('upstream', 'ok', 500, 'req_1')
    metrics.observedPhase('complete', 'ok', 3, 'req_1')
    metrics.observedPhase('auth', 'ok', 4, 'req_2')
    metrics.observedPhase('streamChunk', 'ok', 1, 'req_2')
    metrics.observedPhase('audit', 'ok', 6, 'req_2')

    // Nothing is published until the route settles the request.
    expect(metrics.render()).not.toContain('gateway_latency_ms_count')

    metrics.observedGatewayLatency('req_1')
    // A second settle for the same request is a no-op, not a double count.
    metrics.observedGatewayLatency('req_1')
    metrics.observedGatewayLatency('req_2')
    metrics.observedGatewayLatency('req_missing')
    metrics.observedUpstreamLatency(800)

    const text = metrics.render()
    expect(text).toContain('gateway_latency_ms_count 2')
    expect(text).toContain('gateway_latency_ms_sum 15')
    expect(text).toContain('upstream_latency_ms_count 1')
    expect(text).toContain('upstream_latency_ms_sum 800')
  })
})
