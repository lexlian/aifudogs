// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-plugin` — the Cordis adapter.
 *
 * This package is the **only** package in the workspace that imports
 * `@aifudogs/cordis`. Every other gateway package imports this one, so the
 * framework's API surface is absorbed by one boundary and a Cordis upgrade
 * touches one package.
 *
 * It provides the eight adaptations the adapter boundary requires:
 *
 * | Adaptation | Module |
 * |---|---|
 * | A1 phase/priority ordering | {@link phase.ts} |
 * | A2 per-plugin failure policy | {@link failure.ts} |
 * | A3 request-scoped context | {@link scope.ts} |
 * | A4 durable-state boundary | {@link state.ts} |
 * | A5 stream-chunk hook | {@link chunk.ts} |
 * | A7 `emit` starvation guard | {@link emit.ts} |
 *
 * A6 (config generation semantics) and A8 (vendor pin + patch discipline) are
 * owned by the policy and control-plane layers, not by this package.
 */

export { GatewayRuntime, PLUGIN_ERROR_EVENT, PLUGIN_ORDER_EVENT, PLUGIN_ERROR_METRIC, PLUGIN_DEGRADED_ALLOWED_METRIC, OPENING_PHASES, CLOSING_PHASES, REQUEST_PHASES } from './runtime.ts'
export type {
  GatewayRuntimeOptions,
  PhaseSpan,
  PhaseSpanOutcome,
  PlannedHandler,
  PlannedInspector,
  PluginInventoryEntry,
  RuntimePlanSnapshot,
  PluginOrderEntry,
  RoutePolicyOverrides,
  RunOptions,
} from './runtime.ts'

export { BUNDLE_FORMAT_VERSION, canonicalJson, compileBundle, createHmacSigner, verifyBundle } from './bundle.ts'
export type { BundleSigner, ConfigBundle } from './bundle.ts'

export { createRedisStateService, createMemoryRedis } from './state-redis.ts'
export type { RedisLike } from './state-redis.ts'

export {
  BOUNDARY_MAX_BYTES,
  BOUNDARY_PROTOCOL,
  BOUNDARY_VERSION,
  decodeEnvelope,
  encodeRequestView,
  parseDecision,
} from './marshalling.ts'
export type { BoundaryEnvelope, Tier2Decision, Tier2RequestView } from './marshalling.ts'

export { definePlugin } from './define-plugin.ts'
export type { GatewayPlugin, PluginOptions } from './define-plugin.ts'

export {
  assertPhaseDeclaration,
  isPhase,
  PHASE_INVARIANTS,
  PHASE_ORDER,
  PHASES,
  PhaseContributionError,
  PhaseOrderError,
  phaseOrder,
  requiresBefore,
  resolvePhaseOrder,
} from './phase.ts'
export type { Phase, PhaseInvariant } from './phase.ts'

export { containFailure, DEFAULT_FAILURE_POLICY, FAILURE_POLICIES, isFailurePolicy, resolvePolicy } from './failure.ts'
export type {
  ContainedFailureOutcome,
  ContainedFailureReport,
  ContainFailureInput,
  FailurePolicy,
  FailureScope,
} from './failure.ts'

export {
  createAlertErrorSink,
  createCompositeErrorSink,
  createConsoleErrorSink,
  createMemoryErrorSink,
  createNoopErrorSink,
  createTracingErrorSink,
} from './error-sink.ts'
export type { ErrorSink, PluginErrorReport, SpanRecord, SpanRecorder } from './error-sink.ts'

export { createAdmissionScope } from './admission.ts'
export type {
  AdmissionHandle,
  AdmissionInput,
  AdmissionOutcome,
  AdmissionScope,
  AdmissionState,
  GatewayListener,
} from './admission.ts'

export {
  DATA_CLASS_KEY,
  POLICY_DECISION_KEY,
  createRequestScope,
  deriveCacheNamespace,
  requestEventTarget,
} from './scope.ts'
export type {
  CreateRequestScopeOptions,
  Degradation,
  PolicyDecisionRecord,
  RequestScope,
  RequestScopeHandle,
} from './scope.ts'

export { createScopeState } from './scope-state.ts'
export type { ScopeState } from './scope-state.ts'

