# API Reference — data plane and control plane

The HTTP surface of the aifudogs enterprise LLM gateway (LLM proxy / AI proxy):
every data-plane and control-plane route, header and status code.

**Status:** current, generated from the shipped route tables (2026-11-16).
**Sources of truth:** `packages/http/src/transport.ts` (`ROUTES`),
`packages/http/src/server.ts` (the admission table),
`packages/control/src/api.ts` (the 151-entry control route table: 5 retired rows,
and 10 SCIM rows the server shadows with `410`),
`packages/control/src/server.ts` (the control mounts).
**Target change:** the retirement of `/admin/registry/stream` follows the
gateway-config six-key design record.
Registry publication and the budget projection are already unsigned — the
bundle envelope is the only distributed signature. Rows that differ from the
shipped behaviour are marked *target*.
**Normative design:** the virtual-model entitlement design record
(virtual models v3, shipped 2026-11-16), the open-org-tree design record
(tree, delegations, budget tags),
[`enterprise-llm-gateway-design.md`](enterprise-llm-gateway-design.md)
(the request path).

---

## 1. The two planes

| | Data plane | Control plane |
|---|---|---|
| Default listener | `127.0.0.1:8080` (`port`) | `127.0.0.1:9080` (`controlPlane.port`) |
| Who calls it | API clients, SDKs, the model-serving path | the console, the CLI, CI, a directory connector |
| Credential | a virtual key, `Authorization: Bearer sk-gw-…` | an admin bearer token, an admin session cookie, or the SCIM provisioning token |
| Authority | the **key's entitlement** (models × operations × capability) | **RBAC** (roles + scopes) |
| Starts with | `aifudogs serve` | `aifudogs serve` (embedded) or `aifudogs control serve` |
| Console | none — the admin API only | the admin console at `/console` |

`aifudogs serve --only data-plane` and `--only control-plane` split them across
hosts; the data plane then fetches its signed bundle from the control plane —
one `/admin/gateway-bundle/stream` when the control plane publishes bundles, or
the per-artifact `/admin/policy/stream` and `/admin/registry/stream` before the
six-key cut.

**The two authorities never cross.** The data plane never reads a role, and the
console never reads an entitlement.

---

## 2. Conventions

### 2.1 Error envelope

Every JSON error on the data plane (except `/v1/messages`) and on the control
plane:

```json
{ "error": { "code": "forbidden", "message": "…", "details": { } } }
```

- `code` is the **stable, machine-readable** class (`forbidden`,
  `invalid_request`, `not_found`, `unauthenticated`, `unavailable`, …).
- `details` carries the finer reason. For an entitlement refusal the stable
  reason is `details.code` (`no_covering_grant`, `role_lacks_permission`,
  `capability`, `virtual_model_disabled`) plus the address or operation it concerns.
- An unexpected failure is `500` with `code: "internal"`.

`/v1/messages` speaks Anthropic's envelope instead:
`{ "type": "error", "error": { "type": "invalid_request_error" | …, "message": "…" } }`.

### 2.2 Request id

Every admitted data-plane request gets `x-request-id` on the response. A caller
may supply one; otherwise the gateway mints `req_<uuid>`. The same id appears in
the ledger row, the audit record and every structured log line.

### 2.3 Status codes

| Status | Meaning here |
|---|---|
| `200` | served |
| `204` | no content (`DELETE /admin/api/admin/session`) |
| `400` | the request is malformed, or the model cannot perform the operation (`capability`) |
| `401` | the credential is missing or invalid |
| `402` | a budget refused: `scope=budget-tag/<id>` or a node path |
| `403` | authenticated but not permitted (`no_covering_grant`, `role_lacks_permission`, `virtual_model_disabled`, CSRF/origin) |
| `404` | an address or object does not exist, or is not available to this caller |
| `405` | method not allowed |
| `409` | a conflict (a live reference, a duplicate) |
| `410` | a retired surface (`/admin/api/admin/scim`) |
| `429` | a rate limit refused; carries `Retry-After` |
| `501` | admitted, but this build has no implementation for the route (a model that declares `embedding` on `/v1/embeddings`; `/v1/messages` when the build composes **no** Anthropic passthrough at all — a model with no Anthropic-compatible endpoint answers `404`, see §3.3) |
| `503` | not ready, draining, or `no_entitlement_generation` |

### 2.4 Headers the gateway sets

