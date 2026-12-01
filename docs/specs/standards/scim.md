# SCIM 2.0 — RFC 7643 (Core Schema) and RFC 7644 (Protocol)

**Status:** implemented
**Version:** RFC 7643 / RFC 7644, September 2015
**Canonical URLs:**
- <https://www.rfc-editor.org/rfc/rfc7643.html>
- <https://www.rfc-editor.org/rfc/rfc7644.html>
**Licence:** IETF Trust (RFC text); this page is our summary, not a copy.

## What it defines

SCIM (System for Cross-domain Identity Management) is the JSON protocol an
identity provider uses to create, read, update, and deprovision users and
groups. The gateway implements the **server** side so an IdP can provision the
principal chain without a proprietary connector.

**RFC 7643 — Core Schema.**

- Resources are JSON objects with a `schemas` array. The core URNs are
  `urn:ietf:params:scim:schemas:core:2.0:User` and
  `urn:ietf:params:scim:schemas:core:2.0:Group`.
- Every resource has `id`, `externalId`, and `meta` (`resourceType`,
  `created`, `lastModified`, `location`, `version`).
- Attribute characteristics are part of the schema, not just documentation:
  `type`, `multiValued`, `required`, `caseExact`, `mutability`
  (`readOnly` / `readWrite` / `immutable`), and `returned`
  (`always` / `never` / `default` / `request`).
- `User` carries `userName`, `name`, `emails`, `active`, `groups`, and the
  enterprise extension; `Group` carries `displayName` and `members`.

**RFC 7644 — Protocol.**

- Endpoints are `/Users` and `/Groups` under a tenant base URL, with
  `GET`, `POST`, `PUT`, `PATCH`, and `DELETE`.
- Filtering uses the SCIM filter grammar (`eq`, `ne`, `co`, `sw`, `ew`, `gt`,
  `ge`, `lt`, `le`, `pr`, `and`, `or`, `not`, parentheses).
- Errors use the `urn:ietf:params:scim:api:messages:2.0:Error` schema with
  `status`, `scimType`, and `detail`.
- **PATCH (§3.5.2)** is the operation the gateway implements in-house. A
  `PatchOp` has a `schemas` member with
  `urn:ietf:params:scim:api:messages:2.0:PatchOp`, an optional
  `failOnErrors`, and `Operations[]`. Each operation is:

  ```json
  { "op": "add" | "remove" | "replace", "path": "displayName", "value": ... }
  ```

  `path` is an attribute path with an optional value filter
  (`members[value eq "s-foo"]`). Attribute names are case-insensitive.
  `remove` without a path removes the attribute; with a filter it removes the
  matching members only.

## How aifudogs uses it

| Concern | File |
|---|---|
| `User` / `Group` schemas, attribute definitions, enterprise extension | `packages/identity/src/scim/schema.ts` |
| PATCH parser, schema-resolved path walk, prototype-pollution refusal | `packages/identity/src/scim/patch.ts` |
| The SCIM endpoint and its mapping to the principal chain | `packages/identity/src/scim/` and `packages/control/src/scim-chain.ts` |
| Live-IdP evidence (real Keycloak login/provisioning) | `tests/integration/keycloak.spec.ts` |

The implementation is **receiver-side**: the path is resolved against the
gateway's own schema, not against the incoming object. A path naming an
attribute the schema does not declare is refused. `id`, `meta.*`, and
`schemas` are refused for every mutating operation.

## Conformance notes

- **The one accepted non-conformant shape.** Entra ID sends
  `{ "op": "Remove", "path": "members", "value": [{ "value": "s-foo" }] }`.
  RFC 7644 §3.5.2 does not describe `value` as a filter; read literally it
  removes every member. The gateway normalises it to
  `members[value eq "s-foo"]` before applying it.
- The path grammar is the one RFC 7644 Figure 7 describes, restricted to the
  attributes the schema declares.
- `scim-patch` and `scim2-parse-filter` are **not** used: both are Unlicense
  (no express patent grant) and have a prototype-pollution history. D20 makes
  SCIM in-house for that reason. See the identity section of
  `docs/architecture.md`.

## References

- RFC 7643: <https://www.rfc-editor.org/rfc/rfc7643.html>
- RFC 7644: <https://www.rfc-editor.org/rfc/rfc7644.html>
- RFC 7644 §3.5.2 (PATCH): <https://www.rfc-editor.org/rfc/rfc7644.html#section-3.5.2>
- SCIM core schema URNs: `urn:ietf:params:scim:schemas:core:2.0:{User,Group}`
- PATCH message URN: `urn:ietf:params:scim:api:messages:2.0:PatchOp`
- Local: `packages/identity/src/scim/patch.ts`,
  `packages/identity/src/scim/schema.ts`
