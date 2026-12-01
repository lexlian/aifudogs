# @aifudogs/gateway-first-party-plugins

The first-party plugin set. The request path is **composed** from these plugins
rather than called from the HTTP handler (R1-a), so every capability
declares a phase, a priority, and a failure policy, and the access log's
per-phase rows are real telemetry rather than an always-empty array.

## The default set, in phase order

| Plugin | Phase | Policy | Consumes | Contributes |
|---|---|---|---|---|
| `identity.<family>` | `auth` | `fail-closed` | the admission record (headers, client address, listener) | the principal, on the admission result |
| `policy.bundle` | `authorize` | `fail-closed` | `scope.principal`, `scope.tenant`, `request.action`, `request.model` | a 403 refusal, or a per-model predicate for list endpoints |
| `cache.lookup` | `cacheLookup` | `fail-open` | `request.messages`, `request.parameters.tools` | `CacheFacts` and the cache plan — namespace-scoped prefix hash, tool-schema hash, eligibility, breakpoint positions. The minimum/increment/style come from the deployment's `cache.l0`, overridden field by field by the model's `cache` block in `registry.yaml` (resolved from the caller's address, because this phase runs before `route`) |
| `route.registry` | `route` | `fail-closed` | `scope.tenant`, `request.model` | `request.route` |
| `cache.response` | `route` (+10) | `fail-open` | `request.route`, the cache store | `CacheDecisionFacts` — the L1 key and `hit`/`miss`/`bypass`; at `complete`, the stored entry |
| `guardrail.tier-a` | `egressGuard` + `streamChunk` | `fail-closed` | the request messages, then every `text-delta` | `GuardrailFacts`, a redacted request/chunk, or a refusal |
| `guardrail.tool-calls` | `streamChunk` | `fail-closed` | every streamed chunk | `ToolCallFacts`, or a stream block |
| `pricing.rate-card` | `complete` | `fail-open` | the provider's usage block | `BillingFacts` (cost + card version), merged into the ledger row |
| `audit.chain` | `audit` | `fail-open` | the scope, usage, billing, the response digest | one verifiable `AuditRecord`, appended and sunk |
| `budget.limits` | `budget` + `complete` | `fail-closed` / `fail-open` | the signed snapshot, the credential's path and budget tag | a multi-scope reservation, `BudgetWarning[]`, and the settled cost |

`budget.limits` reserves every ancestor unit and the credential's budget
tag in one atomic call and settles against the priced cost; a hard limit is a
402, a warning is the `X-Gateway-Budget-Warning` header.

## The dependency graph

```text
                    ┌──────────────────────────────────────────┐
   admission ──────▶│ identity.<family>            (auth)      │──▶ principal
   (headers,        └──────────────────────────────────────────┘    + tenant
    address,                              │
    listener)                             │ the scope is minted from it
                                          ▼
                    ┌──────────────────────────────────────────┐
                    │ policy.bundle            (authorize)     │──▶ 403 | filter
                    └──────────────────────────────────────────┘
                                          │
                    ┌──────────────────────────────────────────┐
                    │ budget.limits            (budget)        │──▶ reservation
                    └──────────────────────────────────────────┘
                                          │
                    ┌──────────────────────────────────────────┐
                    │ cache.lookup          (cacheLookup)      │──▶ CacheFacts
                    └──────────────────────────────────────────┘
                                          │
                    ┌──────────────────────────────────────────┐
                    │ route.registry               (route)     │──▶ request.route
                    └──────────────────────────────────────────┘
                                          │
                    ┌──────────────────────────────────────────┐
                    │ guardrail.tier-a       (egressGuard)     │──▶ block | redact
                    └──────────────────────────────────────────┘
                                          │
                                    upstream call
                                          │
                    ┌──────────────────────────────────────────┐
                    │ guardrail.tier-a        (streamChunk)    │──▶ rewrite | block
                    │ guardrail.tool-calls    (streamChunk)    │──▶ facts | block
                    └──────────────────────────────────────────┘
```

Read the arrows as the **only** channels: a phase reaches the next one through
the request (`request.route`, `request.action`), the scope (`scope.principal`,
`scope.tenant`), or a typed fact in the scope's scratch map (`CacheFacts`,
`ToolCallFacts`, `GuardrailFacts`, the policy filter). No plugin calls another
plugin, and no plugin reaches the HTTP layer.

## Why there is no anonymous identity plugin

The gateway is an enterprise network edge, not a local-trust host. "Inside the
perimeter" does not mean "trusted": every workstation, build agent, and
compromised service can reach it. A deployment with no credential family
refuses every data-plane request, and `firstPartyPlugins()` throws rather than
assembling a set that would accept them (D31).

Development uses `apiKeyIdentity` with a plaintext key from
`gateway.config.json`; the composition root refuses to bind that mode on a
non-loopback listener.

## Identity is an admission decision, not a request phase

The `auth` phase runs through `GatewayRuntime.admit()`, **before** the request
scope exists. The scope therefore carries a required, immutable principal, and
an unauthenticated request never mints a Cordis fiber. See
[`packages/plugin/README.md`](../plugin/README.md) and decision D29.
