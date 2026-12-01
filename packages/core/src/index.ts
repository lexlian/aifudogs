// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-core` — canonical types and the error taxonomy.
 *
 * The package depends on nothing but the harness's `@deepseek-ai/dsh-util-values`
 * and `@deepseek-ai/dsh-brand` in the target layout;
 * today it depends on nothing at all, because it is pure types and pure logic.
 */

export type {
  ChatMessage,
  ChatParameters,
  ContentPart,
  DispatchThunk,
  GatewayAction,
  GatewayRequest,
  Principal,
  ResponseFormat,
  RouteDecision,
  StreamChunk,
  TerminalAttempt,
  TerminalError,
  TokenUsage,
  CacheWriteTokens,
  CacheWriteTtl,
  ToolCallDelta,
  ToolCallId,
  ToolChoice,
  ToolDefinition,
} from './types.ts'

// The compressor's live zone has one definition: the compressor and the cache
// prefix segmenter both read it from here rather than carrying their own copy.
export { liveZoneIndexOf } from './messages.ts'

export { GatewayError, toErrorBody } from './errors.ts'
export type { ErrorBody, GatewayErrorCode } from './errors.ts'
export { ERROR_STATUS } from './errors.ts'

// The org scope and its path grammar live in one place. Identity,
// policy, the ledger and the control plane render and parse through this
// module instead of carrying their own copy.
export {
  LEGACY_SCOPE_ROOT,
  ORG_LEVELS,
  isScopePath,
  parseScopePath,
  pickScope,
  scopeCovers,
  scopePath,
  scopeSegments,
  scopeWithin,
} from './org.ts'
export type { OrgLevelField, OrgScope } from './org.ts'

// One operation-grant grammar. `policy` re-exports these for its existing
// consumers; `identity` and `control` import them from here, the bottom of the
// graph. The vocabulary, its fold and its `All` expansion have one definition.
export {
  GATEWAY_OPERATIONS,
  MODEL_OPERATIONS,
  OPERATIONS,
  allImplies,
  capabilityFor,
  expandAll,
  foldOperationGrant,
  grantsOperation,
  isOperation,
  normaliseOperations,
  operationScope,
} from './operations.ts'
export type { Operation, OperationCapability, OperationGrant } from './operations.ts'

export {
  formatTraceparent,
  generateTraceId,
  parseChatRequest,
  parseTraceparent,
  renderChunkFrames,
  renderOpenAICompletion,
  renderOpenAIModels,
  renderOpenAIStream,
  renderUsage,
  requestIdFrom,
  traceparent,
} from './codec.ts'
export type {
  HeaderBag,
  ParseChatRequestOptions,
  RenderModelInput,
  RenderModelOptions,
  RenderedFrame,
  TraceContext,
} from './codec.ts'

// The Anthropic error envelope's type table lives beside the other wire
// shapes; the HTTP transport reads it instead of encoding it as a ternary.
export { anthropicErrorType, ANTHROPIC_ERROR_TYPE, ANTHROPIC_ERROR_TYPE_DEFAULT } from './anthropic-errors.ts'

// The cache policy grammar's one home. cache and http both depend on
// core, so no package edge moves; the cache package re-exports these for its
// existing consumers.
export {
  CACHE_STYLE_VALUES,
  CACHE_TTL_VALUES,
  DEFAULT_L0_POLICY,
  DEFAULT_L1_POLICY,
  DEFAULT_MIN_PREFIX_TOKENS,
  L1_STORE_VALUES,
  OPEN_AI_MODE_VALUES,
  OPEN_AI_TTL_VALUES,
} from './cache-policy.ts'
export type {
  CachePolicy,
  CacheStyle,
  CacheTtl,
  L0Policy,
  L1Policy,
  L1Store,
  OpenAiCacheMode,
  OpenAiTtl,
} from './cache-policy.ts'

export { isCanonicalParameterSpec, PARAMETER_SPECS } from './parameters.ts'
export type { CanonicalParameterSpec, ParameterSpec, WireOnlyParameterSpec } from './parameters.ts'

// The failover attempt record owns its key, typed reader and hop rule
// here, beside `UsageAttempt`. Routing writes through the key and HTTP reads
// through the reader; neither keeps a mirrored string or a shadow decoder.
export {
  addTokenUsage,
  attemptsOf,
  attributionBudgetTags,
  FAILOVER_ATTEMPTS,
  hopsOf,
  requestedModelOf,
  servedModelOf,
  terminalChunk,
  UsageAccumulator,
} from './usage.ts'
export {
  canonicalFromClasses,
  classesFromCanonical,
  estimateTextTokens,
  normalizeUsage,
  validateUsageShape,
} from './usage-normalize.ts'
export type { ProviderUsageShape, UsageClasses, UsageShapeReport } from './usage-normalize.ts'
export type {
  AttributionBudgetTags,
  RequestUsage,
  TerminalOptions,
  TerminalReason,
  UsageAttempt,
  UsageAttribution,
  UsageCacheFacts,
  UsageCompressionFacts,
  UsageGuardrailFacts,
  UsageOutcome,
  UsagePrice,
} from './usage.ts'

export { microsToUsdFloat } from './micros.ts'

// The one token estimator. Compression, cache and the ledger all read it.
export { CHARS_PER_TOKEN, estimateTokens } from './estimate.ts'

// ---------------------------------------------------------------------------
// Credential injection and the provider dispatch seam.
//
// Both live here because the provider adapter and the routing package already
// depend on core: the adapter resolves its own credential through the one
// injector instead of receiving a callback from the composition root, and the
// dispatch seam has one declaration instead of two structurally-equal copies.
// ---------------------------------------------------------------------------
export {
  bodyCarriesNoSecret,
  createEnvironmentCredentialResolver,
  createProviderCredentialResolver,
  createStaticCredentialResolver,
  credentialFromProvider,
  injectCredential,
  redactHeaders,
} from './credentials.ts'
export type {
  CredentialProviderLike,
  CredentialResolver,
  CredentialTarget,
  InjectedCredential,
  ProviderCredentialDescriptor,
} from './credentials.ts'
export type { DispatchScope, UpstreamDispatch } from './dispatch.ts'

export {
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_LINE_BYTES,
  parseSSEStream,
  SSEBoundError,
  SSEByteScanner,
} from './sse.ts'
export type { SSEByteScannerOptions, SSEEvent } from './sse.ts'
