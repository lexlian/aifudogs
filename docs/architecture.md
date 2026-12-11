# Architecture

> The architecture of the aifudogs enterprise LLM gateway — an LLM proxy and AI
> gateway: the package graph, the request path, and the code that implements them.

**Date:** 2026-11-11
**Status:** the data plane, control plane and admin console are implemented.
The console SPA has its design system, shell, cookie session, live channel and
every screen, including Plugins (D60); the span builder, alert rules and drain
path have landed, with the
multi-region/DR posture still open.
The design docs remain the roadmap; this file describes what the code actually
does. **Virtual models v3 shipped on 2026-11-16** (§3, §6), replacing the model
group; the open org tree is the remaining breaking release, **decided and
partly built** (§8).

## 1. The two generations

The repository holds the dependency-free prototype and the TypeScript
workspace that replaces it package by package.

| Generation | Location | What it is |
|---|---|---|
| Prototype data plane | `packages/http/src/server.mjs` (`.mjs`; no manifest of its own) | dependency-free; exercised by the smoke gate |
| Workspace | `packages/*` with manifests | the product: typed packages, tests, gates |

The prototype **CLI** was retired on 2026-11-18: its 15 checks now run as
[`tests/integration/prototype-smoke.spec.ts`](../tests/integration/prototype-smoke.spec.ts),
and `aifudogs` has one owner — the TypeScript CLI in `packages/cli/`.

## 2. Package graph

There are two dependency graphs in this document, and they are not
interchangeable:

| Graph | An edge means | Source of truth |
|---|---|---|
| **package graph** (this section) | a build-time import between workspace packages | `package.json` plus the source imports |
| **plugin graph** (§3.1) | a runtime phase-order or typed-fact dependency between plugin instances | `definePlugin()` plus `@aifudogs/gateway-plugin/src/facts.ts` |

They can disagree. `budget.limits` and `pricing.rate-card` live in the same
package (`first-party-plugins`), so the package graph has no edge between them, but the
plugin graph does: `budget.limits` settles against `pricing.rate-card`'s
`BillingFacts`. Conversely, `guardrail` is a package dependency of `first-party-plugins`,
but `guardrail.layer-1` is a runtime plugin in the request pipeline. A package
edge says "this module imports that module"; a plugin edge says "this phase
runs after that one, or reads the fact that one wrote".

In the graph, `A --> B` reads **"B depends on A"** — the arrow points at the
dependent, so the package graph reads as "built on top of". The dependency gate
(`scripts/verify-package-dependencies.ts`) enforces the Cordis boundary and the
core's purity; this graph is descriptive.

```mermaid
flowchart LR
  subgraph Foundation
    core["core"]
    audit["audit"]
    i18n["i18n"]
    native["native-sse"]
    console["console-app"]
  end

  subgraph Capability
    plugin["plugin"]
    accounting["accounting"]
    budget["budget"]
    identity["identity"]
    provider["provider"]
    registry["registry"]
    cache["cache"]
    compression["compression"]
    chargeback["chargeback"]
    guardrail["guardrail"]
    policy["policy"]
    routing["routing"]
    llm["llm-adapter"]
    distribution["distribution"]
    tokenizer["tokenizer"]
  end

  subgraph Composition
    http["http"]
    plugins["first-party-plugins"]
    control["control"]
    cli["cli"]
  end

  core --> plugin
  core --> accounting
  core --> chargeback
  core --> budget
  core --> identity
  core --> provider
  core --> registry
  core --> cache
  core --> compression
  core --> guardrail
  core --> policy
  core --> http
  core --> routing
  core --> llm
  core --> distribution
  core --> control
  core --> plugins
  core --> cli

  plugin --> guardrail
  plugin --> policy
  plugin --> http
  plugin --> distribution
  plugin --> control
  plugin --> plugins
  plugin --> cli

  identity --> control
  identity --> distribution
  identity --> plugins
  identity --> cli

  accounting --> cache
  accounting --> chargeback
  accounting --> control
  accounting --> plugins
  accounting --> cli

  budget --> control
  budget --> plugins
  budget --> cli

  audit --> control
  audit --> plugins
  audit --> cli

  registry --> http
  registry --> routing
  registry --> llm
  registry --> plugins
  registry --> cli

  provider --> routing
  provider --> cli

  routing --> llm
  routing --> cli
  llm --> cli

  guardrail --> plugins
  guardrail --> cli

  policy --> control
  policy --> plugins
  policy --> distribution
  policy --> cli

  cache --> plugins
  cache --> cli
  compression --> plugins
  compression --> cli

  chargeback --> control
  cache --> control
  guardrail --> control
  chargeback --> cli

  i18n --> cli
  i18n --> console
  distribution --> cli
  control --> cli
  plugins --> cli
  plugins --> http
  http --> cli

  core --> tokenizer
  tokenizer --> cli
```

`native-sse` has no workspace dependency edge — `provider` loads it at runtime,
and `console-app` builds the SPA that `control` serves with `i18n` as its only
workspace dependency.

