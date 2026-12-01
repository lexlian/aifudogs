// SPDX-License-Identifier: Apache-2.0
/**
 * Type-level compatibility with `dsh-llm`.
 *
 * The canonical request, response, and stream types extend `dsh-llm`'s
 * `TokenUsage` and `StreamChunk` rather than duplicating them, and the
 * gateway's own types must be accepted wherever `dsh-llm`'s are. `gateway-core`
 * cannot depend on `dsh-llm` at runtime (the core is pure types and logic), so `dsh-llm` is a devDependency and this file proves the
 * assignability at compile time.
 *
 * The `extends` conditional types below fail the build with a readable error
 * if the shapes drift. They emit no JavaScript.
 */

import type {
  StreamChunk as DshStreamChunk,
  TokenUsage as DshTokenUsage,
} from '@deepseek-ai/dsh-llm/types'
import type { StreamChunk, TokenUsage } from './types.ts'

/** A canonical usage record is accepted wherever a `dsh-llm` usage is. */
export type _TokenUsageCompatible =
  TokenUsage extends DshTokenUsage
    ? true
    : { error: 'the gateway TokenUsage is not assignable to dsh-llm TokenUsage' }

/** Every canonical chunk is a valid `dsh-llm` chunk. */
export type _StreamChunkCompatible =
  StreamChunk extends DshStreamChunk
    ? true
    : { error: 'the gateway StreamChunk is not assignable to dsh-llm StreamChunk' }
