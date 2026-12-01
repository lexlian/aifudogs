// SPDX-License-Identifier: Apache-2.0
import { estimateTokens } from '@aifudogs/gateway-core'
import { encode as encodeCl100k } from 'gpt-tokenizer/encoding/cl100k_base'
import { encode as encodeO200k } from 'gpt-tokenizer/encoding/o200k_base'
import type { TokenCounter, TokenizerConfig } from './types.ts'

const DEFAULT_ENCODING = 'o200k_base'

/**
 * Resolve one synchronous counter from config. The encoder function is chosen
 * once, here; `count` only reuses it, so there is no per-call construction.
 * Heuristic delegates to core's single CJK-aware estimator (a pre-flight
 * estimate, never the billed count).
 *
 * `mode: 'provider'` is deliberately refused — the async count client is
 * interface-only this cycle and is not wired by the composition root yet.
 */
export function createSyncTokenizer(config?: TokenizerConfig): TokenCounter {
  const mode = config?.mode ?? 'heuristic'
  switch (mode) {
    case 'heuristic':
      return { source: 'heuristic', count: estimateTokens }
    case 'local': {
      const encoding = config?.local?.encoding ?? DEFAULT_ENCODING
      const encode = encoding === 'cl100k_base' ? encodeCl100k : encodeO200k
      return { source: 'local', count: (text: string): number => encode(text).length }
    }
    case 'provider':
      throw new RangeError(
        'tokenizer.provider: provider token counting is interface-only this cycle; use "heuristic" or "local"',
      )
  }
}
