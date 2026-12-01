// SPDX-License-Identifier: Apache-2.0
/**
 * The one deterministic token estimator.
 *
 * A pre-flight estimate, never a billed count. CJK characters count 1:1
 * because four characters per token badly undercounts scripts where a single
 * character is roughly a token; every other character keeps the legacy ratio.
 * The compressor, both cache callers and the ledger all read this one policy,
 * so a CJK tenant's `minTokens` gate and its usage row tell the same story.
 */

/** The legacy characters-per-token ratio for non-CJK text. */
export const CHARS_PER_TOKEN = 4

/** The CJK ranges counted one character to one token. */
const CJK = /[\u3000-\u9fff\uff00-\uffef]/

/**
 * Estimate the tokens in a text with the gateway's deterministic heuristic.
 * @param text - the text.
 * @returns the estimated count (0 for empty text, at least 1 otherwise).
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  for (const character of text) {
    if (CJK.test(character)) cjk++
  }
  return Math.max(1, cjk + Math.ceil((text.length - cjk) / CHARS_PER_TOKEN))
}
