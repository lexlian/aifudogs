// SPDX-License-Identifier: Apache-2.0
/**
 * The `compress` phase plugin (D-C05-8, D-C05-9).
 *
 * Stage 1 is deterministic and pure: `@aifudogs/gateway-compression` rewrites
 * only the live zone, and this plugin makes that pass a declared phase
 * contribution with a `fail-open` policy. The compressor owns no state, so
 * there is nothing to load or dispose here; the profile is the deployment's
 * choice and is validated at construction.
 *
 * A throw inside `compressMessages` is caught here rather than left to the
 * runtime's failure policy: the row must say `degraded: true` and the request
 * must pass through unchanged. A silent fail-open would overstate savings.
 */

import { compressMessages, resolveProfile } from '@aifudogs/gateway-compression'
import type { CompressionProfile, CompressionResult } from '@aifudogs/gateway-compression'
import { definePlugin, setCompressionFacts } from '@aifudogs/gateway-plugin'
import type { CompressionFacts, GatewayPlugin } from '@aifudogs/gateway-plugin'

/**
 * A build-time proof that the compression package's result and the plugin
 * contract's fact shape agree. `CompressionFacts` aliases the canonical
 * `core.UsageCompressionFacts`, so this also proves result → ledger: if the
 * result grows a required field the ledger type lacks (or vice versa), this
 * file stops compiling — the only place the two packages meet (the same
 * pattern as `cache-lookup.ts`).
 */
const factsShape: (result: CompressionResult) => CompressionFacts = result => result

/** The options the `compress` plugin takes. */
export interface CompressionPluginOptions {
  /** The plugin name; defaults to `compression.extractive`. */
  readonly name?: string
  /** The profile overrides; omitted means the stage-1 defaults. */
  readonly profile?: Partial<CompressionProfile>
  /**
   * The token estimator for the fact's before/after counts.
   *
   * The composition root injects the configured global tokenizer's counter.
   * When omitted, the plugin falls back to the core heuristic — the global
   * tokenizer's default `heuristic` mode (CJK 1:1, otherwise chars/4).
   */
  readonly countTokens?: (text: string) => number
}

/**
 * Create the stage-1 `compress` producer.
 * @param options - the profile and estimator.
 * @returns the plugin.
 * @throws {RangeError} when the profile names a stage or option this cycle
 *   does not implement.
 */
export function compressionPlugin(options: CompressionPluginOptions = {}): GatewayPlugin {
  const profile = resolveProfile(options.profile)
  return definePlugin({
    name: options.name ?? 'compression.extractive',
    phase: 'compress',
    onError: 'fail-open',
    apply(_ctx, hooks) {
      hooks.on('compress', (scope, request) => {
        try {
          const compressed = compressMessages(request.messages, {
            profile,
            ...(options.countTokens === undefined ? {} : { countTokens: options.countTokens }),
          })
          if (compressed.result.applied) request.messages = compressed.messages
          setCompressionFacts(scope, factsShape(compressed.result))
        } catch (error) {
          setCompressionFacts(scope, {
            applied: false,
            stage: profile.stage,
            tokensBefore: 0,
            tokensAfter: 0,
            degraded: true,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      })
    },
  })
}