export {
  ABORT_CONTROLLER_KEY,
  abortReasonOf,
  abortRequest,
  attachAbortController,
  requestAbortSignal,
} from './abort.ts'
export type { AbortReason } from './abort.ts'

export { createMemoryStateService, createNoopStateService } from './state.ts'
export type { BudgetReservation, BudgetTarget, CounterDimension, ReserveManyOptions, ReservationTarget, ReserveOptions, StateService } from './state.ts'

export {
  AUDIT_RECORD_HASH_KEY,
  AUDIT_RESPONSE_KEY,
  BILLING_FACTS_KEY,
  CONTROL_CONTEXT_KEY,
  BUDGET_FACTS_KEY,
  BUDGET_RESERVATION_KEY,
  CACHE_DECISION_KEY,
  CACHE_FACTS_KEY,
  CACHE_PLAN_METADATA_KEY,
  COMPRESSION_FACTS_KEY,
  RESPONSE_CHUNKS_KEY,
  TOOL_CALL_FACTS_KEY,
  TRACE_ID_KEY,
  GUARDRAIL_FACTS_KEY,
  GUARDRAIL_CATEGORY_PATTERN,
  GUARDRAIL_MODES,
  INTENT_CLASSIFICATION_KEY,
  REQUEST_OUTCOME_KEY,
  WRITEBACK_FACTS_KEY,
  attributionRecord,
  auditRecordHash,
  auditResponse,
  billingFacts,
  billingPriceOf,
  budgetFacts,
  budgetReservation,
  cacheDecision,
  cacheDecisionRecord,
  cacheFacts,
  cachePlanFromScope,
  cachePlanOf,
  compressionFacts,
  controlContext,
  formatCachePlanHeader,
  guardrailDecisionRecord,
  guardrailFacts,
  intentClassification,
  isGuardrailCategory,
  isGuardrailMode,
  phaseOutcomes,
  requestOutcome,
  responseChunks,
  routeDecisionRecord,
  setAuditRecordHash,
  setAuditResponse,
  setBillingFacts,
  setControlContext,
  setBudgetFacts,
  setBudgetReservation,
  setCacheDecision,
  setCacheFacts,
  setCachePlan,
  setCachePlanFacts,
  setCompressionFacts,
  setGuardrailFacts,
  setIntentClassification,
  setPhaseOutcomes,
  setRequestOutcome,
  setResponseChunks,
  setToolCallFacts,
  setTraceId,
  setWriteback,
  toolCallFacts,
  traceId,
  writeback,
} from './facts.ts'
export type {
  AuditResponseFacts,
  AttributionRecord,
  AttributionRecordUsage,
  ControlContextFacts,
  BillingFact,
  BillingFacts,
  BudgetFacts,
  CacheDecisionRecord,
  CacheDecisionRecordFacts,
  BudgetWarning,
  CacheDecisionFacts,
  CacheFacts,
  CachePlanFacts,
  CachedResponse,
  CompressionFacts,
  GuardrailChannel,
  GuardrailDecisionRecord,
  GuardrailFacts,
  GuardrailHit,
  GuardrailLayer,
  GuardrailMode,
  GuardrailSurface,
  IntentClassificationFacts,
  PhaseOutcomesFacts,
  RequestOutcome,
  ResponseChunksFacts,
  RouteDecisionFacts,
  RouteDecisionRecord,
  ToolCallFacts,
  UnpricedBillingFacts,
  WritebackFacts,
} from './facts.ts'

export { ChunkAbort, runChunkWaterfall, ToolCallAssembler } from './chunk.ts'
export type { AssembledToolCall, ChunkInspector, ChunkInspectorFailure, ChunkVerdict } from './chunk.ts'

export { emitGuarded } from './emit.ts'
export type { GuardedEmitResult } from './emit.ts'

export type { AdmissionHandler, HookHandler, HookOptions, HookRegistry } from './hooks.ts'
export type { Awaitable } from './types.ts'

// ─────────────────────────────────────────────────────────────────────────────
// The framework boundary
//
// `gateway-plugin` is the only package that may import the framework. Every
// other gateway package reaches Cordis through these re-exports, so a framework
// upgrade still touches one package.
// ─────────────────────────────────────────────────────────────────────────────

export { Context } from '@aifudogs/cordis'
export type { Fiber } from '@aifudogs/cordis'
