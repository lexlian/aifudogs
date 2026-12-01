// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-http` — the data plane.
 *
 * | Concern | Module |
 * |---|---|
 * | Routes on `dsh-host-webserver`, request lifecycle | {@link server.ts} |
 * | Routes by concern (chat, models, messages, admin, health) | {@link routes/} |
 * | Transport primitives (body, JSON, errors, method) | {@link transport.ts} |
 * | Admission, request ids, counters | {@link admission.ts} |
 * | The one usage record both data-plane routes write | {@link usage-record.ts} |
 * | SSE response writer (head, heartbeat, terminal frames) | {@link streaming.ts} |
 * | SSE headers, backpressure, heartbeat | {@link sse.ts} |
 * | SSRF-safe egress | {@link egress.ts} |
 * | Trusted proxies | {@link peer.ts} |
 * | Health and readiness | {@link readiness.ts} |
 * | Drain and in-flight accounting | {@link in-flight.ts} |
 * | The Prometheus registry and the design's metric set | {@link metrics.ts}, {@link observability.ts} |
 * | `gen_ai.*` spans and the JSON exporter (D42) | {@link spans.ts} |
 * | Alert rules | {@link alerts.ts} |
 *
 * The provider dispatch seam (`UpstreamDispatch`) is implemented outside this
 * package; this package runs every request through the plugin runtime's phases
 * and renders the result with `gateway-core`'s wire codec.
 */

export { DEFAULT_DRAIN_GRACE_MS, DEFAULT_MAX_BODY_BYTES, ROUTES, defineGatewayServer } from './server.ts'
export type {
  AccessLogEntry,
  AccessLogPhase,
  AnthropicPassthrough,
  GatewayAuditAnchors,
  GatewayAuditHead,
  GatewayAuditStatus,
  GatewayServerControl,
  GatewayServerOptions,
  UpstreamDispatch,
  UsageSinkRecord,
} from './server.ts'

export { InFlightGate } from './in-flight.ts'
export type { DrainResult, InFlightGateOptions } from './in-flight.ts'

export { EgressPolicy, isPrivateAddress } from './egress.ts'
export type { AddressResolver, EgressDecision, EgressPolicyOptions } from './egress.ts'

export { ipInCidr, resolveClientAddress } from './peer.ts'
export type { ClientAddress } from './peer.ts'

export { Readiness } from './readiness.ts'
export type { ReadinessCheck, ReadinessOptions, ReadinessReport } from './readiness.ts'

export {
  DEFAULT_UPSTREAM_HEALTH_PATH,
  DEFAULT_UPSTREAM_PROBE_TIMEOUT_MS,
  UpstreamProbes,
  createUpstreamProbes,
  probeUpstream,
} from './upstream-probe.ts'
export type {
  UpstreamProbeOptions,
  UpstreamProbeResult,
  UpstreamProbeSource,
  UpstreamProbeState,
  UpstreamProbeTarget,
  UpstreamProbesOptions,
} from './upstream-probe.ts'

export {
  DEFAULT_HEARTBEAT_MS,
  SSE_HEADERS,
  collect,
  withHeartbeat,
  writeHeartbeat,
  writeSSE,
  writeSSEHead,
} from './sse.ts'

export { requestOutcomeOf } from './outcome.ts'
export type { RequestOutcomeOptions } from './outcome.ts'

export { DEFAULT_DURATION_BUCKETS, MetricRegistry, gaugeOf } from './metrics.ts'
export type { CounterHandle, GaugeHandle, HistogramHandle, LabelSet, MetricSample, MetricType } from './metrics.ts'

export { GatewayMetrics } from './observability.ts'
export type { GuardrailDecision, GuardrailTally, DataPlaneTelemetry, TelemetryTrendPoint, UsageMetricFacts } from './observability.ts'

export { JsonlSpanExporter, buildGenAiSpan, createMemorySpanExporter, spanOfRequest } from './spans.ts'
export type { GenAiOperation, GenAiSpan, GenAiSpanFacts, JsonlSpanExporterOptions, MemorySpanExporter, SpanExporter } from './spans.ts'

export {
  ALERT_METRICS,
  AlertEvaluator,
  DEFAULT_ALERT_RULES,
  DEFAULT_ALERT_THRESHOLDS,
  alertRules,
  renderFiredAlerts,
  sampleValue,
} from './alerts.ts'
export type {
  AlertEvaluatorOptions,
  AlertRule,
  AlertSeverity,
  AlertThresholds,
  AlertView,
  FiredAlert,
} from './alerts.ts'
