// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-provider` — the first-party provider adapters.
 *
 * | Concern | Module |
 * |---|---|
 * | The OpenAI-compatible / local / oMLX route | {@link openai-compatible.ts} |
 * | The byte-level SSE scanner | {@link sse.ts} |
 * | The `eventsource-parser` oracle | {@link oracle.ts} |
 * | Upstream failure classification | {@link errors.ts} |
 *
 * The adapter implements the `UpstreamDispatch` seam the HTTP layer accepts,
 * so the gateway's own pipeline never sees a provider's wire shape. The seam
 * and the credential injector are declared in `@aifudogs/gateway-core`.
 */

import type { DispatchScope } from '@aifudogs/gateway-core'

export type { DispatchScope }

export { createOpenAICompatibleDispatch, listProviderModels, mapUsage } from './openai-compatible.ts'
export type {
  OpenAICompatibleCredential,
  OpenAICompatibleDispatch,
  OpenAICompatibleOptions,
  ProviderModel,
} from './openai-compatible.ts'

export { SSEByteScanner, SSEParser, parseSSE } from './sse.ts'
export type { SSEByteScannerOptions, SSEEvent } from './sse.ts'

export { assertNativeIfRequired, loadNativeBinding, nativeAvailable } from './native.ts'
export type { NativeSseBinding } from './native.ts'

export { createOracleParser } from './oracle.ts'
export type { SSEOracleParser } from './oracle.ts'

export { classifyErrorCode, FAILURE_ROWS, classifyTransportError, classifyUpstreamStatus, parseRetryAfter, upstreamError } from './errors.ts'
export type {
  FailureRetryPolicy,
  FailureRow,
  UpstreamFailureAction,
  UpstreamFailureClass,
} from './errors.ts'
