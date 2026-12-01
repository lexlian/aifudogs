# Vendored FOCUS specification

**Index:** [`docs/specs/`](../README.md) — every external standard the code binds to

The FinOps Open Cost and Usage Specification (FOCUS) is the external schema the
gateway's chargeback export is measured against. This folder
holds a **read-only vendored subset** so the validator in CI can be checked
against the published constraints without a network call.

## Provenance

| | |
|---|---|
| Project | [FinOps Open Cost and Usage Specification](https://focus.finops.org) — Joint Development Foundation Projects, LLC |
| Repository | `FinOps-Open-Cost-and-Usage-Spec/FOCUS_Spec` |
| Version | **v1.4** (the latest *released* tag at download time; `v1.5` exists only as a release candidate) |
| Tag commit | `f1eeb30a78f7c141ef1237d589355296a2761c1c` |
| Retrieved | 2026-11-12 |
| Licence | **CC BY 4.0** — see [`v1.4/specification/license.md`](v1.4/specification/license.md) |
| Upstream README | [`v1.4/upstream-README.md`](v1.4/upstream-README.md) |
| Changelog | [`v1.4/CHANGELOG.md`](v1.4/CHANGELOG.md) |

## What is included

Only the parts the validator reads:

- `v1.4/specification/datasets/cost_and_usage/` — the Cost and Usage dataset
  definition and all 66 column definitions (`columns/*.md`), including the
  `## Content Constraints` table on each (data type, nullability, feature
  level, value format).
- `v1.4/specification/attributes/` — the attribute definitions the columns
  cite: Numeric Format, Currency Format, Date/Time Format, Key-Value Format,
  Unit Format, String Handling, Null Handling, and the rest.
- `v1.4/specification/schemas/datasets/cost_and_usage/*.json` — the
  machine-readable JSON Schemas for the JSON-valued columns.

The rest of the specification (other datasets, appendices, examples) is **not**
vendored. Use the upstream tag for the complete document. The copied files are
**verbatim and unmodified**; only this README is ours. The licence text is at
[`v1.4/specification/license.md`](v1.4/specification/license.md) and at
<https://creativecommons.org/licenses/by/4.0/>.

## What this repo exports, and what it does not

`packages/chargeback/src/focus.ts` exports a **subset** of the Cost and
Usage dataset: the columns needed for a departmental chargeback statement
(cost metrics, period, currency, resource/service identity, quantities, and the
v1.4 allocation columns). It is deliberately **not a complete FOCUS dataset**:
several mandatory columns (for example `BillingAccountId`, `ChargeCategory`,
`ChargeDescription`, `InvoiceIssuerName`, `ServiceCategory`, and
`ContractedCost`) are absent because the gateway is not a cloud billing
account and does not model those dimensions yet (D34). A consumer must not
infer zero from a missing column.

The subset, its per-column constraints, and the spec file each constraint comes
from are declared in
`packages/chargeback/src/focus-constraints.ts`. `pnpm run verify:focus`
checks both the export and that declaration against these vendored files, so a
constraint cannot drift from the published spec silently.

## CSV null representation

FOCUS defines the logical value `null` for absent values. This repo's delivery
format is CSV (RFC 4180), which has no null type; the exporter encodes null as
an **empty, unquoted field**, and the validator reads it that way. An empty
string is never used as a placeholder value (FOCUS Null Handling forbids it);
for a nullable column the empty field means "absent".

## Updating the vendored spec

1. Check out the next released tag of the upstream repository.
2. Copy the same directories over `v1.4/` (or add a new version directory).
3. Update the provenance table and the commit above.
4. Run `pnpm run verify:focus`; fix either the export or the declared
   constraints, never the vendored files.
