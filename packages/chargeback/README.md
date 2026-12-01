# `@aifudogs/gateway-chargeback`

Turning the immutable usage ledger into a statement a finance team can
reconcile.

- **`period.ts`** — the calendar month in the organization's IANA timezone.
- **`close.ts`** — period close and the allocation policies (`direct`,
  `budget-tag`, `weighted-token-share`, `equal-split`, `headcount-share`,
  `unattributed`). Every split conserves integer micro-USD exactly; the
  deterministic remainder rule is part of the contract.
- **`focus.ts`** — FOCUS v1.4 CSV. `AllocatedMethodID` carries the policy and
  `AllocatedResourceID` the allocation target; there is no cost-centre dimension
  yet (D34). `AllocatedTags` carries the tag list as a flat reporting map:
  `budget_tag` (the first id, unchanged from before 0-N), `budget_tags` (every
  id, in request order), `budget_tag_names` (the aligned names, when known) and
  `budget_tags_note` (the non-additivity caveat, on a multi-tag row only).
  **This is a subset**, not a complete FOCUS dataset; the omitted mandatory
  columns are declared in `FOCUS_OMITTED_MANDATORY`.
- **`tags.ts`** — the per-tag **dimension view** (`totalsByBudgetTag`). It is
  not a partition and says so: every line counts under each tag it carries, so
  the view is published with `additive: false` and `BUDGET_TAG_NOTE`.
- **`focus-constraints.ts` / `focus-validate.ts`** — the published v1.4
  constraints for the exported subset (transcribed from the vendored
  specification under `docs/specs/focus/v1.4/`) and the validator.
  `pnpm run verify:focus` fails when the export, the declaration, or the
  vendored spec disagree.
- **`reconcile.ts`** — per-SKU comparison against the provider invoice and the
  0.5% drift freeze.

The close reads `attribution.path` and the budget-tag lists **as recorded on
the row**, so a re-org or a tag rename cannot move a closed period. The
statement renderer (PDF/XLSX) waits on the library decision D36.

With 0-N budget tags (D88, built for this package) a line carries
`budgetTagIds[]`/`budgetTagNames[]`, and the singular fields remain the
first-tag alias: a legacy row with only `budgetTagId` closes to a one-element
list. The line's identity is still the org path (rule 6, Q27); the first tag is
the fallback only when there is no path. A per-tag report is a **non-additive
dimension view**: the same spend appears under every tag it carries, so tag
totals must never be summed across tags, and the statement/FOCUS artefact says
that itself.