`first-party-plugins` is the fan-in point for the first-party capability
packages: it depends on `core`, `plugin`, `identity`, `registry`, `guardrail`,
`policy`, `accounting`, `budget`, `cache`, `compression` and `audit`, and on no
other workspace package. The policy plugin receives an optional authorizer, but
the key's entitlement check is always registered (D-C07-4), so the set is never
unentitled just because no compiled bundle is configured. `routing` is the
only package that depends on both `provider` and `registry`: it consumes the
failure classes the adapter produces and the descriptors the registry owns, and
it grows no provider code of its own. `llm-adapter` is consumed by `cli`: the
composition root registers it as the `dsh-llm` bridge and swaps provider routes
atomically when the registry commits a generation, so it is part of the
CLI's composition rather than a terminal library. The public third-party surface
is the `./sdk` subpath of `plugin`, not a separate package: it re-exports a
curated subset and adds the local runner, so the facade cannot drift into a
second tsconfig/build target.

Two `cli` edges come from source imports rather than its manifest: its
composition root imports `@aifudogs/gateway-audit` and
`@aifudogs/gateway-distribution`, which its `package.json` does not yet
declare. The same holds for one `http` edge: its chat route imports
`@aifudogs/gateway-first-party-plugins`, which `http`'s manifest does not
declare.

- **`core`** — canonical request/usage types, the error taxonomy, the wire
  codec, request ids, trace context, terminal frames, and usage records. No
  runtime dependencies.
- **`plugin`** — the only package that imports Cordis (AP6). It owns the phase
  layer, the **admission boundary** (`admit()` — identity before the scope
  exists, D29), the failure policy, the request scope, the typed request facts,
  the state boundary, the chunk hook, the emit guard, config bundles, and the
  Tier 2 marshalling boundary.
- **`first-party-plugins`** — the first-party plugin set and the only package
  that assembles the whole request path: identity families (`auth`), the policy gate
  (`authorize`, D30), budget enforcement (`budget` + `complete`), the
  registry route (`route`), cache-prefix facts (`cacheLookup`), the C1
  stage-1 compressor (`compress`, the compression plugin), the Tier-A
  guardrail from `guardrail` (`egressGuard` + the per-chunk inspector), the
  tool-call inspector (`streamChunk`), the L1 response cache (`route` hit check
  and `complete` write), pricing (`complete`), and the audit chain (`audit`). It depends on the capability packages (`accounting`, `audit`,
  `budget`, `cache`, `compression`, `guardrail`, `identity`, `policy`, `registry`);
  the authorizer arrives through its options. The composition root registers
  it; no anonymous default exists (D31).
- **`http`** — the data plane: routes on `dsh-host-webserver`, the SSE writer,
  SSRF egress, trusted proxies, readiness, cancellation, and the console/admin
  endpoints.
- **`core`** — the canonical types, the wire codec, the token-usage model, the
  error taxonomy, credential injection, and the dispatch seam every adapter
  implements (the last two moved here so provider and routing share them).
- **`provider`** — the OpenAI-compatible/local/oMLX adapter, the SSE scanner's
  native accelerator and provider-facing surface, the `eventsource-parser`
  oracle, and failure classification.
- **`registry`** — model descriptors, capabilities, tiers/weight/region/cost/
  latency/health, tenant visibility, the effective-dated window, route
  resolution, and a validate-then-commit bundle swap. It declares
  `VirtualModel` entries (1-N models, per-VM `upstreamRouting`) and resolves the
  two address forms — a `<provider>/<model>` pin and a `<virtual_model>` ring —
  in a **format-3** signed bundle; `canonicalId` is reporting-only.
- **`routing`** — the fallback table, the retry-policy mapping to `dsh-llm`,
  cooldown, and the address-resolution walk. Tier resolution is gone from the
  request path: a provider address pins one pair, and a VM address walks the
  VM's models in strategy order (a VM address may switch model; a
  `<provider>/<model>` pin never does). `tiers` stays display metadata.
- **`llm-adapter`** — the `LlmAdapter` bridge into `dsh-llm`'s `LlmRuntime`
  (`llm/stream`) and the atomic route swap.
- **`identity`** — Argon2id virtual keys, the principal chain, five credential
  families, the local-file mode, and the key→budget-tag binding (D27/D83, **0-N**
  under D88). The key carries `models[]`, `virtualModels[]` and `operations[]`;
  the VM ref is a **separate grant** for the `<vm>` address (a direct pair
  grants only `<provider>/<model>`), and `groups[]` is a one-release alias. A
  credential names **one** node of the open org tree (D81); the tree's kinds are
  data, so a tenant defines its own without a migration (D80).
- **`accounting`** — usage normalization, rate cards with long-context tiers,
  cost composition, the append-only ledger, the buffered writer, and the
  estimator.
- **`chargeback`** — period close over the ledger's immutable path and
  budget-tag snapshot, the allocation policies and the `unattributed` bucket,
  FOCUS v1.4 CSV, XLSX/PDF statements, and invoice reconciliation with the
  drift freeze.
- **`distribution`** — the data-plane distribution clients: fetch the signed
  bundle, hold the SSE stream, verify and swap one bundle reference, and keep
  the last-known-good cache. With `gatewayBundle` configured the client is one
  `GatewayConfigBundle` for all five sections
  (the unified config-bundles design); the per-artifact clients are
  retired with the six-key cut.
