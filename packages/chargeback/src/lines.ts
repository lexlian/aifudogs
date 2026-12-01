// SPDX-License-Identifier: Apache-2.0
/**
 * How one statement line names the thing it charges.
 *
 * Two facts, each with one home:
 *
 * - **resource** — the machine identity the FOCUS columns and the spreadsheet's
 *   path column carry: `path`, `budget-tag/<id>`, or `unattributed`.
 * - **display name** — the human label the console shows: the path, else the
 *   tag list's names, else its ids.
 *
 * They disagreed in five places. The FOCUS export and the XLSX renderer built
 * their own `resourceOf`, the PDF inlined the same expression again, and the
 * console dropped the `budget-tag/` prefix while preferring the tag's *name* in
 * a different column — so one row was `budget-tag/interactive` in one artefact
 * and `Interactive` in another, in a screen that claims the export equals the
 * screen. Both rules live here now; the statement carries the display name it
 * computed at close, so the console renders what the API decided.
 *
 * **The identity is path-first, always.** A credential gates
 * against 0-N flat tags, so a line can carry several; none of them competes
 * with the org path for the identity. The first tag — not the list — is the
 * fallback when there is no path, because a FOCUS row has exactly one
 * `AllocatedResourceID` and the list is metadata, not a partition.
 */

import { lineBudgetTags } from './types.ts'
import type { StatementLine } from './types.ts'

/** The bucket a row with no resolvable owner lands in. */
export const UNATTRIBUTED = 'unattributed'

/** The fields a line's identity is derived from. */
export type LineIdentity = Pick<
  StatementLine,
  'path' | 'budgetTagId' | 'budgetTagName' | 'budgetTagIds' | 'budgetTagNames'
>

/**
 * The machine identity of a line.
 *
 * A direct charge is its own path — even when the line also carries two tags,
 * because the path is the owner a re-org-stable statement was written for and
 * the tag list is a reporting dimension. A tag charge with no path is
 * `budget-tag/<first id>` whether or not that tag had a name: the id is what a
 * FinOps pipeline joins on, and the rest of the list travels as metadata. A
 * line with neither is the explicit `unattributed` bucket, never an empty
 * string.
 * @param line - the statement line.
 * @returns the id and the name the FOCUS columns and the spreadsheet print.
 */
export function lineResource(line: LineIdentity): { readonly id: string; readonly name: string } {
  if (line.path !== undefined) return { id: line.path, name: line.path }
  const { ids, names } = lineBudgetTags(line)
  const firstId = ids[0]
  if (firstId !== undefined) return { id: `budget-tag/${firstId}`, name: names[0] ?? firstId }
  return { id: UNATTRIBUTED, name: UNATTRIBUTED }
}

/**
 * The human label of a line.
 *
 * The console's rule, kept as it was: the path if the charge is direct, else
 * the tags' names (which is what a budget owner recognises), else the ids, else
 * the unattributed bucket. A multi-tag line shows every tag, comma-separated,
 * because hiding all but the first would misreport a key gated by two budgets.
 * @param line - the statement line.
 * @returns the display name.
 */
export function lineDisplayName(line: LineIdentity): string {
  if (line.path !== undefined) return line.path
  const { ids, names } = lineBudgetTags(line)
  if (names.length > 0) return names.join(', ')
  if (ids.length > 0) return ids.join(', ')
  return UNATTRIBUTED
}
