// SPDX-License-Identifier: Apache-2.0
/**
 * The per-tag dimension view.
 *
 * A statement line carries **0-N** budget tags (D88). The tags are flat
 * and independent: they are dimensions of the same spend, not a hierarchy and
 * not a partition. A request gated by `[bt_prod, bt_team_mlops]` appears under
 * **both** tags here, and the statement's own total counts it **once**.
 *
 * That is why this view is not additive: the tag totals sum to more than the
 * statement total whenever any line carries two tags, and a finance pipeline
 * that added them up would double-count that spend. The `additive: false`
 * field exists to make the property impossible to overlook, and {@link
 * BUDGET_TAG_NOTE} is the sentence the artefacts print beside these totals.
 */

import { lineBudgetTags } from './types.ts'
import type { StatementLine } from './types.ts'

/**
 * The one-line caveat the artefacts print beside per-tag totals.
 *
 * The statement and the FOCUS export must say, in the artefact itself, that tag
 * totals are not additive: a downstream reader cannot be expected to
 * know that the dimension they grouped by multiplies the spend.
 */
export const BUDGET_TAG_NOTE =
  'Per-tag totals are a dimension view, not a partition: one line counts under every tag it carries, so tag totals must never be summed.'

/** One tag's slice of a statement. */
export interface BudgetTagTotal {
  /** The tag id a line carried. */
  readonly tagId: string
  /** The tag's name, when any line recorded one. */
  readonly tagName?: string
  /** The summed allocated cost, in integer micro-USD. */
  readonly micros: number
  /** The summed request count. */
  readonly requests: number
}

/** The per-tag dimension view of a statement. */
export interface BudgetTagTotals {
  /** Always `false`: these totals are not a partition of the statement. */
  readonly additive: false
  /** The one-line non-additivity caveat, for the artefact to print. */
  readonly note: string
  /** One entry per tag, ordered by tag id; a tag no line carries is absent. */
  readonly tags: readonly BudgetTagTotal[]
}

/**
 * Group a statement's lines by budget tag.
 *
 * Every line counts **once under each tag it carries**, so a two-tag line moves
 * its whole cost and request count into both tags' totals. A line with no tag
 * is absent from this view — it is still in the statement total, which is why
 * the two disagree in both directions and neither may be derived from the
 * other. Within one line a repeated id counts once, so a malformed list cannot
 * inflate a tag.
 * @param lines - the statement lines.
 * @returns the non-additive per-tag totals, the caveat, and `additive: false`.
 */
export function totalsByBudgetTag(lines: readonly StatementLine[]): BudgetTagTotals {
  const totals = new Map<string, { micros: number; requests: number; name?: string }>()
  for (const line of lines) {
    const { ids, names } = lineBudgetTags(line)
    const seen = new Set<string>()
    ids.forEach((tagId, index) => {
      if (seen.has(tagId)) return
      seen.add(tagId)
      const entry = totals.get(tagId) ?? { micros: 0, requests: 0 }
      entry.micros += line.costMicros
      entry.requests += line.requests
      const name = names[index]
      if (entry.name === undefined && name !== undefined) entry.name = name
      totals.set(tagId, entry)
    })
  }
  const tags: BudgetTagTotal[] = [...totals.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([tagId, entry]) => ({
      tagId,
      ...(entry.name !== undefined ? { tagName: entry.name } : {}),
      micros: entry.micros,
      requests: entry.requests,
    }))
  return { additive: false, note: BUDGET_TAG_NOTE, tags }
}