| Header | On | Meaning |
|---|---|---|
| `x-request-id` | every data-plane response | correlation id |
| `X-Gateway-Model-Resolved` | chat | the **served model id** (e.g. `chat`), not the address |
| `X-Gateway-Fallback-Count` | chat | failover hops taken = attempts − 1 (`0` when the first pair served) |
| `X-Gateway-Budget-Warning` | chat / messages | one per tag at its warn threshold: `scope=…; remaining=…; window=…` (repeated header) |
| `X-Gateway-Cache` | chat | L1 verdict: `hit`, `miss`, `bypass` (a rule refused it) or `off` (the layer is disabled) |
| `X-Gateway-Cache-Plan` | chat | L0 plan: `prefix=<12 hex>;stable=<tokens>;bp=<markers>;eligible=<bool>`, or `none` when the phase did not run. `cache.exposePlanHeader: false` omits it |
| `X-Accel-Buffering` | SSE responses | always `no` (AP2: streaming fidelity) |
| `Retry-After` | `429` | seconds, from the provider or the limiter |

---

## 3. Data plane

### 3.1 Authentication

```
Authorization: Bearer sk-gw-<env>-<keyId>.<secret>
```

The key resolves at **admission**, before the request scope exists. A refused
admission mints no fiber. A bad credential is `401 unauthorized`; a throwing
identity plugin is `503 unavailable`.

The key record carries the entitlement: `models[]`, `virtualModels[]`,
`operations[]` and `budgetTags[]` (see §5). Its `principalType` is `service_account` by
default.

### 3.2 Model addresses

Only two forms are callable:

| Form | Meaning |
|---|---|
| `<provider>/<model>` | one provider, **no failover** (the pin) |
| `<virtual_model>` | the VM's ring: its models in strategy order, each model's providers in admin order |

A bare model id, a bare provider, an unknown virtual model, `<vm>/<model>` and a
three-segment path are `404`. The VM ring is filtered by the key's pair set and
by the VM ref: a key entitled to one provider never reaches another, and a key
without the VM ref cannot call the VM address at all.

### 3.3 Routes

| Method | Path | Operation | Notes |
|---|---|---|---|
| `POST` | `/v1/chat/completions` | `chat:complete` | OpenAI chat completions; JSON or SSE (`"stream": true`) |
| `POST` | `/v1/messages` | `messages:complete` | Anthropic Messages; needs a model with an Anthropic-compatible endpoint, else `404 not_found` |
| `POST` | `/v1/embeddings` | `embeddings:create` | admitted and authorized; `400 invalid_request` (`details.code: "capability"`) on a chat-only model, `501 not_implemented` only when the model declares `embedding` |
| `GET`, `HEAD` | `/v1/models` | `models:list` | the addresses this key may call |
| `GET`, `HEAD` | `/v1/models/{address}` | `models:list` | one address, its provider, and the other form |
| `GET`, `HEAD` | `/healthz` | — | `{ "status": "ok" }`, never admitted |
| `GET`, `HEAD` | `/readyz` | — | the readiness report; `503` when not ready |
| `POST` | `/drain` | — | flip readiness and wait for in-flight requests; `200` drained / `503` still draining |
| `GET`, `HEAD` | `/metrics` | — | Prometheus scrape |

**`/v1/embeddings` and `/v1/messages` refuse per model, not per build.** Both
are admitted and run the ordinary governance phases first, so a missing key,
operation or model pair gets its usual `401`/`403`. `/v1/embeddings` then asks
the model's registry entry for the `embedding` capability: a chat-only model
answers `400 invalid_request` with `details.code: "capability"`, and only a
model that declares `embedding` reaches `501 not_implemented` — the shipped
opening route is chat-only, so the capability exists but nothing serves it yet.
`/v1/messages` resolves the served pair's provider endpoint: a model with no
Anthropic-compatible endpoint answers `404 not_found` (`model "<address>" has no
Anthropic-compatible endpoint`) in the Anthropic error envelope, and a build
composed without a passthrough answers `501`.

**`/v1/models`** returns the addresses the key may call: one entry per held
virtual model (id = the VM id) with its provider alternates, then one
`<provider>/<model>` entry per pair no held VM covers. `<vm>/<model>` is never
listed — it is not an address.

```json
{"object":"list","data":[
  {"id":"v_chat","object":"model","owned_by":"aifudogs","created":0,
   "also_available_as":["azure-us/gpt-4o","azure-eu/gpt-4o",
                        "volc-ark/deepseek-v4-flash"]},
  {"id":"omlx/demo-sft2","object":"model","owned_by":"omlx","created":0}
]}
```

A pair in two VMs appears in both alternates; it is one pair, two addresses. A
key holding only a direct pair inside a VM sees the provider address, not the
VM: the VM ref is the grant. The provider detail adds `capabilities`, `tiers`,
`region`, `serving_model` and the held VMs that reach the pair; the VM detail
adds `capabilities`, `models[]`, `upstream_routing.strategy` and the pinned
alternates.

**One 404 body for every discovery miss.** A bare model id, a bare provider, an
unknown virtual model, `<vm>/<model>`, a three-segment path, an unknown address,
an invisible address and an unentitled address all answer:

```json
{"error":{"code":"not_found","message":"model \"<the caller's text>\" is not available to this tenant","details":{"model":"<the caller's text>"}}}
```