- **`cache`** — L0 prefix segmentation, `cache_control` breakpoints, the prefix
  linter, the minimum-prefix check, and the economics advisor.
- **`compression`** — C1 stage 1 (D-C05-8): deterministic,
  type-aware elision of the live zone — the last user/tool message — with JSON
  array pruning, log filtering, duplicate-line removal, and a code skip. No
  model, no network, no worker thread; stages 2–4 and C2 are deferred.
- **`guardrail`** — the Tier-A content guardrail (R2-a): deterministic PII and
  secret detectors at the `egressGuard` phase, and a bounded sliding-window
  inspector over the streamed response.
- **`plugin` also exposes `./sdk`** — the public third-party surface (curated
  re-exports plus the `runPlugin` local runner) as a subpath of `plugin`, so the
  facade stays one build target and cannot drift from the runtime types.
- **`policy`** — the authorization contract, scope paths, resource resolution
  before any lookup, the in-house RBAC evaluator plus a `casbin` adapter, the
  ABAC rule set, the signed policy-bundle compiler, and the data-plane
  evaluator the HTTP server's `authorize` seam takes.
- **`budget`** — the delivery half of budget enforcement: the versioned snapshot with strict
  validation, the three windows and the anchored reservation key, and the
  pre-verified install of the `budget` section of one `GatewayConfigBundle`
  (`installVerified()`, single-flight and monotonic, no timer). The bundle's
  Ed25519 signature is the trust root: there is no inner HMAC, no snapshot
  cache and no Redis change channel (the unified config-bundles design,
  decision 3).
- **`control`** — the control plane: the **open, typed org tree** (a kind
  registry, a `parent_id` adjacency list and a materialized path), cost centres
  and delegations, the tenant-scoped store over the SQL dialect seam, the admin
  audit trail, the `/admin/*` API, the admin SSO round trip, the
  restart-surviving admin session, the budget tag/limit/exception
  tables and the signed snapshot route, durable service-account
  revocation, the registry-bundle API (virtual models under v3),
  the `key_entitlement` projection (the per-VM and total emptiness guards under
  v3), and its own listener (`aifudogs control serve`). It also serves
  the console build at `/console` and owns the loopback bootstrap exchange,
  the HttpOnly session cookie, the CSRF/Origin checks, and the cookie-authenticated
event stream the console follows (D23).
- **`console-app`** — the admin console SPA: React + TypeScript built by
  Vite into `packages/console-app/dist`, with the `--afd-*` design tokens,
  the region/readout/popover surface kinds, the four-state component, and the
  screen manifest that generates the rail and the capability gate (D22, D49,
  D57).
- **`audit`** — canonical JSON, the append-only SHA-256 hash chain,
  head checkpoints, the `metadata_only` / `full_payload` modes, the SIEM sink
  seam with an NDJSON-over-HTTP sink and drivers for Splunk HEC, Elasticsearch
  `_bulk`, Loki and Kafka (D62 — Kafka's client is injected, or installed by the
  deployment), and the rebuildable query index. No runtime dependency beyond
  `node:crypto` (D21).
- **`native-sse`** — the optional N-API line walk; the pure-JS fallback always
  exists.
- **`tokenizer`** — tokenizer modes and a frozen contract
  (the tokenizer-modes design); it builds on `core`'s token
  estimate and is consumed by the CLI. Published as
  `@aifudogs/gateway-tokenizer`.
- **`i18n`** — locale resolution, a dynamic message-bundle loader, and the
  English `locales/en.ts`. The CLI, diagnostics, and console read every
  user-facing string from a bundle; adding a locale is one file.

`vendor/` is the harness's patched Cordis, rescoped to `@aifudogs`. It is the
framework layer, not a build artefact; `vendor/README.md` is the manifest and
patch log.

## 3. The request path

```
client
  │  Authorization: Bearer / X-Api-Key
  ▼
http route ──► runtime.admit(admission record)          ← auth plugins (D29)
  │              │  no principal ⇒ 401 / 503; no fiber is minted
  │              ▼
  │           request scope { principal, tenant }       ← minted after admission
  │
  ├─ opening phases: request → authorize → egressGuard → budget → compress →
  │   cacheLookup → route → upstream
  │
  ├─ provider dispatch (streaming): SSE scanner → canonical chunks
  │
  ├─ chunk hook (per chunk, in-process): guardrail.layer-1, guardrail.tool-calls
  │
  ├─ closing phases: complete → audit
  ▼
codec (OpenAI wire shape) ──► SSE writer (backpressure, heartbeat, X-Accel-Buffering)
  │
  └─ usage record ──► buffered ledger writer (off the hot path)
```

**Proposed, not yet shipped:** the audit JSONL append, checkpoint publish and
L1 cache write also move off the response path; `chain.append` stays synchronous
so the record is in memory at ack. The closing path has its own design record,
with a prior-art survey.

The first-party set that fills those phases is `@aifudogs/gateway-first-party-plugins`; its
plugin-level dependency graph is in §3.1.

The `route` phase resolves the requested name against the registry and records
the target it chose — provider, upstream model, credential reference, region.
The `upstream` phase dials **that** target; the configuration is the registry's
source, never a bypass around it, so the model named in the response headers is
the model that was called. When the route yields an ordered candidate list, a
failure the classification table calls `failover` walks it, and a failure it
calls `retry` re-invokes the same target within the configured budget. A target
that fails often enough is cooled down, so the next request does not pay the
same backoff.

