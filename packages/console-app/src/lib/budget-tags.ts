/* SPDX-License-Identifier: Apache-2.0 */

/**
 * Budget-tag list helpers (D88).
 *
 * A key carries **0-N** flat tags; the singular `budgetTagId` survives as a
 * deprecated alias for the first tag for one format generation. Every reader
 * goes through these helpers so a legacy row and a plural row render the same
 * way, and no screen mistakes the alias for the whole set.
 */

/**
 * The one-line caveat printed beside per-tag totals.
 *
 * Copied verbatim from `packages/chargeback/src/tags.ts`
 * (`BUDGET_TAG_NOTE`): the console cannot import the chargeback package, and
 * the artefacts must not grow a second wording for the same property.
 */
export const BUDGET_TAG_NOTE =
  'console.lib.budgetTags.perTagTotalsAreADimensionViewNotAPartitionOneLineCountsUnderEveryTagItCarriesSoTagTotalsMustNeverBeSummed'

/** A key-shaped record carrying either the plural list or the legacy alias. */
export interface BudgetTagCarrier {
  /** The 0-N tags; preferred. */
  readonly budgetTags?: readonly string[]
  /** @deprecated The first tag; read through {@link budgetTagList}. */
  readonly budgetTagId?: string
}

/**
 * A key's tags, plural first and the deprecated alias as a one-element fallback.
 * @param carrier - the key record or a form value.
 * @returns the tags, deduplicated in first-seen order; `[]` when untagged.
 */
export function budgetTagList(carrier: BudgetTagCarrier): readonly string[] {
  const plural = carrier.budgetTags
  if (plural !== undefined && plural.length > 0) return [...new Set(plural)]
  if (carrier.budgetTagId !== undefined && carrier.budgetTagId.length > 0) return [carrier.budgetTagId]
  return []
}

/**
 * A tag id resolved through the configured tag list.
 *
 * A missing tag (or a tag with no usable name) keeps a readable id fallback;
 * long opaque ids are shortened so they cannot dominate a table or readout.
 */
export function budgetTagDisplayName(
  id: string,
  tags: readonly { readonly id: string; readonly name: string }[],
): string {
  const tag = tags.find(candidate => candidate.id === id)
  if (tag !== undefined && tag.name.trim().length > 0) return tag.name
  return id.length > 12 ? `${id.slice(0, 8)}…` : id
}

/** A statement line's tag fields, plural or the legacy singular pair. */
export interface StatementTagCarrier {
  /** The 0-N tag ids. */
  readonly budgetTagIds?: readonly string[]
  /** The index-aligned tag names. */
  readonly budgetTagNames?: readonly string[]
  /** @deprecated The first tag id. */
  readonly budgetTagId?: string
  /** @deprecated The first tag name. */
  readonly budgetTagName?: string
}

/** One tag a statement line carries, id and optional name. */
export interface StatementTag {
  /** The tag id. */
  readonly id: string
  /** The tag's display name, when the statement recorded one. */
  readonly name?: string
}

/**
 * A statement line's tags, with a legacy singular row read as one tag.
 * @param line - the statement line.
 * @returns the tags in recorded order; `[]` when the line carries none.
 */
export function statementTags(line: StatementTagCarrier): readonly StatementTag[] {
  const ids = line.budgetTagIds
  if (ids !== undefined && ids.length > 0) {
    const names = line.budgetTagNames ?? []
    return ids.map((id, index) => {
      const name = names[index]
      return name === undefined ? { id } : { id, name }
    })
  }
  if (line.budgetTagId !== undefined && line.budgetTagId.length > 0) {
    return line.budgetTagName === undefined ? [{ id: line.budgetTagId }] : [{ id: line.budgetTagId, name: line.budgetTagName }]
  }
  return []
}