The chat path is allowed to say *why* (`details.code` is `model_not_found` or
`no_covering_grant`); discovery is not.

### 3.4 The entitlement truth table

| key has pair | operation in key.O | model supports it | result |
|---|---|---|---|
| no | — | — | `403 no_covering_grant` |
| yes | no | — | `403 role_lacks_permission` |
| yes | yes | no | `400 capability` |
| yes | yes | yes | served, routed |

`All` means every model-supported operation **plus** `models:list`; it never
implies `files:*`, `batches:*` or `fine_tuning:*`. `models:list` is required for
both `/v1/models` and `/v1/models/{id}` — a narrow key gets `403`, not an empty
list.

### 3.5 Streaming

SSE responses are `text/event-stream` with `X-Accel-Buffering: no` and no
`content-encoding`; the OpenAI stream ends with a terminal `data: [DONE]` and
the Messages passthrough with Anthropic's `message_stop`. Failover happens only
**before the first chunk**; after it, the stream terminates with a structured
error that adds `requested_model`, `attempts[]` and `failure_class` inside
`error` (additive — a guardrail block or a client abort renders the same
two-key envelope as before). Usage that arrived is billed (AP3).

### 3.6 Status admin API on the data plane

The data plane has **no browser surface**: the read-only status page and its
`/console` assets were removed (2026-11-26). The admin API that fed it remains,
and stays guarded by `consoleKey` when one is configured (`Authorization:
Bearer <consoleKey>`, or `?key=<consoleKey>`); with no `consoleKey` it is open,
which is the loopback default. The admin SPA is served by the control plane
(section 4).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/admin/api/status` | the status snapshot: `controlPlane`, `fleet`, `audit`, `usage`, `policy`, `providers`, `spend`, `plugins`, `guardrails`, `cache` |
| `GET` | `/admin/api/events` | SSE: the snapshot on a cadence |
| `POST` | `/admin/api/cache/lint` | lint a prompt for cacheability |
| `GET` | `/admin/api/cache/economics` | cache break-even for a prefix |

---

## 4. Control plane

### 4.1 Mounts and authentication

| Mount | Purpose |
|---|---|
| `/admin/api` + the paths in §4.4 | the admin API, including the `GatewayConfigBundle` routes |
| `/admin/policy/stream` | SSE: complete policy/identity bundles (`signature: ''`; the bundle envelope is the signature) |
| `/admin/registry/stream` | SSE: registry generations (`signature: ''`; retired in the target, the bundle carries section 4) |
| `/admin/gateway-bundle/stream` | SSE: one signed `GatewayConfigBundle`, `event: bundle` |
| `/admin/api/admin/runtime-report` | authoritative data-plane runtime report (POST) |
| `/admin/api/admin/events` | SSE: console change events |
| `/admin/oidc/begin`, `/admin/oidc/callback` | the browser SSO handshake |
| `/admin/oidc/status` | unauthenticated capability probe: `{ "configured": boolean }` |
| `/scim` + `/scim/v2/...` | the SCIM 2.0 directory surface |
| `/console` (prefix) | the admin console SPA |

**Admin API credentials — exactly one of:**

1. `Authorization: Bearer <adminToken>` — the CLI, CI, the data plane's shipper.
   No CSRF, no Origin check.
2. The session cookie `aifudogs_admin` (HttpOnly). A cookie-authenticated
   **mutation** must also send `X-CSRF-Token` matching the readable
   `aifudogs_csrf` cookie, and an `Origin` that is this control plane. A
   mismatch is `403 csrf_failed` / `403 forbidden_origin`.
3. A browser session established by OIDC (`/admin/oidc/begin`).

**SCIM** is a separate credential: `Authorization: Bearer <scim token>` against
`/scim`. It is not routed through the admin session middleware. The retired
admin-mounted surface (`/admin/api/admin/scim/...`) answers `410 gone`.

### 4.2 Session

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/admin/api/admin/session` | exchange the loopback bootstrap token for the two cookies; `{ "token": "…" }` → `{ expiresAt }`; `401 invalid_bootstrap_token` |
| `DELETE` | `/admin/api/admin/session` | sign out; revokes the session and clears both cookies (`204`) |
| `GET` | `/admin/api/admin/session` | the caller's session: principal, roles, scope, capabilities |
| `GET` | `/admin/api/admin/credential` | whether the caller has a locally stored console credential: `{ principalId, hasCredential, updatedAt? }` |
| `POST` | `/admin/api/admin/credential` | replace the caller's console credential: `{ credential, confirm }`; 12–32 characters with upper/lower/digit/symbol; the server stores only an Argon2id hash |

### 4.3 Streams

