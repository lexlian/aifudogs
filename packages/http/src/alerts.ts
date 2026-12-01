// SPDX-License-Identifier: Apache-2.0
/**
 * The alert rules.
 *
 * Two consumers read the same rule set, and they must not drift:
 *
 * - **Prometheus** evaluates `deploy/observability/prometheus-rules.yaml`
 *   against a scraped `/metrics`. That is the production path, and it is what
 *   gives an operator `for:`-windows and Alertmanager routing.
 * - **The gateway** evaluates {@link DEFAULT_ALERT_RULES} in-process against
 *   the live {@link MetricRegistry}, and reports a fire through the error sink.
 *   That is what makes the rule set testable with no Prometheus, and what an
 *   air-gapped deployment has instead.
 *
 * The rules are **rate-based**, not total-based. A cumulative counter that
 * crossed its threshold once stays crossed forever; an alert that never
 * resolves is one an operator learns to ignore. `rate()` is measured between
 * two evaluations, so the first evaluation establishes a baseline and never
 * fires — the honest reading of "no interval has elapsed yet".
 */

import type { MetricRegistry, MetricSample } from './metrics.ts'

/** A severity the rules and the rule file share. */
export type AlertSeverity = 'warning' | 'critical'

/** One alert definition. */
export interface AlertRule {
  /** A stable id, also the Prometheus alert name. */
  readonly id: string
  /** One line for an operator. */
  readonly summary: string
  /** The severity. */
  readonly severity: AlertSeverity
  /** How long the condition must hold; the rule file's `for:`. */
  readonly for: string
  /** The Prometheus expression, so the file and the code are one decision. */
  readonly expression: string
  /**
   * Evaluate the rule against the live metrics.
   * @param view - the current values and the rates since the last evaluation.
   * @returns whether the rule fires.
   */
  evaluate(view: AlertView): boolean
  /**
   * The value the rule read, for the operator-facing message.
   * @param view - the same view `evaluate` received.
   * @returns the number that fired (or did not).
   */
  valueOf(view: AlertView): number
}

/** A fired alert. */
export interface FiredAlert {
  /** The rule's id. */
  readonly id: string
  /** The operator-facing summary. */
  readonly summary: string
  /** The severity. */
  readonly severity: AlertSeverity
  /** The value that fired it, for the message. */
  readonly value: number
  /** When it fired (ISO 8601). */
  readonly at: string
}

/** What a rule reads. */
export interface AlertView {
  /** A family's sum across every label combination. */
  total(name: string): number
  /** One series' value; `0` when it was never observed. */
  value(name: string, labels?: Readonly<Record<string, string>>): number
  /**
   * A counter's per-second rate since the previous evaluation.
   *
   * `0` on the first evaluation, and `0` when the counter is absent.
   */
  rate(name: string): number
}

/** The thresholds, kept in one place so a test and an operator read one table. */
export interface AlertThresholds {
  /** Guardrail degradations per second that constitute a sustained rise. */
  readonly guardrailDegradedRate: number
  /** Budget-snapshot age in seconds that makes the snapshot stale. */
  readonly budgetSnapshotAgeSeconds: number
  /** Ledger rows waiting that make the ledger lag. */
  readonly ledgerPendingRecords: number
  /** Provider errors as a fraction of conversations. */
  readonly providerErrorRatio: number
  /** Policy verification failures per second. */
  readonly policyVerificationFailureRate: number
  /** Plugin failures per second. */
  readonly pluginErrorRate: number
}

/** The defaults the committed rule file uses. */
export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = Object.freeze({
  // One degradation in a five-minute window is already an incident: a
  // degraded guardrail is a control that silently stopped controlling.
  guardrailDegradedRate: 1 / 300,
  budgetSnapshotAgeSeconds: 900,
  ledgerPendingRecords: 1_000,
  providerErrorRatio: 0.05,
  policyVerificationFailureRate: 0,
  pluginErrorRate: 0,
})

/** Build the rule set for a set of thresholds. */
export function alertRules(thresholds: AlertThresholds = DEFAULT_ALERT_THRESHOLDS): readonly AlertRule[] {
  return [
    {
      id: 'GatewayGuardrailDegraded',
      summary: 'A guardrail decision degraded — the control is failing silently',
      severity: 'critical',
      for: '5m',
      expression: 'sum(rate(gateway_guardrail_degraded_total[5m])) > 0',
      evaluate: view => view.rate('gateway_guardrail_degraded_total') > thresholds.guardrailDegradedRate,
      valueOf: view => view.rate('gateway_guardrail_degraded_total'),
    },
    {
      id: 'GatewayBudgetSnapshotStale',
      summary: 'The budget snapshot is older than the configured staleness bound',
      severity: 'warning',
      for: '10m',
      expression: 'gateway_budget_snapshot_age_seconds > 900',
      evaluate: view => view.value('gateway_budget_snapshot_age_seconds') > thresholds.budgetSnapshotAgeSeconds,
      valueOf: view => view.value('gateway_budget_snapshot_age_seconds'),
    },
    {
      id: 'GatewayLedgerLag',
      summary: 'Usage rows are queued faster than the ledger drains them',
      severity: 'warning',
      for: '5m',
      expression: 'gateway_ledger_pending_records > 1000',
      evaluate: view => view.value('gateway_ledger_pending_records') > thresholds.ledgerPendingRecords,
      valueOf: view => view.value('gateway_ledger_pending_records'),
    },
    {
      id: 'GatewayProviderErrorRate',
      summary: 'A provider error rate exceeds the threshold',
      severity: 'critical',
      for: '5m',
      expression: 'sum(rate(gateway_provider_error_total[5m])) / clamp_min(sum(rate(gateway_conversations_total[5m])), 1) > 0.05',
      evaluate: (view) => {
        const requests = view.rate('gateway_conversations_total')
        if (requests === 0) return false
        return view.rate('gateway_provider_error_total') / requests > thresholds.providerErrorRatio
      },
      valueOf: (view) => {
        const requests = view.rate('gateway_conversations_total')
        return requests === 0 ? 0 : view.rate('gateway_provider_error_total') / requests
      },
    },
    {
      id: 'GatewayPolicyVerificationFailure',
      summary: 'A distributed policy or budget bundle failed verification',
      severity: 'critical',
      for: '1m',
      expression: 'sum(rate(gateway_policy_verification_failures_total[5m])) > 0',
      evaluate: view => view.rate('gateway_policy_verification_failures_total') > thresholds.policyVerificationFailureRate,
      valueOf: view => view.rate('gateway_policy_verification_failures_total'),
    },
    {
      id: 'GatewayPluginDegradation',
      summary: 'A plugin is failing — its failure policy may be masking an outage',
      severity: 'warning',
      for: '5m',
      expression: 'sum(rate(gateway_plugin_error_total[5m])) > 0',
      evaluate: view => view.rate('gateway_plugin_error_total') > thresholds.pluginErrorRate,
      valueOf: view => view.rate('gateway_plugin_error_total'),
    },
  ]
}

