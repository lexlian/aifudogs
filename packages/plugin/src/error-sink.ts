// SPDX-License-Identifier: Apache-2.0
/**
 * The plugin error sink.
 *
 * A plugin failure is attributable to a named plugin, a named phase, and a
 * declared policy. The sink is where that attribution lands: a structured log
 * today, an OTel export and an alert later, without changing the runtime.
 *
 * The sink never throws. A sink that throws must not take the request down
 * with it — the failure is already being reported.
 */

import type { FailurePolicy } from './failure.ts'
import type { Phase } from './phase.ts'

/** One reported plugin failure. */
export interface PluginErrorReport {
  /** The plugin that threw. */
  readonly plugin: string
  /** The phase it threw in. */
  readonly phase: Phase
  /** The policy that was applied to the failure. */
  readonly policy: FailurePolicy
  /** The request the failure belongs to. */
  readonly requestId: string
  /** The thrown value. */
  readonly error: unknown
  /**
   * Whether the thrown value was a deliberate `GatewayError`.
   *
   * A policy deny (403), a budget refusal (402/429) and a validation refusal
   * are decisions, not faults: the plugin threw on purpose so the request keeps
   * its own status. The distinction lets the metric layer count them as phase
   * refusals without inflating the contained-failure counter.
   */
  readonly deliberate?: boolean
  /** When the failure was observed. */
  readonly at: string
}

/** Where plugin failures are reported. */
export interface ErrorSink {
  /**
   * Report one plugin failure.
   * @param report - the failure.
   */
  report(report: PluginErrorReport): void
}

/**
 * A sink that keeps every report in memory. The test suites use it to assert
 * that a failure was both reported and attributed.
 * @returns the sink, with its collected reports.
 */
export function createMemoryErrorSink(): ErrorSink & { readonly reports: PluginErrorReport[] } {
  const reports: PluginErrorReport[] = []
  return {
    reports,
    report(report: PluginErrorReport): void {
      reports.push(report)
    },
  }
}

/**
 * A sink that writes one structured line per failure.
 * @param write - the line writer; defaults to `console.error`.
 * @returns the sink.
 */
export function createConsoleErrorSink(write: (line: string) => void = line => console.error(line)): ErrorSink {
  return {
    report(report: PluginErrorReport): void {
      try {
        write(JSON.stringify({
          level: 'error',
          msg: 'gateway plugin failure',
          plugin: report.plugin,
          phase: report.phase,
          policy: report.policy,
          requestId: report.requestId,
          error: report.error instanceof Error ? report.error.message : String(report.error),
          at: report.at,
        }))
      } catch {
        // A broken sink must not escalate the failure it was asked to report.
      }
    },
  }
}

/** A sink that discards every report. */
export function createNoopErrorSink(): ErrorSink {
  return { report(): void { /* discarded on purpose */ } }
}

// ─────────────────────────────────────────────────────────────────────────────
// OTel-shaped and alerting sinks
// ─────────────────────────────────────────────────────────────────────────────

/** One span record, in the shape a tracer exporter consumes. */
export interface SpanRecord {
  /** The span's name. */
  readonly name: string
  /** The span's attributes. */
  readonly attributes: Readonly<Record<string, unknown>>
  /** When the span was recorded. */
  readonly at: string
}

/** Something that records spans — the seam an OTel tracer plugs into. */
export interface SpanRecorder {
  /**
   * Record one span.
   * @param span - the span.
   */
  record(span: SpanRecord): void
}

/**
 * A sink that turns each plugin failure into a span.
 *
 * The span carries the plugin, the phase, and the policy, so a trace shows
 * which plugin degraded a request — a trace without taking
 * an OTel SDK dependency in the adapter.
 * @param recorder - the span recorder.
 * @returns the sink.
 */
export function createTracingErrorSink(recorder: SpanRecorder): ErrorSink {
  return {
    report(report: PluginErrorReport): void {
      try {
        recorder.record({
          name: 'gateway.plugin.failure',
          attributes: {
            'gateway.plugin': report.plugin,
            'gateway.phase': report.phase,
            'gateway.policy': report.policy,
            'gateway.request_id': report.requestId,
            'error.message': report.error instanceof Error ? report.error.message : String(report.error),
          },
          at: report.at,
        })
      } catch {
        // A recorder failure must not escalate the failure it recorded.
      }
    },
  }
}

/**
 * A sink that raises an alert for every contained failure.
 *
 * An operator can route this to a pager or a chat channel; the runtime never
 * assumes the alert was delivered.
 * @param onAlert - the alert handler.
 * @returns the sink.
 */
export function createAlertErrorSink(onAlert: (report: PluginErrorReport) => void): ErrorSink {
  return {
    report(report: PluginErrorReport): void {
      try {
        onAlert(report)
      } catch {
        // An alerting failure must not escalate the failure it reported.
      }
    },
  }
}

/**
 * A sink that fans one report out to several sinks.
 * @param sinks - the sinks.
 * @returns the composite sink.
 */
export function createCompositeErrorSink(...sinks: readonly ErrorSink[]): ErrorSink {
  return {
    report(report: PluginErrorReport): void {
      for (const sink of sinks) {
        try {
          sink.report(report)
        } catch {
          // One sink's failure must not starve the others.
        }
      }
    },
  }
}