| Method | Path | Auth | Frames |
|---|---|---|---|
| `GET` | `/admin/policy/stream` | admin bearer | `event: bundle` + the `ConfigBundle`; `formatVersion: 3`, `signature: ''` (the gateway envelope is the signature) |
| `GET` | `/admin/registry/stream` | admin bearer | `event: registry` + the registry generation; `signature: ''` (retired in the target) |
| `GET` | `/admin/gateway-bundle/stream` | admin bearer | `event: bundle` + the Ed25519-signed `GatewayConfigBundle` (five sections) |
| `GET` | `/admin/api/admin/events` | bearer or cookie | `event: <kind>` change notifications for the console |

The data plane reconnects with backoff; a refused or unverifiable bundle keeps
the last-known-good generation and fails closed.

### 4.4 The admin API

Paths are **full** (the mount is `/admin/api`). `Action` is the RBAC action the
route requires; `Kind` is the resource kind the policy resolves.

#### Org tree and kinds

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/org` | `org:read` | org | the tree (narrowed to the caller's delegation) |
| `GET` | `/admin/api/admin/org/units` | `org:read` | org | the node list |
| `GET` | `/admin/api/admin/org/kinds` | `org:read` | org | the kind registry |
| `POST` | `/admin/api/admin/org/kinds` | `org:write` | org | define a kind: `{kind, rank, allowedParents[], segment, singletonPerParent}` |
| `PATCH` | `/admin/api/admin/org/kinds/:kind` | `org:write` | org | change `allowedParents`/`rank`/`segment` |
| `DELETE` | `/admin/api/admin/org/kinds/:kind` | `org:write` | org | refused while any node of the kind exists |
| `POST` | `/admin/api/admin/org/units` | `org:write` | org | create a node: `{parentId, kind, name, id?, defaultBudgetTagId?}` → `{id, path}` |
| `PATCH` | `/admin/api/admin/org/units/:id` | `org:write` | org | rename `{name}` |
| `DELETE` | `/admin/api/admin/org/units/:id` | `org:write` | org | refused while the node holds children/keys/limits/delegations; **deactivates** a node that carried spend |
| `POST` | `/admin/api/admin/org/departments` | `org:write` | department | legacy shorthand: `{id?, name}` |
| `PATCH` | `/admin/api/admin/org/departments/:id` | `org:write` | department | rename |
| `DELETE` | `/admin/api/admin/org/departments/:id` | `org:write` | department | delete/deactivate |
| `POST` | `/admin/api/admin/org/teams` | `org:write` | team | legacy: `{id?, name, departmentId}` |
| `PATCH` | `/admin/api/admin/org/teams/:id` | `org:write` | team | rename |
| `DELETE` | `/admin/api/admin/org/teams/:id` | `org:write` | team | delete/deactivate |
| `POST` | `/admin/api/admin/org/projects` | `org:write` | project | legacy: `{id?, name, departmentId, teamId}` |
| `PATCH` | `/admin/api/admin/org/projects/:id` | `org:write` | project | rename |
| `DELETE` | `/admin/api/admin/org/projects/:id` | `org:write` | project | delete/deactivate |
| `POST` | `/admin/api/admin/org/applications` | `org:write` | application | legacy: `{id?, name, departmentId, teamId, projectId}` |
| `PATCH` | `/admin/api/admin/org/applications/:id` | `org:write` | application | rename |
| `DELETE` | `/admin/api/admin/org/applications/:id` | `org:write` | application | delete/deactivate |

The four legacy shorthands create the seeded kinds through the same tree; a
tenant-defined kind uses `POST /admin/org/units`.

#### Delegations and cost centres

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/delegations` | `org:read` | org | the delegations visible to the caller |
| `POST` | `/admin/api/admin/delegations` | `org:write` | org | `{id?, principalId, scopeUnitId?, capability?}`; capability is `admin` \| `operator` \| `viewer` |
| `POST` | `/admin/api/admin/users/:principalId/revoke` | `org:write` | org | set the principal status to `revoked`; delegations are append-only |
| `GET` | `/admin/api/admin/cost-centres` | `budget:read` | budget | list |
| `POST` | `/admin/api/admin/cost-centres` | `budget:write` | budget | create `{id?, code, name, parentId?}` |