**The model address (virtual models v3).** The client's `model` is one of two
addresses: `<provider>/<model>` pins one provider and has no failover, and
`<virtual_model>` names a VM whose 1-N models are walked in
`upstreamRouting.strategy` order (`disabled` = the first eligible model,
`round_robin` = the next eligible), each model's providers in admin order.
`<vm>/<model>`, a bare model id, a bare provider and a three-segment path are
all `404` with one body. The `authorize` phase classifies the address, checks
the key's `virtualModels[]` ref for the VM form, expands it to concrete
`(provider, model)` pairs, filters them to the key's `M` and the operation's
capability, and records the result; the `route` phase applies the VM ring and
round-robin and may only attempt a recorded pair, so a fallback never reaches a
provider the caller could not name directly. The attempt unit is a declared
`(provider, model)` pair, and `maxAttempts` defaults to the eligible pair count
(≤10). A key holding only `azure-us/gpt-4o` may call the provider form but not
`<vm>`, even when the VM contains only that model; a referenced VM cannot be
emptied (a per-VM `|M_vm|`/`|O_effective_vm|` guard) in addition to the total
`|M|` rule. `canonicalId` stays a reporting identity (vendor/model): it is never
parsed for routing and is not callable.

The pipeline is one request-scoped Cordis fiber; every phase handler is
ordered by **phase → priority → plugin name**, and a failure is contained by
the plugin's declared policy (`fail-closed`, `fail-open`, `skip`).

### 3.1 The plugin dependency graph

This is the Cordis plugin graph, not the package graph. No first-party plugin
imports another and none declares a `ctx.inject` service dependency on another;
Cordis `inject` expresses service availability, not the precedence the request
path needs, so the edges here are the phase order (solid) and the typed facts
on the request scope (dotted). The fact keys and types live in
`@aifudogs/gateway-plugin` (`src/facts.ts`), so a producer and a consumer never
share a package.

```mermaid
flowchart TD
  identity["identity.*<br/>auth · 0"]
  policy["policy.bundle<br/>authorize · 0"]
  budget["budget.limits<br/>budget · 0"]
  compression["compression.extractive<br/>compress · 0"]
  cache["cache.lookup<br/>cacheLookup · 0"]
  cacheResponse["cache.response<br/>route · 10"]
  route["route.registry<br/>route · 0"]
  egress["guardrail.layer-1<br/>egressGuard · 0"]
  upstream["upstream dispatch<br/>(host)"]
  stream["guardrail.layer-1<br/>streamChunk · 0"]
  tools["guardrail.tool-calls<br/>streamChunk · 0"]
  pricing["pricing.rate-card<br/>complete · 0"]
  settle["budget.limits<br/>complete · 10"]
  audit["audit.chain<br/>audit · 0"]
  handler["HTTP handler<br/>(host)"]
  usage["provider usage block<br/>(host)"]
  cacheFacts["CacheFacts<br/>→ usage row"]
  compressionFacts["CompressionFacts<br/>→ usage row"]
  guardrailFacts["GuardrailFacts<br/>→ usage row + audit"]
  toolFacts["ToolCallFacts<br/>→ usage row + audit"]

  identity -->|"phase + scope"| policy
  policy -->|"phase"| budget
  budget -->|"phase"| compression
  compression -->|"phase"| cache
  cache -->|"phase"| route
  cacheResponse -->|"phase"| egress
  route -->|"phase"| egress
  egress -->|"phase"| upstream
  upstream -->|"phase"| stream
  stream -->|"phase"| tools
  tools -->|"phase"| pricing
  pricing -->|"phase"| settle
  settle -->|"phase"| audit

  identity -.->|"principal + tenant"| budget
  identity -.->|"principal + tenant"| cache
  identity -.->|"principal + tenant"| route
  identity -.->|"principal + tenant"| egress
  identity -.->|"principal + tenant"| stream
  identity -.->|"principal + tenant"| tools
  identity -.->|"principal + tenant"| pricing
  identity -.->|"principal + tenant"| settle
  identity -.->|"principal + tenant"| audit

  route -.->|"request.route"| pricing
  route -.->|"request.route"| audit
  budget -.->|"reservation"| settle
  pricing -.->|"BillingFacts"| settle
  pricing -.->|"BillingFacts"| audit
  egress -.->|"GuardrailFacts"| stream

  policy -.->|"PolicyDecision"| audit
  budget -.->|"BudgetFacts"| handler
  pricing -.->|"BillingFacts"| handler
  usage -.->|"request.usage"| pricing
  handler -.->|"auditResponse"| audit

  cache -.->|"prefixHash + eligibility"| cacheFacts
  compression -.->|"applied + token deltas"| compressionFacts
  cache -.->|"L1 decision → handler"| handler
  stream -.-> guardrailFacts
  tools -.-> toolFacts
```

Read the two edge styles separately:

- **Solid** — the phase table's order. `auth` runs before `authorize`, which
  runs before `budget`, and so on through `audit`. The `upstream` box is the
  host's provider dispatch; it is not a plugin.
