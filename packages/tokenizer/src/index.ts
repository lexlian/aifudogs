// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-tokenizer` — global tokenizer modes.
 *
 * | Export | Purpose |
 * |---|---|
 * | `createSyncTokenizer` | Synchronous, hot-path-safe counter (heuristic / local) |
 * | `createAnthropicCountClient` | Async provider count client (interface-only this cycle) |
 *
 * Contracts are frozen in `src/types.ts`. This package
 * has no plugin-runtime dependency and adds no dependency to `core`.
 */

export type { AsyncTokenCounter, TokenCounter, TokenizerConfig, TokenizerMode } from './types.ts'
export { createSyncTokenizer } from './sync.ts'
export { createAnthropicCountClient } from './provider.ts'