#### Keys

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/keys` | `key:read` | key | list (public records; no secret, no hash) |
| `POST` | `/admin/api/admin/keys` | `key:issue` | key | issue: see the body in §4.5 → `{plaintext, record}` (the plaintext is shown once) |
| `PATCH` | `/admin/api/admin/keys/:id` | `key:update` | key | change `name`, `orgUnitId`/`path`, `models`, `virtualModels` (or the deprecated `groups` alias), `operations`, `budgetTags`, `dataRegion`; `null` clears an axis |
| `POST` | `/admin/api/admin/keys/:id/rotate` | `key:rotate` | key | `{overlapMs?}` → `{plaintext, record}`; the old secret stays valid for the overlap |
| `POST` | `/admin/api/admin/keys/:id/revoke` | `key:revoke` | key | revoke immediately |

`All` may only be issued by an admin (`policy:write` at the org root):
`403 all_operations_requires_admin` otherwise. A key must resolve to at least one
model and one operation; `All` may not be combined with an operation it already
implies (including `models:list`).

#### Policy (RBAC, ABAC, bundle)

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/role-mappings` | `policy:read` | policy | list external-role → gateway-role mappings |
| `POST` | `/admin/api/admin/role-mappings` | `policy:write` | policy | create `{id?, externalRole, role, scope}` |
| `DELETE` | `/admin/api/admin/role-mappings/:id` | `policy:write` | policy | delete |
| `GET` | `/admin/api/admin/policy/abac` | `policy:read` | policy | list ABAC rules |
| `POST` | `/admin/api/admin/policy/abac` | `policy:write` | policy | create `{id, effect, when, actions?, resources?}` |
| `DELETE` | `/admin/api/admin/policy/abac/:id` | `policy:write` | policy | delete |
| `GET` | `/admin/api/admin/policy/bundle` | `policy:read` | policy | the current policy bundle projection |
| `POST` | `/admin/api/admin/policy/recompile` | `policy:write` | policy | recompile and publish the next generation |
| `GET` | `/admin/api/admin/guardrail` | `policy:read` | policy | the content-egress guardrail policy (`{ orgId, policy }`; `policy: null` means the deployment file policy) |
| `PUT` | `/admin/api/admin/guardrail` | `policy:write` | policy | replace the guardrail policy (modes, categories, tenants, reasoning, window) and publish it |
| `GET` | `/admin/api/admin/catalog` | `policy:read` | policy | read-only projection of the active bundle's catalog sections |
| `POST` | `/admin/api/admin/catalog` | `policy:write` | policy | retired; answers `410 gone` pointing to `/admin/api/admin/runtime-report` |
| `POST` | `/admin/api/admin/cache/lint` | `policy:read` | policy | lint a prompt for cacheability |
| `GET` | `/admin/api/admin/cache/economics` | `price:read` | price | cache break-even |

#### Registry (bundle and virtual models)

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/registry/bundle` | `policy:read` | policy | the current registry generation (read projection; unsigned — the bundle envelope is the signature) |
| `POST` | `/admin/api/admin/registry/bundle` | `policy:write` | policy | publish a registry generation (unsigned authoring data; the bundle envelope is the only signature) |
| `GET` | `/admin/api/admin/registry/virtual-models` | `policy:read` | policy | list virtual models with their referencing-key count |
| `POST` | `/admin/api/admin/registry/virtual-models` | `registry:write` | policy | create `{id, models:[{model, providers?}], upstreamRouting?, maxAttempts?, disabled?}` |
| `GET` | `/admin/api/admin/registry/virtual-models/:id` | `policy:read` | policy | read one VM and its live-reference impact |
| `PUT` | `/admin/api/admin/registry/virtual-models/:id` | `registry:write` | policy | replace the VM; refused if it would empty a referencing VM or key |
| `DELETE` | `/admin/api/admin/registry/virtual-models/:id` | `registry:write` | policy | refused while any key holds the ref; `disabled` is the stop |
| `*` | `/admin/api/admin/registry/groups*` | — | — | retired: `410 gone`, naming `/admin/registry/virtual-models` |

#### Budgets

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/budgets` | `budget:read` | budget | the budget view |
| `GET` | `/admin/api/admin/budgets/version` | `budget:read` | budget | the snapshot generation |
| `GET` | `/admin/api/admin/budgets/snapshot` | `budget:read` | budget | the budget projection (`{snapshot, contentDigest}`; unsigned) |
| `GET` | `/admin/api/admin/budgets/tags` | `budget:read` | budget | list tags |
| `POST` | `/admin/api/admin/budgets/tags` | `budget:write` | budget | create `{id?, name}` |
| `DELETE` | `/admin/api/admin/budgets/tags/:id` | `budget:write` | budget | refused while a key references it or a limit names it |
| `GET` | `/admin/api/admin/budgets/limits` | `budget:read` | budget | list limits |
| `POST` | `/admin/api/admin/budgets/limits` | `budget:write` | budget | create `{id?, targetKind, targetId, window, warnMicros?, hardMicros?, anchorAt?}` |
| `PATCH` | `/admin/api/admin/budgets/limits/:id` | `budget:write` | budget | change `warnMicros`/`hardMicros` (`null` clears) |
| `DELETE` | `/admin/api/admin/budgets/limits/:id` | `budget:write` | budget | delete |
| `GET` | `/admin/api/admin/budgets/rate-limits` | `budget:read` | budget | list |
| `POST` | `/admin/api/admin/budgets/rate-limits` | `budget:write` | budget | create `{id?, targetKind, targetId, rpm?, tpm?}` |
| `PATCH` | `/admin/api/admin/budgets/rate-limits/:id` | `budget:write` | budget | change `rpm`/`tpm` |
| `DELETE` | `/admin/api/admin/budgets/rate-limits/:id` | `budget:write` | budget | delete |
| `GET` | `/admin/api/admin/budgets/consumption` | `budget:read` | budget | consumption per scope |
| `GET` | `/admin/api/admin/budgets/exceptions` | `budget:read` | budget | list exceptions |
| `POST` | `/admin/api/admin/budgets/exceptions` | `budget:write` | budget | create `{id?, targetKind, targetId, window, extraMicros, expiresAt}` |
| `DELETE` | `/admin/api/admin/budgets/exceptions/:id` | `budget:write` | budget | delete |

