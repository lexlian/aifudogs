// SPDX-License-Identifier: Apache-2.0
/**
 * Mock-upstream selection for the perf traffic utility.
 *
 * `llmsim` is the default; the inline stub is the honest fallback when the
 * native binding cannot start. A fallback is always reported (AP8: degrade
 * visibly, never silently) and recorded in the run report.
 */

import type { UpstreamFactory, UpstreamHandle, UpstreamKind, UpstreamStartOptions } from './types.ts'

export type UpstreamSelection = 'auto' | UpstreamKind

export interface UpstreamFallback {
  readonly from: UpstreamKind
  readonly to: UpstreamKind
  readonly reason: string
}

export interface UpstreamSelectionResult {
  readonly handle: UpstreamHandle
  readonly fallback?: UpstreamFallback
}

/** Function that emits a structured fallback event to the caller's sink. */
export type FallbackSink = (event: {
  readonly type: 'upstream'
  readonly event: 'fallback'
  readonly from: UpstreamKind
  readonly to: UpstreamKind
  readonly reason: string
}) => void

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  // Keep a log line short; the full error is in the report's fallback field.
  return message.length > 240 ? message.slice(0, 240) : message
}

/**
 * Resolve and start an upstream.
 *
 * Factories are injectable so the selection logic can be unit-tested without
 * the native binding or an HTTP server. In production the default factories
 * load both implementations lazily.
 */
export async function selectUpstream(
  selection: UpstreamSelection,
  options: UpstreamStartOptions = {},
  factories?: {
    readonly llmsim: UpstreamFactory
    readonly inline: UpstreamFactory
  },
  onFallback: FallbackSink = () => {},
): Promise<UpstreamSelectionResult> {
  const resolved: { llmsim: UpstreamFactory; inline: UpstreamFactory } = factories ?? {
    llmsim: (await import('./llmsim-upstream.ts')).llmsimUpstream,
    inline: (await import('./inline-stub.ts')).inlineStubUpstream,
  }

  if (selection === 'inline') {
    return { handle: await resolved.inline.start(options) }
  }

  if (selection === 'llmsim') {
    // Explicit choice: fail loudly, do not silently substitute a different
    // upstream shape.
    return { handle: await resolved.llmsim.start(options) }
  }

  // auto: prefer llmsim, fall back visibly.
  if (resolved.llmsim.available()) {
    try {
      return { handle: await resolved.llmsim.start(options) }
    } catch (error) {
      const reason = reasonOf(error)
      const fallback: UpstreamFallback = { from: 'llmsim', to: 'inline', reason }
      onFallback({ type: 'upstream', event: 'fallback', from: 'llmsim', to: 'inline', reason })
      return { handle: await resolved.inline.start(options), fallback }
    }
  }

  const reason = 'llmsim is not available in this environment'
  const fallback: UpstreamFallback = { from: 'llmsim', to: 'inline', reason }
  onFallback({ type: 'upstream', event: 'fallback', from: 'llmsim', to: 'inline', reason })
  return { handle: await resolved.inline.start(options), fallback }
}
