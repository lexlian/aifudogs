// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AlertEvaluator, DEFAULT_ALERT_RULES, GatewayMetrics, MetricRegistry } from '@aifudogs/gateway-http'

/** / design §12.3: every alert fires, and every alert is silent when healthy. */

const root = fileURLToPath(new URL('../../..', import.meta.url))

/** A registry plus a clock the test moves between evaluations. */
function harness(): {
  registry: MetricRegistry
  advance: (seconds: number) => void
  fire: () => readonly { id: string; value: number }[]
} {
  const registry = new MetricRegistry()
  let now = Date.parse('2026-11-12T00:00:00.000Z')
  const evaluator = new AlertEvaluator({ now: () => new Date(now) })
  return {
    registry,
    advance: (seconds) => {
      now += seconds * 1_000
    },
    fire: () => evaluator.evaluate(registry).map(alert => ({ id: alert.id, value: alert.value })),
  }
}

describe('the alert rules', () => {
  it('fires a guardrail degradation, and stays silent when the counter stops rising', () => {
    const h = harness()
    const degraded = (h.registry.counter('gateway_guardrail_degraded_total', 'degraded'))
    // Baseline: the first evaluation has no rate to compute.
    expect(h.fire()).toEqual([])
    h.advance(60)
    degraded.inc({ surface: 'streamChunk' })
    expect(h.fire().map(alert => alert.id)).toContain('GatewayGuardrailDegraded')
    // No further degradation: the rate is zero and the alert resolves.
    h.advance(60)
    expect(h.fire()).toEqual([])
  })

  it('fires a stale budget snapshot, and stays silent while it is fresh', () => {
    const h = harness()
    const age = h.registry.gauge('gateway_budget_snapshot_age_seconds', 'snapshot age')
    age.set(10)
    expect(h.fire()).toEqual([])
    age.set(901)
    const fired = h.fire()
    expect(fired.map(alert => alert.id)).toContain('GatewayBudgetSnapshotStale')
    expect(fired.find(alert => alert.id === 'GatewayBudgetSnapshotStale')?.value).toBe(901)
  })

  it('fires ledger lag, and stays silent below the bound', () => {
    const h = harness()
    const pending = h.registry.gauge('gateway_ledger_pending_records', 'ledger pending')
    pending.set(1_000)
    expect(h.fire()).toEqual([])
    pending.set(1_001)
    expect(h.fire().map(alert => alert.id)).toContain('GatewayLedgerLag')
  })

  it('fires a provider error-rate spike, and stays silent for a normal rate', () => {
    const healthy = harness()
    const okConversations = healthy.registry.counter('gateway_conversations_total', 'conversations')
    const okErrors = healthy.registry.counter('gateway_provider_error_total', 'provider errors')
    healthy.fire()
    healthy.advance(60)
    okConversations.inc({}, 100)
    okErrors.inc({}, 1)
    expect(healthy.fire()).toEqual([])

    const broken = harness()
    const many = broken.registry.counter('gateway_conversations_total', 'conversations')
    const errors = broken.registry.counter('gateway_provider_error_total', 'provider errors')
    broken.fire()
    broken.advance(60)
    many.inc({}, 100)
    errors.inc({}, 10)
    const fired = broken.fire()
    expect(fired.map(alert => alert.id)).toContain('GatewayProviderErrorRate')
    expect(fired.find(alert => alert.id === 'GatewayProviderErrorRate')?.value).toBeCloseTo(0.1)
  })

  it('fires a policy verification failure, and stays silent when none occurred', () => {
    const h = harness()
    const failures = h.registry.counter('gateway_policy_verification_failures_total', 'failures')
    expect(h.fire()).toEqual([])
    h.advance(60)
    expect(h.fire()).toEqual([])
    failures.inc({})
    h.advance(60)
    expect(h.fire().map(alert => alert.id)).toContain('GatewayPolicyVerificationFailure')
  })

  it('fires a plugin degradation, and stays silent when no plugin failed', () => {
    const h = harness()
    const errors = h.registry.counter('gateway_plugin_error_total', 'errors')
    expect(h.fire()).toEqual([])
    h.advance(60)
    expect(h.fire()).toEqual([])
    errors.inc({ plugin: 'cache.lookup', phase: 'cacheLookup', policy: 'fail-open' })
    h.advance(60)
    expect(h.fire().map(alert => alert.id)).toContain('GatewayPluginDegradation')
  })

  it('uses the committed Prometheus rule file as the same table', () => {
    const yaml = readFileSync(join(root, 'deploy/observability/prometheus-rules.yaml'), 'utf8')
    const blocks = yaml.split(/\n\s*- alert: /).slice(1)
    const file = new Map(blocks.map((block) => {
      const id = block.slice(0, block.indexOf('\n')).trim()
      const expr = /expr:\s*(.+)/.exec(block)?.[1]?.trim() ?? ''
      const forValue = /for:\s*(\S+)/.exec(block)?.[1]?.trim() ?? ''
      const severity = /severity:\s*(\S+)/.exec(block)?.[1]?.trim() ?? ''
      return [id, { expr, for: forValue, severity }]
    }))
    expect([...file.keys()].sort()).toEqual(DEFAULT_ALERT_RULES.map(rule => rule.id).sort())
    for (const rule of DEFAULT_ALERT_RULES) {
      const row = file.get(rule.id)
      expect(row, `${rule.id} is in the rule file`).toBeDefined()
      expect(row?.expr).toBe(rule.expression)
      expect(row?.for).toBe(rule.for)
      expect(row?.severity).toBe(rule.severity)
    }
  })

  it('ships a dashboard that reads the same series the rules read', () => {
    const dashboard = readFileSync(join(root, 'deploy/observability/grafana-dashboard.json'), 'utf8')
    for (const rule of DEFAULT_ALERT_RULES) {
      // Every metric a rule names must be visible on the dashboard.
      for (const match of rule.expression.matchAll(/gateway_[a-z0-9_]+/g)) {
        expect(dashboard, `${match[0]} is on the dashboard`).toContain(match[0])
      }
    }
  })

  it('keeps GatewayMetrics and the rule table in one place', () => {
    // The rules read names the gateway emits; a rename that misses the alert
    // table would leave a rule that can never fire.
    const registry = new MetricRegistry()
    const metrics = new GatewayMetrics(registry)
    const names = new Set(registry.names())
    for (const rule of DEFAULT_ALERT_RULES) {
      for (const match of rule.expression.matchAll(/gateway_[a-z0-9_]+/g)) {
        // `_bucket`/`_sum` suffixes belong to a histogram family.
        const family = match[0].replace(/_(bucket|sum|count)$/, '')
        expect(names.has(family), `${rule.id} reads ${match[0]}`).toBe(true)
      }
    }
    // A metrics object with no observations still declares the families.
    expect(metrics.registry.names().length).toBeGreaterThan(0)
  })
})