`targetKind` is one of `unit` \| `budget_tag` \| `key` \| `principal`; `window`
is one of `5hour` \| `daily` \| `weekly` \| `monthly`. A child limit
may not exceed its parent's unallocated remainder (D82), and a unit's default
tag applies only when a key is issued with no explicit tag (D83/D88).

#### Usage, chargeback and reconciliation

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `POST` | `/admin/api/admin/usage` | `usage:write` | usage | the data plane's shipper: `{records:[…]}`, ≤ 1000 rows, every row's tenant must be the caller's |
| `GET` | `/admin/api/admin/usage` | `usage:read` | usage | the row count |
| `GET` | `/admin/api/admin/usage/cursor` | `usage:read` | usage | newest accepted `completedAt`, or `null`; the data plane's restart watermark |
| `POST` | `/admin/api/admin/chargeback/close` | `usage:write` | usage | close a period: `{period:"YYYY-MM", timezone?, policy?}` |
| `GET` | `/admin/api/admin/chargeback/statements` | `usage:read` | usage | list statements |
| `GET` | `/admin/api/admin/chargeback/statements/:id` | `usage:read` | usage | one statement |
| `GET` | `/admin/api/admin/chargeback/statements/:id/focus` | `usage:read` | usage | FOCUS export |
| `GET` | `/admin/api/admin/chargeback/statements/:id/xlsx` | `usage:read` | usage | XLSX export |
| `GET` | `/admin/api/admin/chargeback/statements/:id/pdf` | `usage:read` | usage | PDF export |
| `GET` | `/admin/api/admin/chargeback/reconciliations` | `usage:read` | usage | list reconciliations |
| `GET` | `/admin/api/admin/chargeback/reconciliations/:id` | `usage:read` | usage | one reconciliation |
| `POST` | `/admin/api/admin/chargeback/reconciliations` | `usage:write` | usage | run: `{period, invoice \| lines, timezone?, threshold?}` |
| `POST` | `/admin/api/admin/chargeback/reconciliations/accept` | `usage:write` | usage | `{reason?}`; the actor is the caller |

#### Audit

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/audit` | `audit:read` | audit | filter `{actor?, target?, since?, limit?}` (sent as the JSON body) |
| `POST` | `/admin/api/admin/audit/verify` | `audit:verify` | audit | recompute and verify the **evidence** chain (the signed audit records; the **ledger** chain is what `GET /admin/api/status` reports, and the two are never the same fact): `{chainId?, expectedHead?}`; `valid: true` only when `integrity: verified` **and** `truncation: none` against a witness copy; `expectedHead` is diagnostic only; `501` when no evidence chain is configured |

The verifier reports `integrity` and `truncation` as separate verdicts and sets
`valid` to true only when **both** are green: `integrity: verified` and
`truncation: none` against an **independent witness copy** of the checkpoint log.
`truncation: unknown` (no witnessed anchor — no checkpoint published, a
local-only copy, or a request-pinned `expectedHead`) and `truncation: detected`
(the chain ends before the anchor) both yield `valid: false`, even when
integrity is verified — an intact chain with no trusted anchor may still have
lost its tail. Callers must not read `integrity: verified` alone as a pass.

Refusals name their cause in `reason`: `checkpoint-no-verifier` (a signed
checkpoint with no key configured), `checkpoint-signature`, `checkpoint-identity`
(the anchor names another chain or ledger), `checkpoint-log` (a broken `prev`
spine or a rollback in an earlier checkpoint), `no-witness` (local-only anchor),
`unauthenticated-anchor` (request-pinned head), `evidence-unavailable`, and the
high-water-rollbacks. A signed checkpoint without a verifier, a foreign-chain
anchor and a broken checkpoint log are hard refusals; a local-only anchor and a
request pin stay visible as diagnostics with `truncation: unknown` and
`valid: false`. This is the same contract as the standalone
`aifudogs-verify-chain` verifier.

#### Service accounts

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `POST` | `/admin/api/admin/service-accounts/revoke` | `key:revoke` | key | `{jti, principalId, expiresAt, reason?}`; rides the next signed bundle |
| `GET` | `/admin/api/admin/service-accounts/revocations` | `key:read` | key | the denylist |

#### SCIM (retired admin mirror)

The admin-mounted SCIM surface is retired: every path under
`/admin/api/admin/scim` answers `410 gone` before authentication, naming
`/scim` as the replacement (§4.1, §4.6). The console's user/group screens and a
directory connector use the `/scim` surface with its provisioning token.

#### Session, settings

| Method | Path | Action | Kind | Purpose |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/session` | `session:read` | org | the caller's session |
| `GET` | `/admin/api/admin/credential` | `credential:write` | org | the caller's stored credential state |
| `POST` | `/admin/api/admin/credential` | `credential:write` | org | set the caller's console credential |
| `GET` | `/admin/api/admin/settings` | `org:read` | org | deployment settings |

