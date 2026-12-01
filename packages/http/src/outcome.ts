// SPDX-License-Identifier: Apache-2.0
/**
 * One home for "what outcome did this refusal produce".
 *
 * Three call sites used to carry their own chain from an abort reason, a
 * `ChunkAbort` and the guardrail facts to the `aborted | guardrail | error`
 * vocabulary the usage row, the audit record and the metric label share:
 * the chat catch, the Messages catch and the stream writer. They did not agree
 * on *which* evidence they read, and a route that says `error` where another
 * says `guardrail` is a compliance-reporting bug no single test catches.
 *
 * The shared precedence, in order:
 *
 * 1. guardrail facts whose `action` is `block` → `guardrail`;
 * 2. abort reason `guardrail` → `guardrail`, reason `client` → `aborted`;
 * 3. a `ChunkAbort` raised by the chunk waterfall → `guardrail`;
 * 4. anything else → `error`.
 *
 * The differences between the sites are real, so they are options rather than
 * hidden branches: a caller states which evidence it read, and the precedence
 * above stays one implementation.
 */

import { ChunkAbort, abortReasonOf, guardrailFacts } from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'

/**
 * Which evidence a caller's classification read.
 *
 * Every option defaults to `true`: the documented rule is the one that reads
 * all three. A site that never consulted an input turns it off instead of
 * inheriting a branch it did not have.
 */
export interface RequestOutcomeOptions {
  /**
   * Whether the settled guardrail facts participate.
   *
   * The chat opening-phase branch and the Messages catch classify a refusal
   * from the fact the phase refused on, so they read the facts. The chat
   * dispatch branch and the stream writer settle from the abort signal, and
   * never consulted the facts: keeping that true means a client disconnect
   * that races a block fact still reports `aborted` there.
   * @default true
   */
  readonly consultFacts?: boolean
  /**
   * Whether the signal's abort reason participates.
   *
   * `false` for a refusal raised **before** dispatch (chat's opening phases)
   * and for the Messages catch: there the reason describes the connection, not
   * the decision. The sharp case is chat's opening branch — a guardrail abort
   * whose facts did not say `block` is an `error`, not a guardrail termination.
   * @default true
   */
  readonly trustAbortReason?: boolean
  /**
   * Whether a `ChunkAbort` is a guardrail termination.
   *
   * Only the stream writer classified the error class: it is the one caller
   * that consumes the chunk waterfall directly. The buffered chat path and the
   * Messages catch left a bare `ChunkAbort` as an `error` (the guardrail's own
   * abort still reached them through the reason), so turning this off keeps
   * their outcome unchanged.
   * @default true
   */
  readonly chunkAbortIsGuardrail?: boolean
}

/**
 * Whether the thrown value is the waterfall's block signal.
 *
 * The class instance is required: a look-alike object that merely carries
 * `name: 'ChunkAbort'` is an ordinary error. Understating moderation is safer
 * than falsely claiming a governance control fired (an owner decision), so
 * this is the single verifier every classification site shares.
 */
export function isChunkAbort(error: unknown): error is ChunkAbort {
  return error instanceof ChunkAbort
}

/**
 * Classify how a failed request ended.
 * @param scope - the request scope, whose guardrail facts are the decision.
 * @param signal - the request's abort signal, when the caller has one.
 * @param error - the thrown value, when the caller has one.
 * @param options - which evidence this caller read; all of it by default.
 * @returns the outcome the usage row, the audit record and the metric share.
 */
export function requestOutcomeOf(
  scope: RequestScope,
  signal: AbortSignal | undefined,
  error?: unknown,
  options: RequestOutcomeOptions = {},
): 'aborted' | 'guardrail' | 'error' {
  if (options.consultFacts !== false && guardrailFacts(scope)?.action === 'block') return 'guardrail'
  if (options.trustAbortReason !== false) {
    const reason = abortReasonOf(signal)
    if (reason === 'guardrail') return 'guardrail'
    if (reason === 'client') return 'aborted'
  }
  if (options.chunkAbortIsGuardrail !== false && isChunkAbort(error)) return 'guardrail'
  return 'error'
}
