// SPDX-License-Identifier: Apache-2.0
/**
 * The stream-chunk hook.
 *
 * `onChunk` is the hook a traditional API gateway does not have: it is what
 * makes streaming moderation, streaming token accounting, and streaming
 * redaction possible. It is a **contribution**, not a registration — a plugin
 * contributes an inspector that is evaluated per chunk against the current
 * request's scope.
 *
 * The hook is in-process only. It cannot cross a Tier 2 or Tier 3 boundary:
 * per-chunk inspection is a performance constraint, and shuttling every
 * chunk across an RPC or Wasm boundary breaks the backpressure invariant and
 * the p99 budget.
 */

import type { StreamChunk, ToolCallId } from '@aifudogs/gateway-core'
import { containFailure, DEFAULT_FAILURE_POLICY } from './failure.ts'
import type { FailurePolicy } from './failure.ts'
import type { RequestScope } from './scope.ts'
import type { Awaitable } from './types.ts'

export type { Awaitable } from './types.ts'

/** What an inspector decides about one chunk. */
export type ChunkVerdict =
  /** Let the chunk through unchanged. */
  | { action: 'pass' }
  /** Stop the stream; the reason reaches the client as a structured error. */
  | { action: 'block'; reason: string }
  /** Replace the chunk's text and let it through. */
  | { action: 'rewrite'; text: string }

/** A per-chunk inspector contributed by a plugin. */
export interface ChunkInspector {
  /** The contributing plugin's name — the failure is attributable to it. */
  readonly name: string
  /**
   * What happens when `inspect` throws.
   *
   * The runtime stamps this from the plugin's declared `streamChunk` policy
   * when the inspector is contributed; an inspector passed to the waterfall
   * directly without one runs `fail-closed`.
   */
  readonly policy?: FailurePolicy
  /**
   * Inspect one chunk.
   * @param chunk - the chunk.
   * @param scope - the request's scope.
   * @returns the verdict.
   */
  inspect(chunk: StreamChunk, scope: RequestScope): Awaitable<ChunkVerdict>
}

/** One inspector failure, as reported to the caller's failure sink. */
export interface ChunkInspectorFailure {
  /** The inspector's name (its contributing plugin). */
  readonly plugin: string
  /** The policy that governed the failure. */
  readonly policy: FailurePolicy
  /** The thrown value. */
  readonly error: unknown
}

/** Thrown when an inspector blocks a stream. */
export class ChunkAbort extends Error {
  /** The inspector that blocked the stream. */
  readonly inspector: string
  /** The reason it gave. */
  readonly reason: string

  constructor(inspector: string, reason: string) {
    super(`aifudogs: chunk stream aborted by "${inspector}": ${reason}`)
    this.name = 'ChunkAbort'
    this.inspector = inspector
    this.reason = reason
  }
}

/**
 * Run a chunk stream through the contributed inspectors.
 *
 * The inspectors run in the runtime's canonical order, and every one of them
 * sees every chunk: a verdict of `block` stops the stream, and a verdict of
 * `rewrite` replaces the chunk's text before the next inspector sees it.
 *
 * A throwing inspector is contained by the policy it carries, exactly as a
 * phase handler is:
 *
 * - `fail-closed` stops the stream with an attributable `plugin_failure`;
 * - `fail-open` passes the chunk unchanged and records a degradation;
 * - `skip` disables that inspector for the rest of *this* request.
 *
 * `onFailure` receives every contained fault, so the caller can raise the
 * same counter and error-sink report the phase path raises. A broken sink
 * cannot change the outcome.
 * @param source - the upstream chunks.
 * @param inspectors - the contributed inspectors, in canonical order.
 * @param scope - the request's scope.
 * @param onFailure - receives every contained inspector fault.
 * @returns the inspected chunks.
 */
export async function* runChunkWaterfall(
  source: AsyncIterable<StreamChunk>,
  inspectors: readonly ChunkInspector[],
  scope: RequestScope,
  onFailure?: (failure: ChunkInspectorFailure) => void,
): AsyncGenerator<StreamChunk> {
  const disabled = new Set<string>()
  for await (const original of source) {
    let chunk = original
    for (const inspector of inspectors) {
      if (disabled.has(inspector.name) || scope.isDisabled(inspector.name)) continue
      const policy = inspector.policy ?? DEFAULT_FAILURE_POLICY
      let verdict: ChunkVerdict
      try {
        verdict = await inspector.inspect(chunk, scope)
      } catch (error) {
        await containFailure({
          plugin: inspector.name,
          phase: 'streamChunk',
          error,
          policy,
          scope,
          onReport: (report) => {
            try {
              onFailure?.({ plugin: report.plugin, policy: report.policy, error: report.error })
            } catch {
              // A broken failure sink must not change the request's outcome.
            }
          },
          // Keep the generator-local disable alongside the scope-level one the
          // shared executor applies: a failing inspector is never re-entered in
          // this waterfall, even against a scope that ignores `disable`.
          onOutcome: (outcome) => {
            if (outcome === 'skip') disabled.add(inspector.name)
          },
        })
        continue
      }
      if (verdict.action === 'block') {
        throw new ChunkAbort(inspector.name, verdict.reason)
      }
      if (verdict.action === 'rewrite' && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')) {
        // Reasoning is inspected on its own channel (D-C06-5); a `revise`
        // policy must be able to mask it too.
        chunk = { ...chunk, text: verdict.text }
      }
    }
    yield chunk
  }
}

/** A tool call whose arguments have been reassembled. */
export interface AssembledToolCall {
  /** The call's identifier. */
  readonly id: ToolCallId
  /** The call's name, when the provider supplied one. */
  readonly name?: string
  /** The reassembled JSON arguments. */
  readonly arguments: string
}

/**
 * Reassembles tool-call arguments that providers split arbitrarily.
 *
 * A provider streams a tool call's JSON arguments in fragments of any size,
 * tagged with the call's index and id. The assembler accumulates the fragments
 * per index and reports a call as soon as its arguments parse as JSON.
 * @param chunk - the chunk to consume.
 * @returns the calls that completed with this chunk.
 */
export class ToolCallAssembler {
  private readonly fragments = new Map<number, { id: ToolCallId; name?: string; text: string }>()

  /**
   * Consume one chunk.
   * @param chunk - the chunk.
   * @returns the calls whose arguments became complete JSON.
   */
  push(chunk: StreamChunk): AssembledToolCall[] {
    if (chunk.type !== 'tool-call-delta') return []
    const entry = this.fragments.get(chunk.index) ?? { id: chunk.id, text: '' }
    if (chunk.name !== undefined) entry.name = chunk.name
    entry.text += chunk.argumentsDelta
    this.fragments.set(chunk.index, entry)
    if (!this.#parses(entry.text)) return []
    this.fragments.delete(chunk.index)
    return [{ id: entry.id, ...(entry.name !== undefined ? { name: entry.name } : {}), arguments: entry.text }]
  }

  /**
   * Flush the calls that never produced parsable JSON.
   *
   * A truncated stream leaves fragments behind; they are reported with their
   * raw text so the caller can decide, rather than silently dropped.
   * @returns the incomplete calls.
   */
  flush(): AssembledToolCall[] {
    const pending = [...this.fragments.entries()].sort(([left], [right]) => left - right)
    this.fragments.clear()
    return pending.map(([, entry]) => ({
      id: entry.id,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      arguments: entry.text,
    }))
  }

  #parses(text: string): boolean {
    try {
      JSON.parse(text)
      return true
    } catch {
      return false
    }
  }
}
