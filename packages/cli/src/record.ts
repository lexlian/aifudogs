// SPDX-License-Identifier: Apache-2.0
/**
 * The one record guard.
 *
 * Every config projection, registry document and wire body asks the same
 * question — "is this a JSON-style mapping?" — and 22 copies of the answer had
 * grown across `cli`. The predicate is total: a non-null object that is not an
 * array. `logging.ts` keeps its own array-tolerant checks where an array is a
 * meaningful log value; they are not this question.
 */

/** Whether a value is a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