/** The committed rule set. */
export const DEFAULT_ALERT_RULES: readonly AlertRule[] = alertRules()

/** The evaluator's options. */
export interface AlertEvaluatorOptions {
  /** The rules; defaults to {@link DEFAULT_ALERT_RULES}. */
  readonly rules?: readonly AlertRule[]
  /** The clock; injected so a test can advance the window. */
  readonly now?: () => Date
}

/** Turn a metric sample's labels into a lookup key. */
function labelKey(labels: Readonly<Record<string, string>>): string {
  return Object.entries(labels)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join(',')
}

/**
 * Evaluate the rules against a registry, remembering the previous reading so a
 * counter's rate is an interval, not a lifetime average.
 */
export class AlertEvaluator {
  private readonly rules: readonly AlertRule[]
  private readonly now: () => Date
  private previous = new Map<string, number>()
  private previousAt: number | undefined

  constructor(options: AlertEvaluatorOptions = {}) {
    this.rules = options.rules ?? DEFAULT_ALERT_RULES
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Evaluate every rule.
   *
   * The first call only establishes the baseline. That is deliberate: a
   * process that just started has no rate to compute, and firing on a
   * lifetime total would alert on history the operator already knows about.
   * @param registry - the live metrics.
   * @returns the alerts that fired, in rule order.
   */
  evaluate(registry: MetricRegistry): readonly FiredAlert[] {
    const at = this.now()
    const samples = registry.samples()
    const current = new Map<string, number>()
    for (const sample of samples) {
      if (sample.type !== 'counter') continue
      const key = `${sample.name}\u0000${labelKey(sample.labels)}`
      current.set(key, sample.value ?? 0)
    }
    // Per-family totals: a rule asks for a family's rate, not one series'.
    const totals = new Map<string, number>()
    for (const sample of samples) {
      if (sample.type !== 'counter') continue
      totals.set(sample.name, (totals.get(sample.name) ?? 0) + (sample.value ?? 0))
    }
    const previousTotals = new Map<string, number>()
    for (const [key, value] of this.previous) {
      const [name] = key.split('\u0000')
      previousTotals.set(name!, (previousTotals.get(name!) ?? 0) + value)
    }
    const elapsedSeconds = this.previousAt === undefined ? 0 : Math.max(0, (at.getTime() - this.previousAt) / 1_000)
    const baseline = this.previousAt === undefined

    const view: AlertView = {
      total: name => totals.get(name) ?? 0,
      value: (name, labels = {}) => {
        const sample = samples.find(entry => entry.name === name && labelKey(entry.labels) === labelKey(labels))
        return sample?.value ?? 0
      },
      rate: (name) => {
        if (baseline || elapsedSeconds === 0) return 0
        const now = totals.get(name) ?? 0
        const before = previousTotals.get(name) ?? 0
        return Math.max(0, now - before) / elapsedSeconds
      },
    }

    const fired: FiredAlert[] = []
    for (const rule of this.rules) {
      let hits: boolean
      try {
        hits = rule.evaluate(view)
      } catch {
        // A broken rule must not take the evaluation loop down.
        continue
      }
      if (!hits) continue
      fired.push({
        id: rule.id,
        summary: rule.summary,
        severity: rule.severity,
        value: rule.valueOf(view),
        at: at.toISOString(),
      })
    }

    this.previous = current
    this.previousAt = at.getTime()
    return fired
  }
}

/**
 * The metric names the design's rule set depends on.
 *
 * A rule whose series is absent is silent, which is correct for a healthy run
 * but indistinguishable from a deployment that never emits it. The rule-file
 * check asserts every name here is documented and emitted.
 */
export const ALERT_METRICS = Object.freeze([
  'gateway_conversations_total',
  'gateway_guardrail_degraded_total',
  'gateway_budget_snapshot_age_seconds',
  'gateway_ledger_pending_records',
  'gateway_provider_error_total',
  'gateway_policy_verification_failures_total',
  'gateway_plugin_error_total',
]) as readonly string[]

/** The Prometheus text a `/alerts` scrape would report, for an air-gapped run. */
export function renderFiredAlerts(alerts: readonly FiredAlert[]): string {
  return alerts
    .map(alert => `${alert.id}{severity="${alert.severity}"} 1`)
    .join('\n')
}

/** A sample's value, for a caller formatting a log line. */
export function sampleValue(samples: readonly MetricSample[], name: string): number | undefined {
  return samples.find(sample => sample.name === name)?.value
}