#### GatewayConfigBundle

All routes use `policy:read` / `policy:write` and `kind: 'policy'`. The control
plane owns the Ed25519 signing key; no client submits a private key. It is the
**only** signing key: registry generations are unsigned authoring data and the
budget projection carries no HMAC signature.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/admin/api/admin/bundle` | current signed bundle |
| `GET` | `/admin/api/admin/bundle/versions` | append-only version history |
| `GET` | `/admin/api/admin/bundle/versions/:v` | redacted version document |
| `POST` | `/admin/api/admin/bundle/drafts` | create a draft from `{document}` or `{from: v}` |
| `POST` | `/admin/api/admin/bundle/versions/:v/validate` | shared validation + diagnostics |
| `POST` | `/admin/api/admin/bundle/versions/:v/approve` | second approver (`approvals: two`) |
| `POST` | `/admin/api/admin/bundle/versions/:v/activate` | CAS activate, requires `reason` |
| `POST` | `/admin/api/admin/bundle/versions/:v/rollback` | publish an older document as a new forward version |
| `GET` | `/admin/api/admin/bundle/instances` | fleet table: applied/pending/errors |
| `POST` | `/admin/api/admin/bundle/instances` | data-plane ACK |
| `GET` | `/admin/api/admin/bundle/mode` | effective strict-version mode and its source |
| `PUT` | `/admin/api/admin/bundle/mode` | persist the mode override (dev/test; prod answers 403) |
| `POST` | `/admin/api/admin/bundle/publish` | compile, validate and activate one version in a single request |
| `POST` | `/admin/api/admin/runtime-report` | authoritative runtime report from each data plane (replaces `POST /admin/catalog`) |

`GET /admin/api/admin/policy/bundle`, `/admin/api/admin/budgets/snapshot`,
`/admin/api/admin/catalog` and `/admin/api/admin/registry/bundle` remain
byte-compatible read projections of the active bundle's sections.

### 4.5 The key body

`POST /admin/api/admin/keys` and `PATCH /admin/api/admin/keys/:id`:

```json
{
  "name": "ci",
  "environment": "live",
  "principalId": "svc:chat-api",
  "principalType": "service_account",
  "orgUnitId": "api",
  "path": "acme/eng/platform/gateway/api",
  "models": ["azure-us/gpt-4o"],
  "virtualModels": ["v_chat"],
  "operations": ["All"],
  "budgetTags": ["bt_prod", "bt_team_mlops"],
  "dataRegion": "eu-west-1"
}
```

- `models` are `<provider>/<model>` addresses that must be declared by a
  virtual model (the live catalogue ceiling); `virtualModels` are live,
  slash-free VM ids (`groups` is the deprecated one-release alias);
  `operations` is 0-N names or `All`; `budgetTags` is 0-N flat ids.
- On `PATCH`, `null` clears an axis (`{"models": null}`).
- The response is `{plaintext, record}` on issue/rotate; the plaintext is never
  returned again.

### 4.6 SCIM

`/scim` (and `/scim/v2/...`) speaks SCIM 2.0 with its own bearer token. It
provisions `Users` and `Groups`; a provisioned user's token then resolves
through the directory. It is deliberately outside the admin session.

### 4.7 Content guardrail rules

The guardrail **policy** is an API object (§4.4, `GET`/`PUT
/admin/api/admin/guardrail`); the detector **rules** are not. A rule is a
pattern, and JavaScript `RegExp` cannot be interrupted, so the pack is
deployment configuration the data plane compiles at startup — not something a
signed bundle can swap under a live request.

`config/gateway.config.yaml` (`file` is resolved relative to the config file):

```yaml
guardrail:
  rules:
    file: guardrail.rules.yaml   # required when the section is present
    mode: extend                 # extend (default) | replace
    disable: [pii.phone-nanp]    # shipped ids to switch off
