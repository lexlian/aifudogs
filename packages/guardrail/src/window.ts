// SPDX-License-Identifier: Apache-2.0
/**
 * The sliding-window streaming inspector.
 *
 * The constraint is stated plainly in the design: you cannot redact PII in a
 * stream you refuse to look at, but buffering the stream is a correctness
 * failure. The resolution is a **bounded rolling window** of decoded text that
 * is independent of SSE frame boundaries:
 *
 * - a PII pattern split across two frames is reconstructed and caught;
 * - the window is capped, so memory is constant regardless of stream length;
 * - the inspection cost is bounded by the window, not by the response.
 *
 * The window keeps the *tail* of what it has seen. A match is reported only
 * when it **reaches into the new chunk** — everything that ended inside the
 * carry was already reported on the push that completed it. That single rule is
 * what stops one hit from being counted twice and stops a redaction from
 * re-masking bytes the client already received.
 */

import { defaultRules, redactText, scan } from './rules/index.ts'
import type { GuardrailMatch, GuardrailRule } from './rules/index.ts'

/**
 * The default window, in characters.
 *
 * Every Tier-A pattern is short (the longest is a 19-digit card number with
 * separators), so 1 KiB carries a split pattern by a wide margin while keeping
 * the per-chunk cost well inside the 0.3 ms budget.
 */
export const DEFAULT_WINDOW_SIZE = 1024

/** What one push observed. */
export interface WindowScan {
  /** The matches that reach into the new chunk. */
  readonly matches: readonly GuardrailMatch[]
  /** How many characters of the previous text prefixed this scan. */
  readonly carryLength: number
  /** The text that was scanned: `carry + chunk`. */
  readonly inspected: string
}

/**
 * A bounded rolling buffer of the decoded text the client is receiving.
 */
export class SlidingWindow {
  private carry = ''
  private readonly limit: number

  /**
   * @param limit - the maximum characters retained between pushes.
   * @throws {Error} when the limit is not a non-negative integer.
   */
  constructor(limit: number = DEFAULT_WINDOW_SIZE) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error('aifudogs: the guardrail window must be a non-negative integer')
    }
    this.limit = limit
  }

  /** How many characters are currently carried into the next push. */
  get buffered(): number {
    return this.carry.length
  }

  /**
   * Inspect one chunk.
   * @param chunk - the decoded text of the chunk.
   * @param rules - the rules; defaults to {@link defaultRules}.
   * @returns the matches that reach into this chunk, and the scanned text.
   */
  push(chunk: string, rules: readonly GuardrailRule[] = defaultRules()): WindowScan {
    const carryLength = this.carry.length
    const inspected = this.carry + chunk
    const matches = scan(inspected, rules).filter(match => match.end > carryLength)
    this.carry = inspected.length > this.limit ? inspected.slice(inspected.length - this.limit) : inspected
    return { matches, carryLength, inspected }
  }

  /** Drop the carried text, e.g. at a protocol boundary. */
  reset(): void {
    this.carry = ''
  }
}

/**
 * Redact the part of one chunk covered by a window scan.
 *
 * A match that began inside the carry cannot be fully removed — those bytes
 * are already on the wire — so the whole overlapping prefix of the new chunk
 * is replaced. The alternative, leaving a recognisable fragment of the secret
 * visible, is worse. The behaviour is documented because it is a real limit of
 * streaming redaction, not an implementation accident.
 *
 * A per-category policy can decide that only some matches are revised, so the
 * caller may narrow the set; the offsets still translate through the carry.
 * @param result - the scan from {@link SlidingWindow.push}.
 * @param chunk - the chunk that was pushed.
 * @param matches - the subset to mask; defaults to every match in the scan.
 * @returns the chunk with the overlapping spans masked.
 */
export function redactChunk(
  result: WindowScan,
  chunk: string,
  matches: readonly GuardrailMatch[] = result.matches,
): string {
  if (matches.length === 0) return chunk
  const translated: GuardrailMatch[] = matches
    .map(match => ({
      ruleId: match.ruleId,
      category: match.category,
      start: Math.max(0, match.start - result.carryLength),
      end: Math.max(0, match.end - result.carryLength),
      value: match.value,
    }))
    .filter(match => match.end > 0)
  return redactText(chunk, translated)
}
