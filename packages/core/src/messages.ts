// SPDX-License-Identifier: Apache-2.0
/**
 * The compressor's live zone — one definition, shared by the compressor and
 * the cache prefix segmenter.
 *
 * The live zone is the LAST message, and only when its role is `user` or
 * `tool`. A trailing `assistant` (or `system`/`developer`) message means there
 * is no live zone: the compressor may rewrite nothing. This is the D-C05-9
 * rule, unchanged — sharing the definition only removes the split between the
 * compressor and the cache segmenter.
 *
 * This module is the single definition of the compressor's live zone.
 * `compression/src/compress.ts` (`candidateIndexes`) uses it to select the one
 * message it may rewrite, and `cache/src/prefix.ts` (`segmentPrefix`) uses it
 * to keep that message out of the stable prefix so the prefix hash and the
 * provider's cached bytes never cover bytes the compressor can change.
 */

import type { ChatMessage } from './types.ts'

/**
 * Index of the last message a compressor may rewrite, or -1 when none.
 *
 * Pure and deterministic: returns `messages.length - 1` only when that last
 * message's role is `user` or `tool`; otherwise -1 (including an empty array).
 */
export function liveZoneIndexOf(messages: readonly ChatMessage[]): number {
  const last = messages.length - 1
  const role = last >= 0 ? messages[last]?.role : undefined
  return role === 'user' || role === 'tool' ? last : -1
}
