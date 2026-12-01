// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-compression` — C1 stage 1 (D-C05-8, D-C05-9).
 *
 * | Concern | Module |
 * |---|---|
 * | The profile and result contract | {@link types.ts} |
 * | Deterministic content routing | {@link detect.ts} |
 * | The live-zone elision pass | {@link compress.ts} |
 *
 * Stage 1 is pure and dependency-free beyond the canonical message types. It
 * runs on every request without a model, a network call, or a worker thread,
 * and it never touches the cache hot zone.
 */

export { DEFAULT_PROFILE, compressMessages, estimateTokens, resolveProfile } from './compress.ts'
export { contentTypeOf, isCode, isJson, isLog, SIGNAL_PATTERN, STACK_PATTERN } from './detect.ts'
export type {
  CompressedMessages,
  CompressOptions,
  CompressionContentType,
  CompressionOrder,
  CompressionProfile,
  CompressionResult,
  CompressionStage,
} from './types.ts'
