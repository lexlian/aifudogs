// SPDX-License-Identifier: Apache-2.0
/**
 * Public contracts for `@aifudogs/gateway-tokenizer`.
 *
 * Frozen here. `TokenizerConfig` mirrors
 * the `tokenizer` block of `CliConfig` / `gateway.config.yaml` but is
 * declared locally so this package has no dependency on `cli`.
 */

export type TokenizerMode = 'heuristic' | 'local' | 'provider'

/** A synchronous, hot-path-safe token counter. */
export interface TokenCounter {
  readonly source: TokenizerMode
  count(text: string): number
}

/** The Anthropic count API client; async by nature, not used on the hot path. */
export interface AsyncTokenCounter {
  readonly source: 'provider'
  count(text: string): Promise<number>
}

/** The shape of `config.tokenizer`, declared locally. */
export interface TokenizerConfig {
  readonly mode?: TokenizerMode
  readonly local?: {
    readonly encoding?: 'o200k_base' | 'cl100k_base'
  }
  readonly provider?: {
    readonly baseUrl?: string
    readonly apiKeyEnv?: string
    readonly model?: string
    readonly timeoutMs?: number
  }
}