- **Dotted** — a typed fact written by one plugin and read by another.
  `identity.*` establishes the scope that every later phase reads;
  `route.registry` writes `request.route`, which `pricing.rate-card` and
  `audit.chain` read; `pricing.rate-card` writes `BillingFacts`, which
  `budget.limits` (at `complete`, priority 10) and `audit.chain` read. The
  `budget` handler leaves a reservation that the same plugin's `complete`
  handler settles.

`cache.response` joins two phases by design: `route` (priority 10) records the
L1 hit decision after the target exists, and `complete` (priority 10) writes the
entry after the response is relayed. The plugin's declaration names both, so the
inventory reports both.

The facts split three ways. `budget.limits`' `BudgetFacts` and
`pricing.rate-card`'s `BillingFacts` cross to the HTTP handler, which reads them
and writes `auditResponse` before the `audit` phase; `policy.bundle`'s decision
stays on the scope and is read by the `audit` phase itself. `cache.lookup`'s
`CacheFacts` and `cache.response`'s `CacheDecisionFacts` also cross to the HTTP
handler: the first rides the usage row (prefix identity, eligibility, breakpoint
count), the second decides whether the dispatch thunk is called at all. `guardrail.layer-1`'s final
`GuardrailFacts` and `guardrail.tool-calls`' `ToolCallFacts` cross to the HTTP
handler (the usage row's moderation block) and to the `audit` phase, which puts
the mode, rule ids, redaction count, policy version and termination on the
chained record (D-C06-6). The egress guardrail's `GuardrailFacts` is also the
one fact a later phase of the same plugin reads, at `streamChunk`, to merge the
two surfaces' decisions. The host also writes the provider usage block, which
`pricing.rate-card` reads as `request.usage`. The
detailed composition, including the admission boundary, is in
the plugin-composition design.

### 3.2 The request path, file by file

The pipeline in §3 lives in `packages/http` for the data plane,
`packages/plugin` for the phase engine, and
`packages/cli/src/serve.ts` for the composition root that wires
them together.

| Stage | File | Key code |
|---|---|---|
| Route table + transport primitives | `packages/http/src/transport.ts` | `ROUTES` (l.21), `readBody` (l.37), `parseJson` (l.130), `sendError` (l.70) |
| Composition root, route registration on `dsh-host-webserver` | `packages/http/src/server.ts` | `defineGatewayServer` (l.365), `server.register` (l.562–577) |
| Admission — identity before the body, before the scope (D29) | `packages/http/src/admission.ts` | `withAdmission` (l.233) → `runtime.admit` (l.193) |
| Chat pipeline: abort, opening phases, L1 single-flight, dispatch thunk, chunk waterfall | `packages/http/src/routes/chat.ts` | `createChatRoute` (l.175), `serve()` (l.205): `AbortController` (l.208), `runtime.run(OPENING_PHASES)` (l.539), `cacheDecision` (l.556), single-flight join (l.563), upstream source (l.605), `runChunkWaterfall` (l.616) |
| Phase engine — total order, containment, `admit()` | `packages/plugin/src/runtime.ts` | `CLOSING_PHASES` (l.228), `OPENING_PHASES` (l.256), `plan` (l.427), `run` (l.561), `admit` (l.618), `handleFailure` (l.689) |
| Per-chunk inspectors + tool-call reassembly | `packages/plugin/src/chunk.ts` | `runChunkWaterfall` (l.103), `ToolCallAssembler` (l.173) |
| Default first-party set | `packages/first-party-plugins/src/defaults.ts` | `firstPartyPlugins` (l.133) |
| `route` and `upstream` phase producers | `packages/first-party-plugins/src/route.ts` | `routePlugin` (l.277), `upstreamPlugin` (l.387) — the latter records the dispatch thunk (l.394) |
| Dispatch seam | `packages/core/src/dispatch.ts` | `UpstreamDispatch` (l.34) |
| OpenAI-compatible provider adapter | `packages/provider/src/openai-compatible.ts` | `createOpenAICompatibleDispatch` (l.264): credential (l.253), egress (l.273), `include_usage` (l.279), SSE→canonical chunks (l.320) |
| SSE writer — backpressure, heartbeat, `X-Accel-Buffering: no` | `packages/http/src/sse.ts` | `SSE_HEADERS` (l.18), `writeSSE` (l.41), `withHeartbeat` (l.76) |
| Streaming writer — terminal frames, never a truncated stream | `packages/http/src/streaming.ts` | `writeTerminal` (l.159), `respondStream` (l.180) |
| Usage record builder | `packages/http/src/usage-record.ts` | `buildUsageRecord` (l.297) |
| End-to-end wiring: dispatcher cache, retry/failover, plugins, server | `packages/cli/src/serve.ts` | `dispatchOf` (l.1165), `upstreamPlugin` (l.4027), `defineGatewayServer` (l.4146) |

Two facts this table makes concrete:

- **Identity is decided before the body.** `withAdmission` runs
  `runtime.admit()` against a transport-only record — headers, client address,
  proxy verdict, listener; a refused admission mints no scope and a route never
  parses the body of an unauthenticated request.
- **Settlement is driven from one record.** `serve()`'s `finish()` runs the
  closing phases (`complete` → `audit`), then `buildUsageRecord` produces the
  row that prices, metrics, the span, the usage sink and the access log all
  read — so a panel cannot disagree with the ledger row it summarises.

## 4. Streaming invariants

- **No buffering** anywhere on the path (AP2). SSE responses carry
  `X-Accel-Buffering: no`; the edge reference is `proxy_buffering off`.
- **Backpressure is mandatory**: `res.write()` returning `false` awaits
  `drain` (or `close`, so a disconnect releases the writer).
- **Hand-written byte-level scanner**, never a regex split (R1). A partial
  line and a partial frame survive chunk boundaries.
- **A terminal frame always exists**: truncation, mid-stream failure, guardrail
  abort, and blocked content each end with a structured frame.
- **Cancellation**: one `AbortController` per request, passed to `fetch`, so a
  client hang-up destroys the provider socket.
- **Usage is the provider's block** (AP3). A missing block is flagged
  `estimated: true`, and `priceBillable()` refuses to invoice it.

## 5. Identity and billing

- A virtual key is `sk-gw-<env>-<keyId>.<secret>`; only an Argon2id digest is
  stored. Rotation keeps a dual-key overlap.
- The principal chain is validated against the org tree; an unknown node
  **denies the request** rather than granting a partial chain, and a credential
  whose node does not resolve is refused at admission (D85).
- The usage record carries the attribution vector — the org, the **one** node it
  was attributed to (`orgUnitId`), the immutable `path` snapshot, the key-bound
  budget tags (the `budgetTagIds[]` list; today's
  singular `budgetTagId` remains the first-tag alias), the key and the
  principal — the provider usage block, and the outcome.
- The ledger is append-only: JSONL for the single-file tier, SQLite with
  `UPDATE`/`DELETE` triggers for the embedded tier. A buffered writer keeps the
  disk off the response path.
- A unit's budget limit is a **ceiling for its whole subtree** (D82): the
  reservation is taken at every ancestor. The creation-time rule that a child's
  limit may not exceed the parent's unallocated remainder is designed and **not
  enforced**; only the ancestor reservation ships.

## 6. Configuration and deployment

Configuration is **YAML**, in two files with one owner each. A missing file
falls back to built-in defaults, so a fresh checkout serves the mock provider.
The gateway file's target shape is the strict six-key document of the
gateway-config six-key design:
`bootstrap` for node-local facts, then the five bundle sections. Today's loader
still accepts the flat layout; `deployEnv` is already a bootstrap field echoed
in the admin settings response and the console top bar.

**Format versions are refusals, not negotiations.** The signed
`GatewayConfigBundle` envelope is `formatVersion: 1`; the constant
`GATEWAY_BUNDLE_FORMAT = 1` is declared in `packages/audit/src/gateway-bundle.ts`
and `packages/distribution/src/gateway-bundle.ts`, and `verify:bundle-format`
keeps the two declarations and this paragraph equal. A data plane offered an
envelope it does not support refuses the bundle whole, keeps its
last-known-good generation and fails closed. A compiled policy carries its own
number — compiled policy is format 1 (`POLICY_FORMAT_VERSION` in
`packages/policy/src/compile.ts`) — and the two numbers move independently.

| File | Owns |
|---|---|
| `config/gateway.config.yaml` | `bootstrap` facts (listener, identity, control-plane client, verification pins, audit trust root, tokenizer) and the five sections: `deploymentConfig`, `accessPolicy`, `budget`, `modelRegistry`, `priceCatalog` |
| `config/registry.yaml` | the model registry: providers, models, tiers, and model selection (`virtualModels`; `groups` is a one-release alias) — the `modelRegistry` seed |

The split is deliberate. `models[]` left the deployment configuration when the
registry became its own artifact: the generation counter tracks it and
`ModelRegistry.applyBundle` installs it. It is no longer a separately signed
artifact — generations are unsigned authoring data in the target, and the
`modelRegistry` section is authenticated by the one bundle signature. A model is
defined once, in the registry, and nowhere else — the same rule LiteLLM records
as "choose one source of truth for models".

The two files travel together, and they travel with the **package**: the npm
tarball and the portable asset both carry `config/gateway.config.yaml` and the
`config/registry.yaml` it points at, one level above the bundle, so the bundle
resolves them relative to itself (`new URL('../config/gateway.config.yaml',
import.meta.url)`) — the same trick `../package.json` and `../console/` use. A
command with no `--config` reads the working directory's `config/` first and
the package's deployment second; a named `--config` is read exactly as named.
That is what makes `npm install -g aifudogs && aifudogs serve` boot instead of
refusing for want of an identity.

```yaml
# config/gateway.config.yaml — target six-key shape
bootstrap:
  host: 127.0.0.1
  port: 8080
  deployEnv: prod
  dataDir: data
  ledger: data/usage.jsonl
  identityFile: data/identity.json
```

```yaml
# config/registry.yaml — the shape; the committed scaffold ships only `mock`
version: 1
providers:
  - id: omlx
    protocol: openai
    baseUrl: http://127.0.0.1:8000/v1
    # no credentialRef: a local route sends no authorization header at all
    region: local
    probe:
      enabled: true
      healthPath: /health
      required: false
models:
  - id: gemma-4-e4b-it-4bit
    capabilities: [chat]
    tiers: [balanced]
    targets:
      - provider: omlx
        weight: 1
```

`deploymentConfig.logging` is the one home for ordinary-log policy: level,
console format, the optional NDJSON mirror (`dataDir`-relative, never CWD-relative),
queue bounds and shutdown deadline. It is deployment policy with apply class
`restart`; a partial section inherits the defaults and an invalid value is a
named startup failure. The mirror rotates by UTC day and size and prunes whole
retained segments. It is best effort with visible drops — never a second home
for the audit chain, the billing ledger or the span log. Redaction runs once on
the caller's snapshot before fan-out, so prompts, bodies, auth headers and keys
never reach any sink (the structured-logging design).

A model is a logical entity — `id`, `canonicalId`, capabilities, tiers, pricing,
availability, and its L0 `cache` facts (`minPrefixTokens`, `increment`, `style`)
— with `targets[]`, each naming a provider, an upstream model, a weight, a
region, and health. A provider holds an endpoint and a credential reference once,
so several models share one endpoint and one key. The client's name and the
provider's model id are separate fields; the audit record and
`X-Gateway-Model-Resolved` report what actually ran.

**Virtual models and addresses (v3, shipped).** The client's `model` is a
**model address**: `<provider>/<model>` (a pin, one pair) or `<virtual_model>`
(the VM's ring). A virtual model is a named, ordered set of 1-N models, each
with a provider order; it selects and orders existing `targets[]` and does not
own provider facts (weight, region, credential, price, health stay on the
target). A VM is registry data: it is validated with the generation, and in the
target the unsigned generation travels in the `modelRegistry` section covered by
the one bundle signature (shipped rows still carry registry bundle format 3 plus
an Ed25519 signature). The control API edits it as an access-changing registry
publish. A key references a VM **live**: the pairs are
expanded from the generation in force at request time, so a VM edit changes
every referencing key without a key edit — which is why an edit is audited with
its referencing-key count and refused when it would leave a referencing key
with no pair or no operation **from that VM** (the per-VM guard), in addition
to the total `|M|`/`|O_effective|` rule. A VM reference can be neither deleted
while referenced nor emptied; `disabled` is the emergency stop. `/v1/models`
returns the addresses a key may call — one entry per held VM with its provider
alternates, plus provider addresses for pairs no held VM covers — and requires
the `models:list` operation. The group concept and its API paths are retired
(`groups:`/`groups[]` are one-release aliases; the old paths answer `410`).
`canonicalId` is the **reporting** identity — the vendor/model pair used to
group the same model across providers — and is never parsed for routing or
callable.

For a control-plane-owned generation, the control plane persists the generation
in the control DB and publishes it in the `modelRegistry` section of the
`GatewayConfigBundle`. The target removes the separate registry signer: a
generation is **unsigned** authoring data stored with a generation counter and a
content digest, validated on load and authenticated only by the envelope
signature (`controlPlane.config.publicKeys`, one `kid`). The shipped
`controlPlane.registry.signingKey`/`kid`, the `/admin/registry/stream` SSE route
and the data-plane `registryRemote` pin are removed with it, and a legacy signed
row is migrated once. Without a bundle client the data plane reads
`config/registry.yaml`. Signing material is never accepted from the console or a
publish body.

YAML is a hard cut: the JSON reader is gone rather than deprecated, because two
parsers are two truths. The dependency-free prototype data plane keeps its
no-dependency contract but has no CLI of its own; only the workspace moved.

Deployment paths:

| Path | Command |
|---|---|
| Source | `pnpm run build && ./packages/cli/bin/aifudogs.mjs serve` |
| Single file | `pnpm run build:standalone && ./dist/aifudogs serve` |
| Container | `docker build -t aifudogs/gateway:0.0.2 .` then `docker run -p 8080:8080 aifudogs/gateway:0.0.2` |
| Prototype data plane | `pnpm run smoke` (15 checks, in-process; no CLI) |

The container image ships only the standalone bundle; the runtime image has no
toolchain (the admin SPA belongs to the control-plane build). **No image is
published to a registry**: the tag above is built locally from this
repository's `Dockerfile`, so a `docker pull` of it fails. The edge reference is in `deploy/`. The step-by-step startup, identity, upstream,
and test-client guide is [`using-the-cli-and-test-client.md`](using-the-cli-and-test-client.md);
the endpoint-by-endpoint surface of both planes is [`api-reference.md`](api-reference.md).

## 7. Gates

`pnpm run verify:all` runs, in order:

1. the Cordis import boundary;
2. the package dependency rules, the flat `packages/<name>/` layout, and the
   canonical-owner register;
3. the source-literal allowlist;
4. the licence allowlist (production closure, transitive);
5. the repository-hygiene audit;
6. the vendor manifest and the vendored-tree audit;
7. the gateway event catalog;
8. the guardrail rule-pack check;
9. the generated SQL check;
10. the SSE performance budget and the gateway overhead budget (added p50/p99,
    per-chunk inspection), each with a `--slow` proof that the gate can fail;
11. the edge-configuration lint;
12. the FOCUS conformance check;
13. the console's five gates: client drift, gate defaults, contract, bundle
    budget and mockup sync;
14. the console accessibility lint;
15. the NOTICE freshness check;
16. the header audit, the documentation gate and the brand-mark check;
17. the SBOM gate (CycloneDX, full component closure);
18. the release-asset gate: the portable tarball and the npm publish tree are
    staged, unpacked and checked — the extracted bundle answers `--version`, and
    both trees carry the deployment (`config/gateway.config.yaml` with the
    `config/registry.yaml` it points at);
19. the plugin-SDK type-surface snapshot;
20. the CLI `--json` schema gate;
21. the Bun setup, scope-key and shipped-state gates;
22. the bundle wire-contract and cross-package bundle-format gates;
23. the doc-surface gate and the two test-isolation gates (import aliases,
    fork isolation).

The external standards those gates bind to — FOCUS, CycloneDX, SPDX, OSV, the
RFCs behind identity and audit, and the vendor APIs behind the sinks — are
indexed in [`docs/specs/README.md`](specs/README.md).

As of 2026-12-11, `bun run test` runs 7,251 cases across 608 spec files
(7,065 passed / 186 skipped) without a local model server (the older 8,178 /
553, 354 / 360-with-oMLX and 4,904 / 442 counts are stale);
`AIFUDOGS_REQUIRE_NATIVE=1` makes the native-binding suite fail rather than fall
back. Push/PR CI runs only the carrier and unit lanes; the integration lane, the
full suite and the coverage ratchet/diff gates run in the nightly workflow.
Nightly runs a real Redis service, so the state contract and the two-instance
statelessness suite never skip there.

### Redis testing

Three implementations share one contract: the memory state, the Redis state
over a minimal in-memory stub, and the Redis state over `ioredis-mock`. The
stub exists for fault injection and has no `EVAL`; the limited-reservation
path is therefore proven where it matters — against a real Redis, with 50
concurrent reservations under a limit. The reservation id is a UUID so two
gateway instances cannot collide.

## 8. What is not built

Four gaps were open at the end of phase 0.
Three of them have since shipped — control-plane bundles
(`packages/control/src/bundle.ts`), federated JWT verification
(`packages/identity/src/federated.ts`, wired by
`packages/cli/src/identity-stack.ts`) and the enterprise console views
(`console-app`'s 17-screen manifest). One recorded deviation stands: there is no
`dsh-storage` ledger backend, because append-only is not a KV facet — the
ledger is `node:sqlite` plus the JSONL writer
(`packages/accounting/src/ledger.ts`).

One breaking release is **decided and partly built**: the open org tree
(D80–D87, the open-org-tree design). It replaces the
fixed five-level org vocabulary with a typed, writable kind registry and makes a
credential name exactly **one** node. The typed registry and its write path
(`POST /admin/org/kinds`), the one-node credential and a credential whose node
does not resolve refused at admission all ship. Because the org tree and the key
records travel in one signed bundle, the release ships with an explicit bundle
**`formatVersion`**: a data plane offered a format it does not support refuses
the bundle whole, keeps its last-known-good generation and fails closed — the
fleet is never half-upgraded into an authentication outage. The local identity
file is at `version: 2` and migrates in place. Two decisions do not ship:
D82's creation-time ceiling rule (only the ancestor reservation is enforced) and
D83's unit default budget tag (a key's tags are issued explicitly). The four
fixed ids survive as deprecated legacy fields. The budget snapshot is
unaffected: it carries no credential.


## 9. Operational traps

Moved out of `AGENTS.md` so the agent policy file stays small; the rules
themselves are unchanged.

**Plugin order.** `definePlugin({ name, phase | phases, priority, onError, apply })`
runs handlers in a **total order** — phase → priority → plugin name — so
registration order never matters; every throw is contained per the plugin's
policy and reported to the error sink.

**Vendoring.** `vendor/` is a copy of the harness tree, not a fork: copy
`vendor/<name>` from a checkout of
[`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness),
then `bun run rescope:vendor` →
`node scripts/prepare-vendor.ts` → re-apply the patch log → update
`vendor/README.md` → `pnpm run verify:all`. Every divergence needs a stable ID
in the patch log, and the gate checks each ID names a file that exists.

**The single-instance trap.** `@deepseek-ai/dsh-scope` peers on the harness's
Cordis scope. If that peer resolves from the registry, **two Cordis instances**
exist and the scope filter's module-local symbol silently stops filtering —
every listener is admitted. `pnpm-workspace.yaml` overrides the scope to
`link:vendor/cordis`, the root depends on the same link, and `vitest.config.ts`
inlines `dsh-scope` so its framework import uses the same alias.
`packages/plugin/tests/instance.spec.ts` proves the property.

**The patched node-gyp.** tar 8 removed `extract()`'s streaming form, but
node-gyp 13 still pipes the headers download through a checksum transform into
it, so a cold `--devdir` fails with `extract needs input or file`.
`patches/node-gyp@13.1.0.patch` hands the stream to `Unpack` with the
`fs/promises` API, and the Docker build stage copies `patches/` before
`pnpm install --frozen-lockfile`. Bumping node-gyp or tar reopens the trap
until `bun run build:native` is re-proven on a cold devdir.