```

- `extend` appends the file's rules to the 19 shipped ones and refuses a
  repeated id; `replace` forfeits the shipped pack and is the deliberate
  opt-out.
- `disable` removes ids **after** the merge. An id no merged rule declares, a
  pack that ends up empty, and a pack above 256 rules are all refused.
- A rule may name only the shipped structural checks (`luhn`, `ssn-ranges`,
  `ipv4-octets`, `iban-shape`, `cn-id-mod11`, `gb32100`,
  `has-digit-and-letter`); it can never supply a function.

The file is `schema: aifudogs.guardrail-rules/v1` with a non-empty `rules:`
list of `{id, category, description, pattern, flags?, checks?, dataClass?,
examples?}`. Quote `pattern` with **single** quotes: a double-quoted YAML
string turns `\b` into a backspace. `dataClass` defaults to `restricted` for a
`secret` family and `confidential` otherwise.

**A fault is a startup failure, not a warning.** The file is read, merged and
compiled before the listener opens: an unreadable file, an unknown schema, an
empty list, an unknown check name, a pattern outside the accepted profile, or
a bad `disable` id stops `aifudogs serve` with a `StartupError` (stage
`guardrail`) naming the resolved path, the field (`rules[0].pattern`), what was
expected and what arrived. The compiled set's digest is the `policyVersion`
(`rules-v1:<12 hex>`) on every decision, so the rule set in force is auditable.

The control plane's `categories` map validates the family **name**, not the
pack: a policy key for a family no rule produces is accepted there and reported
by the data plane (`{type:'guardrail', event:'inert-category'}` at startup and
on each bundle apply). The catalog snapshot lists every compiled rule under
`guardrailRules`, with `source: 'builtin' | 'file'`.

---

## 5. The key record

The public record (the secret hash/salt are never returned):

```ts
{
  id: string
  name: string
  environment: string            // "live" | "test"
  principalId: string
  principalType: 'user' | 'service_account'
  orgId: string
  orgUnitId?: string             // one node (D81)
  path?: string                  // the materialized path snapshot
  models?: readonly string[]     // 0-N <provider>/<model>
  virtualModels?: readonly string[] // 0-N live VM ids (`groups` is the deprecated alias)
  operations?: readonly string[] // 0-N, or ["All"]
  budgetTags?: readonly string[] // 0-N flat tags (D88)
  budgetTagId?: string           // deprecated alias for budgetTags[0]
  dataRegion?: string
  disabled: boolean
  createdAt: string
  updatedAt: string
}
```

**There is no `role`, no `roles` and no `applicationId` on a key.** A key is a
data-plane credential; console authority is a session's, granted by a delegation.

`All` expands to the model-supported operations plus `models:list`, never a
gateway-owned `files:*`, `batches:*` or `fine_tuning:*`.

---

## 6. Worked examples

```bash
# 1. a key, through the control API (bearer admin token)
curl -s -X POST http://127.0.0.1:9080/admin/api/admin/keys \
  -H 'authorization: Bearer '"$AIFUDOGS_CONTROL_ADMIN_KEY" \
  -H 'content-type: application/json' \
  -d '{"name":"ci","virtualModels":["v_chat"],"operations":["All"]}'

# 2. what it may call
curl -s http://127.0.0.1:8080/v1/models \
  -H 'authorization: Bearer sk-gw-live-…'

# 3. a completion, streamed
curl -sN http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-live-…' \
  -H 'content-type: application/json' \
  -d '{"model":"v_chat","stream":true,
       "messages":[{"role":"user","content":"hi"}]}'

# 4. the same pair, pinned to one provider (no failover)
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-live-…' \
  -H 'content-type: application/json' \
  -d '{"model":"azure-us/gpt-4o","messages":[{"role":"user","content":"hi"}]}'

# 5. the console: sign in with the loopback bootstrap token
curl -s -i -X POST http://127.0.0.1:9080/admin/api/admin/session \
  -H 'content-type: application/json' -d "{\"token\":\"$AIFUDOGS_CONTROL_ADMIN_KEY\"}"

# 6. the operator's check gate
node scripts/test-client.mjs --base http://127.0.0.1:8080 \
  --key sk-gw-live-… --model v_chat --stream
```

---

## 7. What is deliberately absent

- No anonymous mode: the gateway refuses to start without a credential family,
  and `apiKeys` are refused on a non-loopback listener.
- No cross-model failover outside a virtual model's own ring: the walk covers
  only the model ids its `models[]` declares.
- No bare model id: `model: "gpt-4o"` is `404`.
- No three-segment address: `<provider>/<model>/<x>` is `404`.
- No key-level role: console access is a delegation over a node.
- No `models:read` split: `models:list` covers the list and the detail.
- No `x-aifudogs-model` / `x-aifudogs-attempts` aliases: the shipped headers are
  `X-Gateway-Model-Resolved` and `X-Gateway-Fallback-Count`.
