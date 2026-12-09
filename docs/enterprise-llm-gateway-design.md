# Enterprise LLM AI Gateway — Product & Architecture Design

The product and architecture design for the aifudogs enterprise LLM gateway — an
LLM proxy and AI gateway with virtual keys, budgets, chargeback, guardrails and
audit.

> **Update (2026-11-26).** The data-plane status dashboard was removed; the
> control-plane SPA (D16) is now the only browser console — see
> the removal plan. The phased
> console tasks below are historical.

**Project name:** `aifudogs`
**Status:** Design record — the as-built state is tracked in [`architecture.md`](architecture.md), and a divergence is marked where it is known.
**Date:** 2026-11-10
**Scope:** Product features + system architecture. No implementation in this document.

---

## Document map

This document is the strategy and design record. The as-built package graph
and request path are in [`architecture.md`](architecture.md); the HTTP surface
is in [`api-reference.md`](api-reference.md), and the operator guide is
[`using-the-cli-and-test-client.md`](using-the-cli-and-test-client.md).

---

## Table of Contents

1. [Background & Prior Research](#1-background--prior-research)
2. [Strategy & Positioning](#2-strategy--positioning)
3. [Goals, Non-Goals, Personas](#3-goals-non-goals-personas)
4. [Product Feature Map](#4-product-feature-map)
5. [System Architecture](#5-system-architecture)
6. [Plugin Architecture — Cordis](#6-plugin-architecture--cordis)
7. [Request Lifecycle & Performance Budget](#7-request-lifecycle--performance-budget)
8. [Node.js Data-Plane Engineering Constraints](#8-nodejs-data-plane-engineering-constraints)
9. [Data Model](#9-data-model)
10. [API Surface](#10-api-surface)
11. [Security Model](#11-security-model)
12. [Observability](#12-observability)
13. [Packaging: OSS Core vs Enterprise Tier](#13-packaging-oss-core-vs-enterprise-tier)
14. [Delivery Roadmap](#14-delivery-roadmap)
15. [Risks](#15-risks)
16. [Open Questions](#16-open-questions)
17. [Appendix A — Compliance Mapping](#appendix-a--compliance-mapping)
18. [Appendix B — Research Sources](#appendix-b--research-sources)

---

## 1. Background & Prior Research

This design synthesizes four bodies of research:

| Source | Contribution |
|---|---|
| An internal market and product-landscape survey (2026) | Enterprise LLM gateway market analysis: demand drivers, market sizing, product landscape (commercial + OSS), six new-product opportunities, six-layer reference architecture |
| An internal gateway architecture survey (2026) | Gateway/proxy architecture survey (NGINX/Kong/APISIX/Envoy/Traefik), abstracted plugin-design best practices, LLM-specific gateway design constraints, four-plane / two-tier reference architecture |
| OSS component reuse analysis | Per-layer survey of adoptable open source, with licences, maturity, and build-vs-adopt verdicts |
| Cordis plugin architecture research | Grounded source analysis of Cordis, its use in `deepseek-harness` at ~380-package scale, and the industry extension-model survey |

### 1.1 The project is a new repository

The gateway is **a standalone git project** with its own Apache-2.0 licence boundary, NOTICE, SBOM, and release train — not a set of packages inside `deepseek-harness`. The reasons, the repository layout, and the mechanism for reusing harness code and the Cordis framework — by npm import, by vendored source with a patch log, and how each survives a future upstream rebase — are in the repository and reuse strategy.

### 1.2 Key findings carried into this design

**Market.** The LLM gateway market is growing fast (platform segment ~$4.2B in 2026 growing ~27% CAGR; the narrower gateway segment ~47% CAGR), but the vendor landscape is consolidating hard — Portkey acquired by Palo Alto Networks ($140M, closed May 2026, now Prisma AIRS AI Gateway), Helicone by Mintlify, TensorZero archived, Pydantic AI Gateway folded into Logfire, Envoy AI Gateway renamed Agent Router and left CNCF. Gartner: by 2028, 70% of teams building multimodel applications will use AI gateways, up from 25% in 2025. The segment is forecast $251M (2026) → $429M (2027), +70.9%.

**Architectural.** LLM gateways are not general-purpose proxies with an AI plugin bolted on. Three properties invalidate inherited API-gateway assumptions:

1. **Streaming fidelity vs. inspection depth** — you cannot redact PII or count tokens in a stream you refuse to look at, but buffering a stream is a correctness failure, not a performance regression.
2. **Token-based metering** — request-count rate limiting is effectively meaningless when one request can consume 1000× another's capacity.
3. **Per-request cost variance** — orders of magnitude, driven by provider-side cache classes billed at different multipliers.

**Plugin design.** The abstracted best practice from NGINX/Envoy/Kong/APISIX/Traefik: immutable thin core owning lifecycle and phase order; stateless plugins; narrow schema-validated contract; declarative ordering; execution model matched to the latency/isolation trade-off; observability as a first-class plugin requirement. **The Cordis research shows that the industry has not converged on a single answer** — Bifrost deprecated Wasm, Portkey moved to bundled plugins + webhooks, Kong moved to declarative AI Policies — and that the dominant pattern is *declarative configuration plus a narrow, well-bounded out-of-process extension point*.

---

## 2. Strategy & Positioning

### 2.1 Where the moat is

Routing itself is a commodity — the OpenAI-compatible protocol is the de facto standard, and OpenRouter/LiteLLM/Portkey all ship it. Competing on "more models" or "faster routing" is a losing position.

The defensible positions, in order of strength:

1. **A turnkey compliance package.** The research found explicitly that *no vendor ships one*. Chinese gateways (Alibaba, Baidu, Volcano, Higress) each ship *building blocks* — moderation, watermark params, audit APIs — but every one has documented gaps in end-to-end labeling, evidence packaging, and demonstrable immutability. A blue ocean, especially for regulated verticals (finance, healthcare, government).
2. **Billing correctness + departmental chargeback.** Most gateways still do naive `input + output` costing. Getting provider cache-class semantics right — and *shared-cost allocation* right — is unglamorous, high-value, and unsolved. FOCUS v1.4 (June 2026) just added the standard columns for it.
3. **Token efficiency.** The fastest-rising category: prompt compression, prefix-cache affinity, semantic cache.

### 2.2 Product posture (decided)

**Open-source core + commercial enterprise tier.**

| Layer | Licence | Rationale |
|---|---|---|
| Data plane (proxy, routing, plugin SDK, stream core) | Apache-2.0 | Drives adoption; the plugin SDK is the ecosystem moat |
| Control plane (multi-tenant SaaS, FinOps, compliance) | Commercial | Where the value the OSS core cannot capture lives — compliance evidence, chargeback, SLAs |

Bus-factor note: prospective buyers treat project maintenance status as a first-order selection criterion. A commercial entity behind the OSS core is itself a mitigation.

### 2.3 Target segments

| Segment | Primary need | Feature weight |
|---|---|---|
| Regulated enterprise (finance/health/gov) | Compliance, audit, data residency, on-prem | P2 (compliance), P1 (auth), P4 (self-hosted) |
| Multi-team product org | Cost attribution, budget enforcement | P1 (billing), P0 (routing) |
| Platform/AI-infra team | Governance, model lifecycle, extension | P0 (routing), P5 (plugin/MCP) |
| Agents & coding tools | Token efficiency, rate limits, streaming | P0, P3 (cache/compression) |

### 2.4 General architecture principles

These are the constraints every layer and every deployment is checked against. They are not aspirations; each one has a concrete consequence and a component that owns it.

| # | Principle | Consequence | Owner |
|---|---|---|---|
| **AP1** | **The gateway must be horizontally scalable behind a standard L7 load balancer, and must remain correct regardless of which instance serves a given request.** | The data plane is stateless — budgets, counters, caches and usage records live in Redis/Postgres. **Sticky sessions are therefore unnecessary**: no affinity, no cookie, no `ip_hash`. The edge tier is replaceable infrastructure (NGINX, HAProxy, Envoy, a cloud LB, or a Gateway API implementation); the gateway never depends on which one it is. | Edge & load balancing |
| **AP2** | **Streaming fidelity is a correctness property, not a performance one.** | Buffering a stream is a correctness failure, not a slow path. Every layer between the client and the provider — the gateway, the LB, the CDN — must pass bytes through unmodified. The edge tier gets `proxy_buffering off`, a connection-count-based routing method, and a raised read timeout, and the gateway emits `X-Accel-Buffering: no` so the requirement travels with the response. | Edge & load balancing; provider proxy & routing |
| **AP3** | **The usage the provider reports is the billing truth.** | Self-counting tokens is for pre-flight *estimation* only. Every cost figure traces back to a provider usage block, normalized by token class, priced by an effective-dated rate card, and stamped with the rate-card version so it is recomputable. | Billing & chargeback |
| **AP4** | **Reused open-source code keeps its origin.** | Every reused component is declared in the NOTICE manifest with its origin URL, licence and version. Vendored code keeps its own licence text and headers. Copyright notices are never stripped and vendored git history is never squashed. | §13.4 |
| **AP5** | **The project's licence boundary is Apache-2.0.** | Permissive enough for enterprise adoption, with an explicit patent grant, and compatible with the inbound MIT/BSD/Apache-2.0/Cordis/licence set. Every dependency must be on the allowlist; AGPL, SSPL, Unlicense and BSL are excluded. | §13.5 |
| **AP6** | **No gateway module may import the plugin runtime directly.** | All access to the composition runtime goes through the adapter/SDK boundary. A runtime upgrade touches one package. | Plugin runtime |
| **AP7** | **The core is a thin, immutable skeleton; capability is a plugin.** | Every cross-cutting behaviour — auth, budget, routing, cache, compression, DLP, audit — is a plugin with a declared phase, a declared failure policy, and a reversible registration. | Plugin runtime |
| **AP8** | **Degrade visibly, never silently.** | Every failure path records *that* it degraded: `degraded` flags on decisions, `fail-open`/`fail-closed` counters, a `plugin_error` metric. A silently unprotected session is worse than a loudly failed one. | Content safety & audit; plugin runtime |

---

## 3. Goals, Non-Goals, Personas

### 3.1 Goals

| ID | Goal | Success measure |
|---|---|---|
| G1 | Single OpenAI-compatible entry point for all model access; zero provider credentials in application code | 100% of org traffic through the gateway |
| G2 | Per-department cost visibility and enforceable budgets, correct to the token-class | Chargeback reconciles to provider invoice within 0.5% |
| G3 | Enterprise-grade identity: SSO/SCIM, delegated admins, per-principal policy | 100% of human users federated; no shared keys in app code |
| G4 | Full four-layer caching + compression to cut spend | Measurable cost-per-task reduction per tenant |
| G5 | Dual-direction content governance with tamper-evident audit | ≥95% correct refusal on the CN category test set; audit chain independently verifiable |
| G6 | Extensible without a fork: plugins, provider adapters, policy packs | A new provider adapter is a third-party PR; a new compliance regime is a config artifact |

### 3.2 Non-goals (v1)

- Not a general-purpose API gateway for non-LLM traffic.
- Not a model-serving engine. Tier 2 *routes to* vLLM/SGLang; it does not replace them.
- Not an agent runtime. It governs agent traffic; it does not host agents.
- Not a general-purpose observability product. Emits OTel; does not replace your collector.
- No Wasm plugin tier in v1 — see §6.5 for the corrected reasoning.
- No GPU cluster lifecycle management (Kubeflow/Volcano) — Tier 2 routes to already-managed endpoints.
- Not a re-implementation of the monorepo's provider abstraction, token meter, compaction, storage, or jobs. **The gateway is a new repository (`aifudogs`) of packages that build on top of them, by npm import and by vendoring.**

### 3.3 Personas

| Persona | Needs | Primary surfaces |
|---|---|---|
| Platform engineer | Deploy, scale, extend, debug | OSS data plane, plugin SDK, OTel |
| Security/compliance officer | Policy, evidence, audit, residency | Control plane, policy packs, audit exports |
| Finance / FinOps | Chargeback, budgets, variance | Statements, FOCUS export, alerts |
| Team lead / budget owner | Where is my spend going; can I raise my limit | Dashboard, quota self-service |
| Application developer | Stable API, good errors, fast iteration | OpenAI-compatible API, SDKs, docs |
| Auditor | Reproducible evidence | Hash-chained audit ledger, filing evidence pack |

---

## 4. Product Feature Map

### 4.1 Ten pillars

| # | Pillar | Core capabilities | Tier | Deep design |
|---|---|---|---|---|
| 1 | **Unified Model Access** | OpenAI-compatible API + native passthrough. Provider adapters, model registry, aliases, versions, snapshots, tiers. | OSS | Provider proxy & routing |
| 2 | **Routing & Resilience** | Weighted/priority routing, tier-based routing, fallback with error-class discrimination, canary & weighted migration, circuit breakers, batch/async queues, region pinning. | OSS | Provider proxy & routing |
| 3 | **Identity & Access** | OIDC/SSO, SCIM, service accounts, virtual keys, workload identity, RBAC + ABAC, IP allowlists, key rotation, delegated admins. | Ent | Identity & access |
| 4 | **Quota & Budget** | Hierarchical limits, token-based RPM/TPM, spend caps, soft alerts vs hard blocks, temporary bumps, reserve-then-reconcile. | Ent | Billing & chargeback |
| 5 | **Billing & FinOps** | Token-class cost engine, effective-dated price catalog, chargeback, allocation policies, FOCUS export, invoice reconciliation. | Ent | Billing & chargeback |
| 6 | **Cache & Cost Optimization** | L0–L3 caching, prompt compression, prefix-discipline linting, cache economics advisor. | OSS (L0/L1) / Ent (L2/L3) | Cache; compression |
| 7 | **Content Safety & DLP** | Dual-direction, three-tier moderation, streaming inspection with abort, PII redaction, injection defence, labelling. | Ent | Content safety & audit |
| 8 | **Audit & Compliance** | Tamper-evident hash-chained ledger, WORM storage, real-name linkage, retention policies, SIEM export, filing evidence packs. | Ent | Content safety & audit |
| 9 | **Observability** | OTel GenAI semantic conventions, TTFT/ITL percentiles, cache hit rate, fallback rate, moderation latency, cost dashboards. | OSS (OTel) / Ent (UI) | §12 |
| 10 | **Admin & Developer Experience** | `aifudogs` CLI (serve / admin / doctor / config / keys / vendor), browser console (the control-plane SPA, D16), admin views, key self-service, governed chat portal, plugin SDK + registry, OpenAPI + SDKs, request replay. | OSS (CLI) / Ent (console) | CLI & console; web admin console |

### 4.2 Requirement traceability

| Requirement from the brief | Pillar | Deep design |
|---|---|---|
| Proxy to various LLM models | 1, 2 | Provider proxy & routing |
| Billing by departments/teams | 5 | Billing & chargeback |
| Auth for different users | 3 | Identity & access |
| Support K/V cache | 6 | Cache — L0/L1/L2/L3 |
| Compression | 6 | Compression — C1–C4 |
| Outbound content censorship and/or auditing | 7, 8 | Content safety & audit |

### 4.3 Feature priority

```
P0 (must ship to be usable)     P1 (must ship to be sellable)     P2 (differentiator)        P3 (efficiency)
─────────────────────────       ─────────────────────────────     ────────────────────       ─────────────────
Unified proxy + adapters        Multi-tenant control plane        Compliance engine           Cache L2/L3
Model registry + tiers          SSO/SCIM + RBAC                    DLP + moderation             Compression
Virtual keys                    Budget/quota hierarchy             Tamper-evident audit        Prefix linter
Usage ledger (token-class)      Chargeback + FOCUS                Labeling + watermark        Cache economics
Cordis plugin runtime           Admin console                     Review + appeals            Canary/A-B
Streaming passthrough           Cost dashboard                    Policy packs (CN + Global)  MCP gateway
```

---

## 5. System Architecture

### 5.1 Four planes, two data-path tiers

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  EDGE TIER  —  replaceable L7 load balancer (NGINX / HAProxy / Envoy / cloud) │
│                                                                              │
│  TLS termination · least_conn routing · health checks · graceful drain       │
│  proxy_buffering off · raised read timeout · X-Accel-Buffering: no            │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │
                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  CONTROL PLANE  —  SaaS, multi-tenant, HA                                    │
│                                                                              │
│  Admin Console │ Identity (OIDC/SSO/SCIM) │ Org·Dept·Team·Cost Centers     │
│  Policy Packs (CN | Global) │ Price Catalog │ Budget Engine │ Plugin Reg.   │
│  Routing Config │ Compliance Templates │ Billing & Chargeback Engine         │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │
                │   Signed, versioned policy bundles (xDS-style incremental push)
                │◄───────────────  control-plane-issued data-plane config
                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  DATA PLANE — TIER 1:  Edge Gateway  (customer VPC / on-prem)                │
│                                                                              │
│  Cordis runtime:                                                            │
│  [Request] → [Auth] → [Authorize] → [Egress Guard/DLP]                       │
│            → [Budget] → [Compress] → [Cache L0/L1] → [Route]                 │
│            → [Upstream] → [Stream Inspector] → [Complete] → [Audit Emit]     │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │  (self-hosted inference only)
                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  DATA PLANE — TIER 2:  Model-Serving Gateway  (optional)                    │
│                                                                              │
│  Model Registry Sync │ Prefix / KV Indexer │ Affinity Router                │
│  vLLM (Automatic Prefix Caching) · SGLang (RadixAttention)                  │
│  Disaggregated Prefill / Decode awareness                                   │
└──────────────────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────────────────┐
│  ASYNC PLANE  —  Observability + FinOps + Audit Ledger  (never on hot path)  │
│                                                                              │
│  OTel Collector │ Usage Ledger (append-only) │ Aggregates │ Chargeback      │
│  Tamper-Evident Audit Chain │ WORM Object Store │ SIEM Fan-out              │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Why two data-path tiers.** Separating *external access governance* (Tier 1) from *model-serving internals* (Tier 2) lets platform teams rotate vLLM replicas, change prefill/decode topology, or upgrade model snapshots without touching the customer-facing gateway. Tier 2 collapses to a logical routing layer for cloud-only deployments.

**Why four planes.** The asynchronous plane is deliberately off the request path. Audit writes, cost aggregation, and chargeback closes are the classic source of gateway latency and availability coupling; isolating them means a slow audit store cannot degrade TTFT, and a billing backfill does not need a data-plane restart.

### 5.2 The relationship to `deepseek-harness`

**The gateway is a separate repository — `aifudogs` — that reuses the harness's code by import and by vendoring, not a set of packages inside the harness monorepo.** This is the single most consequential decision in the plan, because it converts a large fraction of "build it" into "compose it" while keeping the two products' licence boundaries, release trains, and security postures independent. The reuse mechanism (T1 npm import / T2 vendored source / T3 rejected) is in the repository and reuse strategy.

| Existing package | Reused for |
|---|---|
| `@deepseek-ai/cordis` (vendored) | Tier 1 composition runtime — §6 |
| `dsh-host-webserver` | HTTP substrate: `register({kind, path, handler}) → disposer`, exact/prefix routes, gzip that already excludes `text/event-stream` |
| `dsh-llm` | `LlmAdapter` ABC, the `llm/stream` waterfall seam, `StreamChunk`, `TokenUsage` |
| `dsh-llm-pi-ai` | 45+ providers behind three protocol adapters (`openai-completions`, `openai-responses`, `anthropic-messages`) — **not in this repository's dependency closure** (D3, corrected 2026-11-12); the shipped route is local-first through one OpenAI-compatible adapter |
| `dsh-llm-retry` | Branded retry policy, `RateLimitError` semantics |
| `dsh-token-meter` | Token measurement, `route-pricing.ts` (`priceSurface`), usage projections |
| `dsh-compaction*` | Context compaction — compression type C2 already exists |
| `dsh-credentials*` | Credential resolution and secret references |
| `dsh-storage*` | Storage abstraction; `storage-sqlite` is the OSS single-binary backend |
| `dsh-otel` | OTel export (the package is `dsh-otel` — there is no `dsh-telemetry-otel`) |
| `dsh-jobs*` | Job queue abstraction for the async plane |
| `dsh-scope` | `ScopedLayers` — the scope-shadowing primitive |
| `dsh-api-remote-access` | `ctx.remoteAccess.decide()` — deny-by-default access control |
| `dsh-api-gateway` | `callResources()` — resource resolution before any lookup |
| `dsh-mcp-*` | MCP client/manager/resources — the P5 tool-governance surface |
| `dsh-host-plugin-inventory` | Plugin inventory for the compliance evidence pack |
| `dsh-tool-call-timeout-policy`, `dsh-repeat-tool-reminder` (the `packages/guard/*` group) | Guard-style policy precedents — the group is `guard`, the package names are not `dsh-guard/*` |

**As built, only three of these are in the dependency closure:** `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-host-webserver` and `@deepseek-ai/dsh-scope`, plus the vendored Cordis tree. The rest are design reuse candidates — `dsh-storage`, `dsh-compaction`, `dsh-token-meter`, `dsh-otel`, `dsh-credentials`, `dsh-jobs`, `dsh-api-*`, `dsh-mcp-*`, `dsh-llm-retry` and `dsh-llm-pi-ai` are **not** dependencies, and the capability each was to supply is either built in-tree or absent (§13.1, §12.2).

**What this changes about the plan.** `accounting`'s token-class model already exists (`TokenUsage` carries `cacheReadTokens` and `cacheWriteTokens`). `compression`'s C2 already exists (`dsh-compaction`). The `provider` package's coverage was expected from pi-ai's 45+ providers, but pi-ai is **not in this repository's closure** (D3, corrected 2026-11-12): the shipped adapter is chat-only and local-first. The build effort concentrates where the research said it would — **in the middle**: token-class *interpretation*, chargeback allocation, compliance packs, the streaming inspector, and the plugin contract.

### 5.3 Control plane ↔ data plane contract

| Property | Decision |
|---|---|
| Transport | HTTPS pull of a signed `GatewayConfigBundle` (one JSON envelope). The designed long-lived gRPC / HTTP/2 bidirectional stream is **not built** |
| Granularity | The data plane pulls a **signed policy bundle** scoped to its tenant/region/role; delta push is designed but not built |
| Versioning | Monotonic bundle version + etag; the data plane reports the version it is serving |
| Drift handling | The data plane reports its active version; the control plane detects and corrects drift |
| Degraded mode | The data plane serves on the last-known-good bundle when the control plane is unreachable |
| Fail-open vs fail-closed | Per-tenant setting (default: fail-open for routing/policy, fail-closed for auth and budget) |
| Generation semantics | A bundle is published **only when the whole generation is valid**. A partially-valid generation is never observable. Reuses `LlmRuntime.registerAdapter(...).replace(providers)` for the atomic route swap. |
| Secret material | Provider credentials resolve to a secret-store reference; the data plane dereferences via the secret store using a workload identity |

### 5.4 Reused OSS components

The full survey is in the reuse analysis. Summary of the adopt-vs-build verdicts:

| Layer | Coverage | Adopted | Built |
|---|---|---|---|
| Provider adapters | ~80% | `dsh-llm`'s `LlmAdapter` (`pi-ai` itself is not in the closure — D3) | Gateway-specific policy layer |
| Streaming / SSE | ~70% | `eventsource-parser` (reference + fallback), `better-sse` (outbound), `partial-json-parser-js` | Hand-written Buffer scanner (hot path) |
| Tokenization | ~75% | `gpt-tokenizer`, `@lenml/tokenizers`, `js-tiktoken` | Nothing — but **never** used for billing |
| HTTP | ~90% | `undici` (incl. `ProxyAgent`, `proxy-agent-negotiate` for Kerberos) | Nothing |
| Identity | ~90% OIDC / in-house SCIM | `jose`, `openid-client`, `node-saml`/`samlify` | Principal chain, the in-house SCIM server and PATCH (D20) |
| Authorization | ~85% | `casbin` v5.51.1 (an adapter only), `@cedar-policy/cedar-wasm` (Enterprise option) | The **default in-house evaluator** and the ABAC rule set (D17) |
| Pricing | ~85% | `@pydantic/genai-prices` (JS package, dated history) | SKU abstraction, multiplier composition, rate-card versioning |
| FinOps export | ~40% | FOCUS v1.4 schema | Exporter + allocation algorithms |
| Audit | ~60% | `@pametan/audit-log`, canonical-JSON hashing, Sigstore | Ledger, checkpointing, verification service |
| **Content safety** | **~25%** | `openredaction` (570+ PII patterns), DeBERTa v2 via ONNX, NeMo Guardrails (sidecar), Azure AI Content Safety | **The tiering engine, policy modes, abort semantics, compliance packs** |
| Semantic cache | ~70% | `pgvector` + `pgvector-node` | Cache policy + safety semantics |
| Compression | ~60% | `@atjsh/llmlingua-2`, `dsh-compaction*` | Extractive stage 1, safety-aware stage 4 |
| Plugin runtime | ~70% | **Cordis** (Tier 1), Extism (Tier 3, later) | Phase layer, failure policy, request scope, Tier 2 contract |
| Queues | ~90% | `dsh-jobs`, `bullmq` | — |
| Observability | ~80% | `dsh-otel`, OTel JS, OpenInference JS | GenAI span emission |
| Admin console | ~50% | Backstage as a *model* (not a dependency); shadcn/ui | The console itself |
| **Edge / load balancer** | **~95%** | **NGINX OSS** (BSD-2), **NGINX Gateway Fabric** (Apache-2.0), HAProxy (MIT), Envoy (Apache-2.0), Kubernetes Gateway API (Apache-2.0) | The reference config, the Kubernetes manifests, the streaming probe |
| Local inference | ~80% | **oMLX** (Apache-2.0), Ollama (MIT), vLLM/SGLang (Apache-2.0), llm-d (Apache-2.0) | The provider route, the prefix-affinity scorer |
| **Licence audit** | — | Every dependency on an Apache-2.0-compatible allowlist | The NOTICE manifest, the allowlist gate, the SBOM |

**The "Adopted" column is the research verdict, not the shipped dependency closure.** The shipped external dependencies are `casbin`, `eventsource-parser`, `gpt-tokenizer`, `hash-wasm`, `ioredis`, `jose`, `openid-client`, `@pydantic/genai-prices`, `js-yaml`, `fflate`, plus the console's React/exceljs/pdfkit stack; `better-sse`, `partial-json-parser-js`, `@lenml/tokenizers`, `js-tiktoken`, `undici`, `node-saml`/`samlify`, `@cedar-policy/cedar-wasm`, `openredaction`, the ONNX models, `pgvector`, `@atjsh/llmlingua-2` and `bullmq` are not dependencies. Rows naming them describe the target, not the build.

**Licence discipline.** AGPL/SSPL/BSL projects (theopenco, croits/llm-gateway, Permify, NocoBase, Directus) are reference-only — see the licence register. `scim-patch`/`scimgateway` were **removed by D20**: SCIM is fully in-house, so neither the Unlicense dependency nor its CVE history is in the closure. CI enforces: licence allowlist, `osv-scanner`, SBOM per release.

### 5.5 Component inventory

> **Repository and packaging.** The component list above maps onto the package layout of the repository and reuse strategy, which also decides which components are consumed by npm import and which are vendored as source.

| Component | Deployment | Tech | Responsibility |
|---|---|---|---|
| Edge / load balancer | Customer VPC / on-prem | NGINX OSS, NGINX Gateway Fabric, HAProxy, Envoy, or a cloud LB | TLS termination, connection routing, health checks, drain, streaming-safe proxy config. **Replaceable — the gateway does not depend on it.** |
| Gateway data plane | Customer VPC / on-prem | Node.js (TypeScript) | L7 proxy, streaming, routing, inline policy, usage normalization |
| Policy distribution service | SaaS | Node.js | Bundle assembly, signing, delta push, version tracking |
| Identity service | SaaS | Node.js (in-house SCIM, D20) | OIDC, SCIM, claims→principal chain mapping |
| Org & policy service | SaaS | Node.js + Postgres | Org tree, roles, bindings, quotas, budgets, policy authoring |
| Price catalog service | SaaS | Node.js + Postgres + `genai-prices` | Effective-dated SKUs, rate cards, overrides |
| Usage ledger | SaaS | Postgres (partitioned) + columnar | Append-only usage records, aggregation, chargeback closes |
| Budget engine | SaaS + Redis | Node.js + Redis | Hierarchical limit evaluation, reservations, alerts |
| Audit service | SaaS | Node.js + WORM store | Hash chaining, checkpoint signing, retention, SIEM fan-out |
| Plugin registry | SaaS | Node.js + Postgres | Schema validation, signing, version lifecycle, canary |
| KV indexer | Self-hosted cluster | Go (llm-d-style) | Prefix-hash → replica map, KV events |
| Affinity router | Self-hosted cluster | Node.js or Go | Prefix-overlap + load scoring |
| Observability | Customer or SaaS | OTel Collector + Prometheus/Grafana/Loki | Traces, metrics, logs |

---

## 6. Plugin Architecture — Cordis

### 6.1 The verdict

> **Adopt Cordis as the first architecture principle — for the internal, first-party policy composition layer — and explicitly reject it as the third-party extension boundary.**

Two failure modes to avoid:

- ❌ *"Our gateway is Cordis."* — This would make the entire trust surface a single in-process namespace, make third-party plugins impossible, and inherit an API the upstream declares unstable.
- ❌ *"Our gateway has no plugin architecture."* — This discards a genuinely good solution to the hardest part of the problem (reversible, dependency-reactive policy composition).

### 6.2 Why Cordis is the right internal runtime

Cordis (MIT, ~9.8k stars) is **already vendored in the harness monorepo** with 27 documented local patches (V1–V27), proven across ~380 packages, 133 `Service` subclasses and ~113 declared events.

Its `ctx.effect()` primitive — every registration carries its inverse, teardown unwinds in reverse order — is the formalization of *temporal composability* (arXiv:2608.25512, PKU + DeepSeek-AI). It is exactly what this design's "stateless plugins" and "hot reload" requirements ask for, and **no shipping gateway's plugin API provides it**.

The gap analysis: Cordis covers roughly **8 of 26** gateway requirements natively, ~6 partially, leaving ~12 to build. The 8 it covers are the *architecturally expensive* ones (lifecycle, reversibility, dependency reactivity, typed seams, schema validation, hot reload). The 12 it misses are mechanical once the seams exist.

### 6.3 Three tiers

| Tier | Mechanism | Use | Status |
|---|---|---|---|
| **1 — internal composition** | **Cordis**, in-process | First-party trusted plugins: auth, quota, routing, cache, compression, DLP, audit, OTel, provider adapters | **Adopted** |
| **2 — public plugin API** | Out-of-process **gRPC**, go-plugin-shaped lifecycle, `ext_proc`-shaped request contract | Third-party: customer guardrails, DLP vendors, audit/SIEM forwarders. Language-agnostic, full process isolation, **bounded request/response view** | **Adopted** |
| **3 — Wasm** | Component Model via `jco` over Node's native `WebAssembly` | Optional, later. A *projection* of the Tier 2 contract. **Only viable if the contract is two-way** | Deferred |

**Tier 2 is the public API. Tier 1 is internal.** A third-party plugin author writes against Tier 2's contract, never against Cordis.

**The moat is Tier 2's contract**, not the runtime: a narrow, versioned, sandboxed, language-agnostic plugin API with declarative ordering, explicit failure policy, and a bounded request view.

**Two hard constraints on the Tier 2 contract:**

1. **`onChunk` cannot cross a Tier 2 or Tier 3 boundary.** Per-chunk inspection is a *performance* constraint, not a security one — it breaks the backpressure invariant and the p99 budget. It will surface as a p99 incident, not a CVE. **Per-chunk inspection must stay in-process.** The Tier 2 contract therefore exposes request/response-level interception, and a Tier 2 plugin that needs per-chunk inspection is redirected to the in-process Tier 1 API.
2. **The boundary must be narrow, typed, and fuzzed.** Every 2026 sandbox escape studied was in the *marshalling glue*, not the sandbox primitive — `isolated-vv`'s V8 isolate boundary held while a type confusion in `ExternalCopy` broke the host; workerd's isolate boundary held while five memory-corruption bugs in its JavaScript Glue layer did the same. **The host↔guest marshalling code is the security boundary.** Anything the gateway writes that moves data across a tier boundary is security-critical code.

**MCP is a tool contract, not a middleware contract — keep the surfaces separate.** MCP models *tools* (discrete, schema'd, model-invoked). It has no "transform every request body," no "inspect every chunk," no "fail closed," and its trust model assumes the *server* is untrusted, whereas a middleware plugin is more trusted than the provider. But the July 2026 revision made MCP **stateless**, which is exactly what a horizontally-scaled Node data plane needs, and the `Mcp-Method` / `Mcp-Name` / `Mcp-Param-*` headers give body-parse-free routing and tenant extraction. Use MCP for the P5 tool surface; use the Tier 2 contract for middleware.

### 6.4 The eight required adaptations

| # | Addition | Effort |
|---|---|---|
| **A1** | **Phase/priority ordering layer.** Wrap `ctx.on`/`ctx.waterfall` with a declared `phase` + `priority`. **Ship a published canonical default order** — the config lists plugin *instances*, not order. | M |
| **A2** | **Per-plugin failure policy.** `fail-open` / `fail-closed` / `skip`, declared per plugin, with a per-route override, a counter, and per-phase latency in access logs. | M |
| **A3** | **Request-scoped context.** A `RequestScope` carrying the principal chain, budget reservation, and cache namespace, with a request lifetime. | **L** |
| **A4** | **Durable-state boundary.** Counters, budgets, buckets, and usage records behind an injected service interface. | M |
| **A5** | **Stream-chunk hook.** A waterfall over an async iterable of canonical chunks. **In-process only** — it cannot cross a Wasm or RPC boundary. | M |
| **A6** | **Config generation semantics.** Versioned, signed bundles; publish only when the whole generation is ready. | M |
| **A7** | **`emit` starvation guard.** Cordis's `emit` uses `Array.map` — one synchronous throw starves later listeners. | S |
| **A8** | **Vendor pin + patch discipline.** Vendor as the harness does, with a numbered patch log. | S |

**A1 — ordering must be a published canonical default.** Envoy Gateway ships a 28-position default `filterOrder` with the router immovably last, so *"where does my plugin go?"* is answerable without reading every other plugin's config. OTel's pure list order only works because one party authors the whole list. Kong had to ship a filter-execution-ordering system as a product feature *after* ordering bugs. The gateway's phase table is that canonical order; the config lists plugin instances, never order numbers.

**A2 — the failure policy is the industry's largest unsolved governance gap, and it is cheap to solve.** Envoy's `failure_mode_allow` — with a per-route override, a `failure_mode_allowed` counter, and per-phase latency in access logs — is the only complete implementation found across ten surveyed systems. LiteLLM fails *open* on an unsupported guardrail mode, silently running realtime sessions unprotected. **No surveyed gateway exposes a per-plugin failure policy.** This is a genuine differentiator.

**A3 is the highest-risk item and must be prototyped first**, with only three consumers (auth, budget, cache-namespace) to validate the lifetime model. The safe default if a request-scoped Cordis context proves unworkable: keep the request scope **beside** the Cordis context as a plain object passed to hooks.

### 6.5 Why Wasm stays deferred

**Correction to an earlier reading of this design.** The original reasoning — "Bifrost deprecated Wasm because Wasm contracts are one-way" — was **an attribution error**. The constraint is real; the attribution is not:

> Bifrost's deprecation is documented verbatim as *"The WASM contract is one-way: the host calls into your exports and passes JSON, and your plugin returns JSON. There are no host functions to call back into."* But **WASI Component Model supports host imports as a first-class feature, and Extism supports host functions as a first-class feature.** The defect was Bifrost's *contract design*, not a WASM limitation. `jco` (Bytecode Alliance, Apache-2.0 + LLVM exception, v1.0.3) transpiles a Component Model component into a plain ES module over Node's native `WebAssembly` API — no native addon, no Wasmtime in the host — with host imports supplied as ordinary TypeScript.

**The correct reasons to defer:**

1. **The WASM contract shape is undecided, and the ABI is unfinalized.** WASI 1.0 / Component Model 1.0 final is *still unscheduled*. Shipping a Wasm tier on top of an unfinalized ABI is a commitment that cannot be made yet.
2. **The Wasm contract must be a *projection* of the Tier 2 contract**, so it should be built only after Tier 2's contract has proven stable.
3. **`onChunk` cannot cross a Wasm or RPC boundary.** This is a *performance* trap, not a security one — it breaks the backpressure invariant and the p99 budget. It will surface as a p99 incident, not a CVE. Any per-chunk inspection must stay in-process.

**Tier 3, if it ever lands, uses `jco` (not a native Wasm runtime in the host) and Extism-style host functions**, and it inherits Tier 2's contract shape.

### 6.6 Architectural rule

**No gateway module may import `cordis` directly.** All access goes through the adapter/SDK boundary. This keeps a Cordis upgrade to a single package, prevents Cordis types leaking past the boundary, and makes the "there is no privileged core" principle enforceable rather than aspirational.

---

## 7. Request Lifecycle & Performance Budget

### 7.1 Stage-by-stage

| # | Stage | Phase | Execution | Implementation | p50 budget |
|---|---|---|---|---|---|
| 1 | TLS termination + HTTP parse | — | — | `node:http`, `setNoDelay` | ~0.3 ms |
| 2 | Virtual key / JWT verification | `auth` | inline | `jose`, LRU key cache, `timingSafeEqual` | ~0.1 ms |
| 3 | Principal resolution | `auth` | inline | In-memory org tree, TTL 30 s | ~0.05 ms |
| 4 | Egress guard (DLP, injection, secrets) | `egressGuard` | inline regex + worker model | Hybrid | 0.5–30 ms |
| 5 | Quota + budget check + reserve | `budget` | inline + Redis | `ioredis` pipeline, Lua script | ~0.5 ms |
| 6 | Prompt compression (stage 1) | `compress` | inline | `@aifudogs/gateway-compression` | < 1 ms |
| 7 | Cache L1 lookup | `cacheLookup` | inline | In-process LRU + Redis | ~0.2 ms |
| 8 | Cache L2 semantic lookup | `cacheLookup` | out-of-process | pgvector | *off path* |
| 9 | Cache prefix hash + breakpoint placement | `cacheLookup` (plan) + the wire adapter | inline | `@aifudogs/gateway-cache` | ~0.3 ms |
| 10 | Route resolution | `route` | inline | In-memory registry | ~0.05 ms |
| 11 | Upstream dispatch + credential injection | `upstream` | inline | `undici` pooled agent | — |
| 12 | **Stream chunk inspection** | `streamChunk` | inline | Hand-written SSE state machine | **< 0.3 ms/chunk** |
| 13 | Usage reconcile | `complete` | inline | Parse `usage` chunk → canonical record | ~0.1 ms |
| 14 | Audit emit | `audit` | async (batched) | Batched append | off path |
| 15 | Usage ledger append | `complete` | async (batched) | Batched insert | off path |

The phase column is the shipped order (`packages/plugin/src/phase.ts`): the egress guard runs before `budget` so a blocked request reserves nothing, and compression runs before the cache lookup so the prefix identity sees the compressed bytes (D-C05-2). The p50 column is a target, not a measurement.

**Targets:**
- Added p50 overhead (excl. compression & model-based guardrails): **< 5 ms**
- Added p99 overhead (excl. those stages): **< 25 ms**
- Per-chunk inspection overhead: **< 0.3 ms**
- Streaming fidelity: first upstream byte relayed within **< 2 ms** of arrival

**Note on the Cordis Proxy.** `ReflectService.handler` is a Proxy trap on every `ctx.<key>` access. With ~10–20 service reads per request this is likely well inside budget, but it **must be measured**, not assumed. `ctx.reflect.get(name)` exists as a non-Proxy fast path.

### 7.2 Streaming correctness invariants

Non-negotiable, and asserted by the benchmark harness:

1. **No full-response buffering** on the streaming path. The gateway holds at most a bounded sliding window plus the current frame.
2. **Byte-order preservation.** Transformations must not corrupt multi-byte UTF-8 split across chunk boundaries.
3. **Terminal-frame semantics.** Every terminated stream ends with a well-formed terminal frame — including guardrail aborts, which use a synthetic error frame followed by the terminal frame.
4. **No mid-stream failover.** Once the first upstream byte is relayed, provider failover is impossible. Surface a clean error.
5. **Backpressure is honored.** A slow client stops the upstream read; no unbounded buffering.
6. **Usage accounting on abort.** A guardrail-aborted stream still reconciles whatever usage the provider reported.

---

## 8. Node.js Data-Plane Engineering Constraints

The data plane is **Node.js (TypeScript, ESM, Node ≥ 24.9)**. Deliberate, for ecosystem velocity and plugin authoring ergonomics — with a real performance cost that must be managed by discipline.

Reference points: an interpreted Python proxy measured ~15 ms/request overhead; a tuned Rust proxy ~0.05 ms. Node with a hand-written hot path targets **50–300 µs per chunk**.

| # | Rule | Rationale |
|---|---|---|
| R1 | **Hand-written SSE scanner.** Byte-level state machine over raw `Buffer`s. Never regex-split the stream. `JSON.parse` only on a complete frame's payload slice. | Regex + `JSON.parse` per chunk is the dominant cost in naive proxies. |
| R2 | **No `await` on non-I/O in the chunk path.** | An `await` on a resolved promise still yields to the microtask queue. |
| R3 | **Backpressure is mandatory.** `res.write()` returning `false` must `await once(res, 'drain')`. | The #1 cause of memory blowup on slow clients. |
| R4 | **Bounded buffers.** Non-streaming upstream bodies capped (default 32 MB); oversize rejected. | A hostile or malfunctioning upstream must not exhaust the worker. |
| R5 | **CPU isolation via `worker_threads`.** Tokenizer, embeddings, heavy regex, compression. | The event loop must never block more than ~1 ms. |
| R6 | **Optional native acceleration.** A small N-API module (Rust or C) for the SSE scanner + token counter, in `optionalDependencies`, with a pure-JS fallback of identical behaviour. | Closes the perf gap without leaving the ecosystem. CI runs both and compares output byte-for-byte. |
| R7 | **Provider usage blocks are authoritative for billing.** Never self-count to bill; self-tokenization is for pre-flight estimation only. | Self-counting will not match provider billing; the mismatch creates disputes. |
| R8 | **`socket.setNoDelay(true)`** on all sockets. | Nagle + SSE = unacceptable TTFT. |
| R9 | **Structured logging with async buffered writes.** One canonical `LogRecord`, one bounded queue per sink and a non-blocking `emit()`; access, alerts, plugin failures and lifecycle reach the console through the facade. No `console.log` on the hot path. | Synchronous stdout writes serialize the event loop; a dropped ordinary log is visible, but never blocks a response. Audit, billing and spans stay independent evidence pipelines. |
| R10 | **CI benchmark gate.** The build fails if per-chunk or p50 overhead regresses past budget. | Performance regressions must be caught by the pipeline, not production. |
| R11 | **Streaming responses carry `X-Accel-Buffering: no` and an SSE heartbeat during pauses.** | The requirement travels with the response, so a correctly-configured intermediary behaves correctly even if it was not configured for us. The heartbeat stops an idle stream from being killed by an intermediary's idle timeout. |

### 8.1 Benchmark corpus

Long-context single-shot prompts (1K–200K tokens) · multi-turn conversations with stable prefixes · tool-calling streams with fragmented JSON arguments · SSE frames split at hostile boundaries (mid-UTF-8, mid-JSON, mid-`data:` prefix) · aborted streams (client disconnect) · guardrail-triggered aborts (both directions).

Measured: added p50/p99 latency, per-chunk overhead (mean, p99), throughput, peak RSS, and **byte-exact equivalence** between the pure-JS and native scanners.

### 8.2 Clustering & lifecycle

`node:cluster` with small workers, or multiple Kubernetes replicas behind a service; no sticky sessions — the gateway is stateless, all state externalized. **Graceful drain:** stop accepting → `server.close()` → finish in-flight → hard-stop at 30 s. `UV_THREADPOOL_SIZE` tuned to worker count, with the tokenizer/embedding pool as a separate explicit pool rather than the shared libuv pool.

### 8.3 Honest security note

Node's `vm` module is **not a security sandbox** — it is an isolation mechanism with well-documented escapes, and Node's own documentation says so. The plugin tiering therefore does **not** offer `vm`. Untrusted third-party plugins must run out-of-process (Tier 2). This is stated explicitly in the plugin SDK documentation rather than papered over.

---

## 9. Data Model

### 9.1 Entity hierarchy

```
Organization ── Department ── Team ── Project ── Application ── VirtualKey
      │              │           │         │            │              │
      │              └───────────┴─────────┴────────────┴──── Principal (User | ServiceAccount)
      │                                    │
      │                                    ├── Budget / Quota / RateLimit (hierarchical, inherited)
      │                                    ├── CostCenter (billing dimension)
      │                                    └── PolicyBinding
      │
      ├── Provider ── ProviderCredential (secret-store reference)
      ├── Model ── ModelAlias ── Tier ── CapabilityDescriptor
      ├── Route ── RoutingPolicy ── FallbackPolicy
      ├── PriceCatalog (effective-dated) ── SKU ── RateCard ── RateCardVersion
      ├── UsageRecord (append-only, partitioned by day) ── ChargebackStatement ── AllocationPolicy
      ├── CompliancePack (CN | Global | custom) ── GuardrailRule ── DLPProfile ── LabelingPolicy
      ├── AuditEvent (hash-chained) ── RetentionPolicy ── Checkpoint
      ├── CacheNamespace ── CachePolicy ── CompressionProfile ── PrefixIndex
      └── Plugin ── PluginVersion (schema, signature, canary)
```

### 9.2 Store selection

| Store | Technology | Why |
|---|---|---|
| Control plane config | PostgreSQL | Transactional config, org tree, price catalog |
| Usage ledger | PostgreSQL partitioned by day + columnar export | Append-only, queryable, cheap to expire |
| Hot counters & budgets | Redis | Sub-ms quota checks, atomic reservations via Lua |
| Audit ledger | Append-only/WORM object store + rebuildable query index | Tamper evidence, long retention, high volume |
| Cache L1 | Redis + in-process LRU | Low latency, survives restarts |
| Cache L2 | pgvector (default) or a dedicated vector store at scale | Similarity search; pgvector avoids a new operational dependency early |
| KV index | Dedicated indexer service | Prefix → replica map, high write rate |
| Secrets | External secret store | Provider credentials never in the app DB or a policy bundle |
| Telemetry | OTel → Prometheus/Grafana + Loki | Vendor-neutral |
| OSS tier store | `node:sqlite` + JSONL | Single-binary distribution |

**Shipped deviation.** The single-binary build stores control-plane state in `node:sqlite` (`data/control.sqlite`) and appends the usage ledger to `data/usage.jsonl` (a `node:sqlite` ledger implementation ships too). `dsh-storage`/`storage-sqlite` are **not in the dependency closure**; the PostgreSQL and Redis rows describe the multi-instance SaaS target, not the shipped OSS store. §11.2 records the tenant-isolation consequence.

### 9.3 Separation of concerns

- **Never** store provider API keys in the application database — only a secret-store reference and the credential version.
- **Never** store prompt/response payloads in the usage ledger — only token counts, hashes, and cost. Payloads live in the audit ledger under the tenant's retention mode.
- The usage ledger and the audit ledger have different retention, access-control, and export paths. Merging them would either over-retain payloads or under-audit control changes.

---

## 10. API Surface

### 10.1 Data plane — client-facing

| Endpoint | Status | Notes |
|---|---|---|
| `POST /v1/chat/completions` | **Shipped** | Primary endpoint. Streaming and non-streaming. |
| `POST /v1/messages` | **Shipped** | Anthropic-native passthrough, preserving `cache_control`, thinking blocks, tool semantics. A model with no Anthropic-compatible endpoint answers `404`; a build composed without the passthrough answers `501`. |
| `POST /v1/responses` | Not built | OpenAI Responses API passthrough |
| `POST /v1/embeddings` | **Admitted, then refuses** | Admitted and authorized, then `400 invalid_request` (`details.code: "capability"`) on a chat-only model and `501 not_implemented` when the model declares `embedding` — the shipped route is chat-only |
| `POST /v1/rerank` | Not built | Where a provider supports it |
| `POST /v1/batches` | Not built | Asynchronous batch submission and retrieval |
| `GET /v1/models` | **Shipped** | The addresses this key may call, derived from the registry and policy |
| `GET /v1/models/{address}` | **Shipped** | One address, its provider, and the other form |

### 10.2 Request headers

| Header | Direction | Purpose | Status |
|---|---|---|---|
| `Authorization: Bearer sk-gw-...` | in | Virtual key or federated token | **Shipped** |
| `X-Request-Id` | in/out | Client correlation; the gateway honors an existing value and echoes it | **Shipped** |
| `X-Gateway-Cost-Center` | in | Explicit billing override (tag-based allocation) | **Dropped** (D27 — a key carries its budget tag) |
| `X-Gateway-Session-Id` | in | Groups a conversation; enables conversation-scoped caching | Deferred (needs L1/L2, P3) |
| `X-Gateway-Trace-Id` | in/out | W3C trace propagation | **Shipped** as `traceparent` |
| `X-Gateway-No-Cache` | in | Opt out of L1/L2 for a single request | Deferred (needs L1/L2, P3) |
| `X-Gateway-Policy-Version` | out | The policy bundle version applied | Deferred (follow-up) |

### 10.3 Response headers

| Header | Purpose | Status |
|---|---|---|
| `X-Gateway-Request-Id` | Gateway-side request id | **Shipped** |
| `X-Gateway-Model-Resolved` | The concrete model/snapshot that served the request | **Shipped** (R4) |
| `X-Gateway-Route-Reason` | Why this route was chosen | **Shipped** (R4) |
| `X-Gateway-Cache` | `hit` / `miss` / `bypass` / `off` | **Shipped** (L1; `off` names a disabled layer) |
| `X-Gateway-Cache-Plan` | L0 plan: `prefix`;`stable`;`bp`;`eligible` | **Shipped** (the `cache` package; `cache.exposePlanHeader: false` omits it) |
| `X-Gateway-Budget-Warning` | One per budget tag at its warn threshold: `scope=…; remaining=…; window=…` (repeated header) | **Shipped** (D28) |
| `X-Gateway-Cache-Tokens` | Cache read/write token counts observed | Deferred (P3) |
| `X-Gateway-Cost-USD` | Estimated cost (informational; the ledger is authoritative) | Deferred (the price is settled at `complete`, after the head) |
| `X-Gateway-Compression` | `tokensBefore:tokensAfter` | Not emitted; the usage row carries `compression` (the `compression` package, D-C05-8) |
| `X-Gateway-Fallback-Count` | Number of failover hops taken | **Shipped** (R4; attempts − 1, so `0` when the first candidate serves) |
| `X-Gateway-Trace-Id` | Trace correlation | **Shipped** as `traceparent` |

**Eight of the fifteen `X-Gateway-*` headers ship.** The table is the contract's
status record (R4, 2026-11-12; the two cache headers landed with the `cache` package's
observability pass); a deferred row is a P3/P5 follow-up, and a dropped
row is superseded by a decision.

### 10.4 Control plane

| Domain | Endpoints (as built, before the `/admin/api` mount prefix) |
|---|---|
| Org & hierarchy | `/admin/org/units`, `/admin/org/departments`, `/admin/org/teams`, `/admin/org/projects`, `/admin/org/applications`, `/admin/cost-centres` |
| Identity | `/admin/session`, `/admin/users`, `/admin/role-mappings`, `/admin/service-accounts/revoke`, `/admin/service-accounts/revocations`, `/admin/scim/Users`, `/admin/scim/Groups` |
| Keys | `/admin/keys`, `/admin/keys/{id}/rotate`, `/admin/keys/{id}/revoke` |
| Policies | `/admin/policy/abac`, `/admin/policy/bundle`, `/admin/policy/recompile` |
| Routing | `/admin/registry/virtual-models`, `/admin/registry/provider-models`, `/admin/registry/groups`, `/admin/registry/provider-health` |
| Budgets | `/admin/budgets/limits`, `/admin/budgets/rate-limits`, `/admin/budgets/tags`, `/admin/budgets/exceptions` |
| Price catalog | `/admin/price-catalog`, `/admin/price-catalog/draft`, `/admin/price-catalog/publish`, `/admin/price-sources` |
| Billing | `/admin/chargeback/statements`, `/admin/chargeback/statements/{id}/focus`, `/admin/chargeback/reconciliations`, `/admin/chargeback/close` |
| Compliance | `/admin/guardrail`, `/admin/egress`, `/admin/egress/{seq}` |
| Audit | `/admin/audit`, `/admin/audit/verify`, `/admin/audit/export` |
| Plugins | `/admin/catalog`; there is no plugin-registry route |

All management endpoints are authenticated, authorized per the RBAC/ABAC model, and produce audit events.

---

## 11. Security Model

| Threat | Control |
|---|---|
| Developer holds provider credentials | Credentials never leave the gateway; injected at dispatch |
| Provider key leakage via logs or bundles | Secret-store references in bundles, never material |
| Cross-tenant leakage via cache | Cache keys and namespaces are tenant-scoped by construction |
| Cross-tenant leakage via semantic cache | Same, plus PII screening before insertion and per-tenant opt-in |
| PII exfiltration to an external provider | Egress DLP with redaction/tokenization; residency pinning for classified traffic |
| Prompt injection to bypass policy | Layered defense (classifier + egress DLP + output inspection); the model is treated as an untrusted downstream |
| Guardrail bypass via stream chunking | Sliding-window inspector reconstructs patterns across chunk boundaries |
| Audit tampering | Hash-chained ledger + signed checkpoints + WORM storage + independent verification |
| Untrusted plugin code | Out-of-process Tier 2 only; signed artifacts; `vm` explicitly not offered |
| Token/credential replay | Virtual key hashing, `timingSafeEqual`, rotation with overlap, emergency revocation propagation |
| Budget evasion via multiple keys | Hierarchical budgets — a team's aggregate is capped regardless of key count |
| SSRF via a provider endpoint | Egress policy: private ranges and internal hostnames blocked by default, allowlist for trusted hosts, **DNS-resolution-time validation** of resolved addresses before connecting |
| Plugin supply-chain | Signed artifacts, default-deny installation with justification, full inventory with owner + removal plan |
| Cordis upstream instability | Vendored + pinned + numbered patch log; adapter boundary absorbs API changes |

### 11.1 Encryption

| Data | At rest | In transit |
|---|---|---|
| Provider credentials | Secret store, KMS-backed | mTLS to the secret store |
| Policy bundles | Encrypted + signed | mTLS to the control plane |
| Usage ledger | Encrypted | TLS |
| Audit ledger | Encrypted, WORM | TLS |
| Prompt/response payloads | Encrypted, tenant-scoped keys | TLS |

### 11.2 Tenant isolation

Data-plane instances are scoped to one tenant unless explicitly shared (OSS single-tenant deployment only). Every cache key, ledger partition, and audit event carries the tenant id. Cross-tenant admin access is a separate, explicitly audited capability.

**Tenant scoping is application-level, not Postgres row-level security.** Every store method requires a tenant scope and a query without one throws; the check lives in `control/src/store.ts` over the `sql.ts` dialect seam. Database RLS is **not** shipped, and that is a recorded deviation: SQLite has no RLS, and a Postgres `CREATE POLICY` would be a second, untested enforcement path. A Postgres policy may be added with the storage tier as *defence in depth over the same application-level invariant* — never as the replacement for it.

---

## 12. Observability

### 12.1 OpenTelemetry GenAI semantic conventions

The gateway emits OTel spans and metrics using the GenAI conventions, so the observability plane is not coupled to a proprietary format. Chat and embeddings attributes are stable; **agent and tool-orchestration conventions are still settling and treated as provisional.**

**Span attributes per request:** `gen_ai.system`, `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cached_tokens`, `gen_ai.request.temperature`, `gen_ai.request.max_tokens`, `gen_ai.response.finish_reasons`, plus gateway attributes (`gateway.route_reason`, `gateway.cache_hit`, `gateway.cost`, `gateway.tenant`, `gateway.org_unit` / `gateway.organization`, `gateway.policy_version`).

**Emit the gateway's own spans directly.** No instrumentation library can observe the route reason, the failover chain, the guardrail decisions, the cache layer, or the cost — the gateway is the system of record for the request lifecycle. Use OpenInference JS only for the provider-SDK layer underneath.

### 12.2 Metrics

The names below are the contract: `/metrics` emits exactly these families (plus
the `gateway_*` labels each row names), and the committed dashboards and alert
rules read them. `gateway_cost_usd` deliberately has no `_total` suffix — it is
the name a spend dashboard was written against, and renaming it is the drift the
metric-names gate exists to prevent.

| Metric | Type | Purpose |
|---|---|---|
| `gateway_conversations_total{route,outcome}` | counter | Chat requests that settled, by route and outcome |
| `gateway_requests_in_flight` | gauge | Data-plane requests the process is serving now |
| `gateway_request_duration_ms` | histogram | End-to-end latency |
| `gateway_ttft_ms` | histogram | Time to first token (streaming and buffered) |
| `gateway_itl_ms` | histogram | Inter-token latency |
| `gateway_latency_ms` | histogram | Gateway self time: phase handlers summed, excluding the `upstream` wait and per-delta `streamChunk` inspection |
| `upstream_latency_ms` | histogram | Upstream wait: dispatch to the last upstream chunk (includes generation) |
| `gateway_chunk_overhead_ms` | histogram | Per-chunk inspection cost |
| `gateway_phase_latency_ms` | histogram | Per-phase handler latency, by phase (outcome lives in the refusal/error counters and spans) |
| `gateway_tokens_total{class}` | counter | Tokens by class: input / output / cache_read / cache_write / reasoning |
| `gateway_cost_usd{tenant,team,model}` | counter | Spend |
| `gateway_cache_hits_total{layer}` | counter | Requests with a provider prompt-cache read (L0) |
| `gateway_cache_misses_total{layer}` | counter | Requests without one (L0) |
| `gateway_cache_l1_lookup_total{result}` | counter | Gateway response-cache lookups, by `hit` / `miss`; a bypass is not a lookup |
| `gateway_cache_hit_ratio{layer}` | gauge | Hit rate per cache layer, derived at scrape |
| `gateway_cache_savings_usd_total` | counter | What the provider cache saved against billing the same tokens as input |
| `gateway_compression_total{outcome}` | counter | Compressor outcomes: `applied` / `skipped` / `degraded`, by settled request |
| `gateway_compression_tokens_total{side}` | counter | Live-zone token estimates before / after the compressor pass |
| `gateway_guardrail_total{rule,action,surface}` | counter | Guardrail decisions |
| `gateway_guardrail_degraded_total{surface}` | counter | **Degraded guardrail decisions — the silent-control-failure metric** |
| `gateway_budget_rejections_total{scope}` | counter | Budget-enforced rejections |
| `gateway_budget_snapshot_age_seconds` | gauge | Age of the snapshot the gateway is enforcing |
| `gateway_budget_snapshot_failures_total` | counter | Snapshot loads that failed; the last good one stays |
| `gateway_provider_error_total{provider,code}` | counter | Upstream errors |
| `gateway_retry_total{failure_class,outcome}` | counter | Retry decisions: `retry`, `exhausted`, `gave-up` (D67) |
| `gateway_plugin_error_total{plugin,phase,policy}` | counter | **Plugin failures by declared failure policy** |
| `gateway_plugin_degraded_allowed_total{plugin}` | counter | Failures a fail-open/skip policy allowed through |
| `gateway_phase_refusal_total{phase,reason}` | counter | Requests a phase refused — the console's per-gate counter |
| `gateway_phase_entered_total{phase}` | counter | Requests that reached a gate — the denominator for the console's pass rate (D-C10-8) |
| `gateway_policy_verification_failures_total` | counter | Signed bundles that failed verification |
| `gateway_ledger_records_total` | counter | Usage rows accepted by the ledger |
| `gateway_ledger_pending_records` | gauge | Usage rows waiting in the writer |
| `gateway_ledger_write_failures_total` | counter | Usage rows dropped after a write failure |
| `gateway_audit_pending_records` | gauge | Audit records waiting for a durable write (zero in the `sync` profile) |
| `gateway_audit_pending_bytes` | gauge | Bytes of audit records waiting for a durable write |
| `gateway_audit_dropped_records_total` | counter | Audit records refused by the deferred writer; paired with an error-sink report |
| `gateway_cache_pending_records` | gauge | Response-cache writes waiting for the store |
| `gateway_cache_dropped_records_total` | counter | Response-cache writes evicted or refused by the deferred writer |
| `gateway_log_dropped_total{sink,reason}` | counter | Log records shed by a bounded per-sink queue, by sink and drop reason |
| `gateway_log_queue_bytes{sink}` | gauge | Bytes of log records waiting in a per-sink queue |
| `gateway_log_sink_errors_total{sink}` | counter | Log sink write, flush or close failures, by sink |
| `gateway_log_flush_ms{sink}` | histogram | Time spent draining a logging sink, by sink |

All latency histograms share one bucket set (`DEFAULT_DURATION_BUCKETS`): 5, 10,
25, 50, then 100 ms steps to 1000, then 2.5 s / 5 s / 10 s / 30 s / 60 s. The
100 ms ladder is what makes percentiles in the 100–1000 ms range readable;
percentiles read from `_bucket` are bucket upper bounds unless the consumer
interpolates, while `_sum / _count` is exact.

**Declared, not emitted.** Two metrics in earlier drafts have no producer yet,
so they are absent rather than reported as zero: `gateway_fallback_total`
(the shipped gateway has no failover chain) and `gateway_kv_prefix_hit_ratio`
(there is no KV prefix cache). The L2–L3 cache layers are absent for the same
reason; `gateway_cache_hit_ratio` only carries the layers a request observed.
L1 now has its own family, `gateway_cache_l1_lookup_total`: a gateway hit
carries no provider cache-read tokens, so folding it into `gateway_cache_hits_total`
would lose the hit and corrupt the L0 ratio. The telemetry snapshot publishes
`cache.l1` only when a lookup was actually observed.
A zero would claim "measured, none happened", which is a lie an operator acts
on (AP8).

### 12.3 Alerts

| Alert | Condition |
|---|---|
| Runaway spend | A team exceeds a fraction of its budget before the expected period end |
| Cost drift | Gateway-derived spend diverges from the provider invoice by > 0.5% |
| Cache regression | Hit ratio drops > 20% relative to the trailing 7-day baseline |
| Prefix-lint regression | A tenant's prefix-discipline violations increase sharply |
| **Guardrail degradation** | Any sustained rise in `gateway_guardrail_degraded_total` — a broken guardrail is a silent control failure |
| **Plugin degradation** | A plugin's error rate rises — its failure policy may be masking a real outage |
| Provider degradation | Error rate or TTFT for a provider exceeds threshold |
| Audit pipeline stalled | Audit events not draining within the retention SLA |
| Queue depth | The budget reservation queue or the async plane backlog is growing |

### 12.4 Correlation

`X-Request-Id` / `trace_id` flow end-to-end: client → gateway → provider → audit event → usage record. One id reconstructs the entire path, including the policy bundle version in force, the resolved route, every guardrail decision, and every plugin failure. It is a correlation id, **never** a dedupe key: every request attempt is evidence and is appended (including retries and client replays).

### 12.5 Audit ledger: bounded startup, trusted prefix, retention

A sustained load run grew one `audit.jsonl` to ~480 MB and startup had to materialise all of it. The ledger is now split into UTC-period segments with a size trigger (`audit.<period>.<nnn>.jsonl`); the pre-rotation single file stays as the oldest segment and no history is rewritten. Filenames sort in `seq` order, and segment choice is by file + `seq`, never by `at` — a wall-clock cut can land mid-chain because concurrent appends write `at` out of order.

Startup reads through a streaming `AuditLogReader`: it streams the full history with `verifyChainAsync` in O(1) memory when there is no trust root, and resumes the in-memory chain from a bounded durable tail. The online query window (`audit.queryWindowDays`, default 7) is derived state over the newest records; the console reports an explicit boundary, and the full history remains verifiable offline. SIEM export uses a durable `seq` cursor (`audit.exportCursor`) instead of an array index; if the cursor predates the earliest retained record, startup fails loudly rather than skipping the gap (AP8).

Where a signed checkpoint exists, startup first verifies the anchor log (signature, `prev` links, high-water mark, `chainId`/`ledgerId`/`genesis`), then checks that every retained anchor in the record range still has a matching record — deleting an anchored prefix is otherwise invisible to a tail walk. Only then does it stream-verify `seq > trustedHead.seq` with that head as the seed. Integrity is therefore the **signed checkpoint chain plus the verified unanchored tail**, not a re-hash of every record on every start; the trust window is bounded by `checkpoint.everyRecords` (default 1,000), which is linear in the tail and **not** a Merkle/CT-style consistency proof. An unsigned, unknown-key, or unverifiable anchor falls back to full verification with a visible diagnostic — never silent trust. The status snapshot is a live `ChainWalk` seeded at the trusted head and stepped on every append, and an anchor may only name a head the durable log actually holds.

Retention mirrors an object lock: `audit.retentionDays` (0 = unbounded) and `checkpoint.retentionDays` (must be ≥ the record horizon) bound age-based deletion, while `checkpoint.hold` blocks every prune until explicitly removed. The default is to **never prune anchors**. Anchors are the integrity spine, so a middle deletion cannot be represented by a plain gap: each pruned range is re-signed with a spine checkpoint that re-signs its last head, and verification keys for every retained `kid` must remain available. Prune and hold changes are themselves audit events.

---

## 13. Packaging: OSS Core vs Enterprise Tier

### 13.1 OSS core (Apache-2.0)

| Component | Included |
|---|---|
| Gateway data plane | Full: proxy, adapters, routing, fallback, streaming, usage normalization |
| Plugin runtime | Tier 1 (Cordis) + the Tier 2 out-of-process contract + SDK |
| L0 provider cache awareness | Full: usage normalization, breakpoint injection, prefix linter |
| L1 response cache | Full |
| Single-tenant control plane | Basic: local config file, one org, virtual keys, no SSO |
| Telemetry | Full OTel export |
| Storage | `node:sqlite` + an append-only JSONL usage ledger |

Deployment: single binary or container; `docker run` or Kubernetes; no external SaaS dependency.

### 13.2 Enterprise tier (commercial)

| Capability | Value |
|---|---|
| Multi-tenant SaaS control plane | Organizations, departments, teams, projects, applications |
| Identity | OIDC/SSO, SCIM, delegated admins, RBAC + ABAC, IP allowlists, workload identity |
| Billing & FinOps | Token-class cost engine, price catalog, chargeback, allocation policies, FOCUS export, invoice reconciliation |
| Budget & quota | Hierarchical limits, reservation semantics, alerts, temporary exceptions |
| Compliance | Policy packs (CN / Global), DLP, three-tier moderation, labelling, tamper-evident audit, review console, filing evidence packs |
| Cache & efficiency | L2 semantic cache, L3 prefix-cache affinity, compression, cache economics advisor |
| Self-hosted tier | Tier 2, KV indexer, affinity router, vLLM/SGLang adapters |
| Operations | Multi-region control plane, HA, support SLAs, SIEM exports |

### 13.3 Licensing boundary principles

1. The **data path** is fully open — anyone can run the gateway standalone against their own provider keys.
2. The **governance and money** are commercial — compliance evidence, chargeback correctness, FinOps.
3. **No artificial crippling** of the OSS core. It must be genuinely useful on its own.
4. The **plugin SDK** is open, which grows the ecosystem; the commercial tier captures value from plugins that need enterprise services.

### 13.4 Attribution policy — reused code keeps its origin

> **Where the reuse lives.** The mechanisms below apply to both reuse tiers: npm-imported packages (which carry their own licences and headers) and vendored source (which carries an upstream `LICENSE`, a manifest row, and a numbered patch-log entry). See the licence and attribution consequences in the repository and reuse strategy.

**The rule: no reused code is presented as ours.** This is both a legal obligation under Apache-2.0 §4 and the commercial requirement that enterprise procurement expects.

**Sources of reused code, and how each is handled:**

| Source | Its licence | How it is reused | What must be preserved |
|---|---|---|---|
| **deepseek-harness packages** (`dsh-llm`, `dsh-host-webserver`, `dsh-token-meter`, `dsh-compaction`, `dsh-credentials`, `dsh-storage`, `dsh-otel`, `dsh-jobs`, `dsh-scope`, `dsh-api-remote-access`, `dsh-api-gateway`, `dsh-mcp-*`, `dsh-host-plugin-inventory`) | **MIT** | Vendored as workspace packages, or re-implemented by extending them | The MIT copyright notice in every file; the upstream repo URL in the package `repository` block; attribution in the NOTICE file |
| **Cordis** (upstream `cordiverse/cordis`, rescoped from `@deepseek-ai/cordis`) | **MIT** | Vendored under the `@aifudogs/*` scope with the rescope codemod and the numbered patch log | The MIT notice, the vendored README, the patch log |
| **Other npm dependencies** | MIT / BSD-2 / BSD-3 / Apache-2.0 | Installed from the registry | The licence text in the generated third-party notices; the package name and version in the SBOM |
| **Vendored source** (any component copied into the tree) | Per component | `third-party/<name>/` with its own `LICENSE` file, unmodified upstream sources, and a `README` stating origin, upstream URL, version, and the local patches applied | The upstream `LICENSE` file verbatim; the upstream commit reference |

**Concrete rules:**

1. **The NOTICE file is generated, not hand-written.** A CI script walks the dependency tree, the vendored directories, and the workspace package graph, and emits `NOTICE` with every component's name, origin URL, licence, and version. A human adds prose; a machine adds the list.
2. **Copyright headers are never stripped.** A file derived from MIT or Apache-2.0 source keeps its header, and a file that *adds* to it keeps the original header and adds a second line naming the derivation.
3. **Vendored git history is never squashed.** The patch history is the audit trail for what was changed and why. This is the same discipline deepseek-harness already applies to Cordis (a vendored tree with a numbered patch log).
4. **No provenance-obfuscating refactors.** Identifiers are not renamed wholesale, files are not reorganised to disguise origin, and vendored code is not passed through a formatter that changes it. The point is that a reader can find the upstream.
5. **Every reused component is on the allowlist.** The CI licence gate fails the build on AGPL, SSPL, Unlicense, BSL, or any licence not explicitly approved — including transitively.
6. **The SBOM is a release artifact.** `@cyclonedx/cyclonedx-npm` per release, so an enterprise customer can produce their own SBOM without asking us.
7. **The commercial tier does not create a licence discontinuity.** The OSS core stays Apache-2.0. The enterprise tier is a separate set of packages under the commercial licence; the OSS core does not depend on it, and the commercial tier does not fork it.

### 13.5 Why Apache-2.0

| Requirement | Apache-2.0 | MIT | BSD | AGPL |
|---|---|---|---|---|
| Explicit **patent grant** | ✅ §3 | ❌ (implied only) | ❌ | ✅ |
| Permissive for commercial redistribution | ✅ | ✅ | ✅ | ❌ (copyleft) |
| Enterprise procurement familiarity | ✅ | ✅ | ✅ | ⚠️ |
| Compatible with the inbound dependency set | ✅ (MIT/BSD/Apache inbound) | ✅ | ✅ | — |
| **Does not constrain the commercial tier** | ✅ | ✅ | ✅ | ❌ |
| Copyleft on the OSS core | ❌ | ❌ | ❌ | ✅ |

**Apache-2.0 is the right boundary.** It has the explicit patent grant that MIT lacks — the single most common reason a large enterprise's legal team rejects an MIT dependency — and it does not constrain how the commercial tier is licensed, because the OSS core never depends on the commercial tier. The inbound dependency set is overwhelmingly MIT/BSD/Apache-2.0, all of which Apache-2.0 absorbs cleanly.

**The one real friction: the Unlicense.** `scim-patch` and its dependency `scim2-parse-filter` are Unlicense — public-domain dedication with **no express patent grant**, plus a history of two prototype-pollution advisories. Apache-2.0 §3 cannot be satisfied by a dependency that grants no patent rights. **The resolution is D20: SCIM is fully in-house.** The PATCH implementation is written against RFC 7644 §3.5.2 with schema-driven path resolution and an **in-house path parser**; `scim2-ast` is not used either, because the grammar is small enough to own and the parser is the security boundary. That removes the Unlicense dependency, the CVE history, and a 99k-weekly-download dependency's maintenance risk in one move.

---

## 14. Delivery Roadmap

| Phase | Duration | Scope | Exit criteria |
|---|---|---|---|
| **P0 — OSS core** | 6–8 weeks | Node.js data plane; one OpenAI-compatible adapter (local-first: oMLX, Ollama, vLLM/SGLang); model registry & tiers; virtual keys; usage ledger with token-class normalization; **Cordis plugin runtime**; streaming passthrough; L0 cache awareness + prefix linter | p50 overhead < 5 ms; per-chunk < 0.3 ms; benchmark gate green; scanner byte-equivalent |
| **P1 — Control plane v1** | 8–10 weeks | SaaS control plane; org/dept/team tree; OIDC SSO + SCIM; RBAC/ABAC; budget/quota engine; price catalog; cost dashboard; basic audit | Chargeback reconciles to a provider invoice within 0.5%; SSO + SCIM round-trip passes |
| **P2 — Compliance engine** | 8 weeks | Policy-pack framework; CN pack (moderation, labelling, filing evidence); Global pack (SOC2/HIPAA/GDPR/EU AI Act); DLP; three-tier moderation; streaming abort; tamper-evident audit; SIEM export; review console | ≥95% correct refusal on the CN category test set; audit chain independently verifiable; abort semantics clean across all protocol styles |
| **P3 — Cache & compression** | 8 weeks | Cache economics advisor; prefix linter; L1 response cache (shipped, opt-in — `packages/cache`); L2 semantic cache; compression **stage 2** (stage 1 shipped 2026-11-13); A/B harness | Hit rate and savings visible per tenant; compression accuracy gate met per workload class |
| **P4 — Self-hosted tier** | 6–8 weeks | Tier 2; vLLM + SGLang adapters; KV indexer; affinity router; capacity-aware admission | Measured p90 TTFT improvement on a replayed long-context corpus |
| **P5 — Extension** | ongoing | MCP gateway; agent control plane; canary/A-B; learning router; multi-region control plane; Tier 3 (Wasm) evaluation | — |

### 14.1 Sequencing rationale

- **P0–P1 establish the product.** A gateway without billing and identity is a proxy; a billing system without a gateway is a spreadsheet.
- **P2 is the differentiator** and should be weighted heaviest in the packaging — it is what no competitor ships turnkey.
- **P3 and P4 pay for the product.** Cost reduction is what lets a customer justify the governance tax.
- **P5 compounds** the plugin ecosystem.

### 14.2 Indicative team shape

| Role | Count | Focus |
|---|---|---|
| Backend (Node.js) | 3 | Data plane, adapters, streaming, plugin runtime |
| Backend (Node.js/TS) | 2 | Control plane, identity, billing |
| Platform / SRE | 1–2 | Deployment, observability, HA |
| Security / compliance engineer | 1 | Policy packs, DLP, audit |
| Frontend / console | 1–2 | Admin, dashboards, review console |
| ML / inference | 1 | Tier 2, KV indexer, affinity routing (P4) |

---

## 15. Risks

### 15.1 Product and market risks

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | **Node.js performance ceiling** | Per-chunk overhead ~10× Rust; `vm` is not a sandbox | Hand-written SSE scanner (R1); optional N-API native module with pure-JS fallback (R6); CI benchmark gate (R10); untrusted plugins forced out-of-process |
| R2 | **Cache correctness** | A wrong semantic-cache hit returns a wrong answer — worse than no cache | Opt-in per tenant; conservative threshold; excluded for write/destructive ops; A/B equivalence gate; PII screening before insertion |
| R3 | **Billing disputes** | Any mismatch with the provider invoice destroys trust | Provider usage blocks authoritative (R7); effective-dated rate cards; nightly reconciliation with drift alerting; deterministic statement re-derivation |
| R4 | **Silent cache-buster** | A stray timestamp in a system prompt collapses cache hit rate to ~0% with no error | Prefix-discipline linter surfaced prominently; alert on hit-rate regression |
| R5 | **Moderation false positives** | Over-blocking kills adoption | Tier A first; Tier B/C per-category opt-in; `monitor` mode as rollout default; per-tenant thresholds; appeal workflow |
| R6 | **Market consolidation** | Independent gateway vendors are being absorbed | OSS core builds a defensible installed base; the commercial tier captures value the OSS core cannot |
| R7 | **"Both compliance regimes from day one" doubles P2** | Schedule pressure | Pluggable policy-pack architecture: one core engine, two packs. CN pack first (blue ocean); Global pack reuses most of the machinery |
| R8 | **Prompt-injection defence limits** | No input filter catches every injection | Layered defence; the model is treated as an untrusted downstream; residual risk documented rather than implied away |
| R9 | **Provider usage-format churn** | Providers change usage shapes (OpenAI changed billing with GPT-5.6) | Normalization layer with per-provider conformance fixtures; the suite fails the build when a provider's usage schema drifts |
| R10 | **Prefix-affinity index staleness** | Degraded TTFT | Designed to degrade to a cache miss, never to incorrect behaviour; indexer event reliability monitored |
| R11 | **Compliance overreach** | The gateway is treated as a certification it cannot provide | Console and docs state that filing, legal basis, and emergency-response ownership remain with the customer |

### 15.2 Cordis-specific risks

From the Cordis research:

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| C1 | **Cordis API instability.** Upstream: *"The API is not yet stable and may change without notice."* The framework is ~3 months old. | High | A8 — vendor + pin + patch log. Own the adapter layer so a Cordis upgrade touches one package. |
| C2 | **Framework bus factor.** The core author is one person. | High | The adapter layer + owning the seam. Do not let Cordis types leak past the adapter boundary. |
| C3 | **In-process plugin blast radius.** A first-party plugin bug crashes the gateway. | High | A2 (failure policy) + A7 (emit guard) + process-level supervision. |
| C4 | **Cordis's `emit` starvation bug.** One throwing listener disables later listeners. | Medium | A7. |
| C5 | **Scope creep toward "Cordis is the gateway."** | Medium | Architectural rule: no gateway module may import `cordis` directly. |
| C6 | **Ordering conflicts** between Cordis registration order and the phase model. | Medium | A1 — implement the phase layer *before* the first third-party plugin ships, not after. |
| C7 | **Request-scope lifetime model is unproven.** | Medium | A3 is the highest-effort item. **Prototype it first** with auth + quota + cache-namespace only. |
| C8 | **Two extension systems = two security postures.** | Medium | Make Tier 2 the documented public API; document Tier 1 as internal. |
| C9 | **Config drift** between control and data planes. | Medium | A6 (generation-scoped, signed bundles) + report the served version. |
| C10 | **Vendor benchmark numbers conflict.** Bifrost claims 11 µs overhead; LiteLLM's site quotes 4.54 ms for Bifrost. **No independent benchmark exists.** | — | Treat all as marketing. Publish our own measured numbers. |

---

## 16. Open Questions

Product-level questions live here. Component-level questions live in each component document.

| # | Question | Why it matters | Suggested default |
|---|---|---|---|
| Q1 | Which providers are exposed in v1? pi-ai already covers 45+; the gateway decides which are *exposed* vs merely available. | Adapter surface, moderation coverage | **Local-first, through one OpenAI-compatible adapter**: oMLX (Apache-2.0, OpenAI-compatible), Ollama, vLLM/SGLang. Any hosted endpoint that speaks the OpenAI wire format (OpenAI, Azure OpenAI, DeepSeek, Qwen, …) is reachable through the same adapter without a separate implementation; native Anthropic `/v1/messages`, Bedrock, Vertex and Gemini-native adapters are deferred. `pi-ai` is not in this repository's closure (D3, corrected 2026-11-12). |
| Q2 | Does the gateway speak the OpenAI wire format, the monorepo's canonical `GenerateOptions`, or both? | Public API surface | Both: OpenAI-compatible on the public edge, canonical internally |
| Q3 | Vector store for L2 — pgvector or a dedicated store? | Operational burden vs scale | pgvector for v1, behind an interface |
| Q4 | Does Tier 2 manage GPU cluster lifecycle, or only route to managed vLLM/SGLang endpoints? | Significant scope difference | Routing only in v1 |
| Q5 | Default audit payload retention? | Storage cost, PII burden, forensic capability | `metadata_only` by default; `full_payload` opt-in per tenant |
| Q6 | Enterprise pricing model — per-seat, per-token markup, or flat platform fee + BYOK? | Shapes the control plane and the commercial incentive | Flat platform fee + BYOK for governance; optional per-token markup |
| Q7 | Are policy packs pure configuration, or can they carry code (custom classifiers)? | Whether the compliance engine extends without a fork | Configuration-first, with a plugin escape hatch |
| Q8 | Does the OSS core run with no control plane at all? | Local-config scope and offline degraded mode | Yes — single-tenant file-config mode is a P0 requirement |
| Q9 | MCP / tool-call governance in v1 or P5? | Tool calls bypass the model but reach external systems | P5, but the audit schema accommodates tool-call events from day one |
| Q10 | **Does Cordis have a per-request context/lifetime story?** | The highest-value open question in the project. Determines whether A3 is an adaptation or a rebuild. | **2-day spike before committing** |
| Q11 | Is the phase/priority layer implementable on top of Cordis's `prepend`/`global`, or does `events.ts` need structural change? | A1 effort and risk | Measure first; `events.ts` has a single flat `_hooks` array per event name |
| Q12 | What is the real cost of Cordis's Proxy-based service resolution on the hot path? | p50 budget | `ctx.reflect.get(name)` is a non-Proxy fast path. **Measure, do not assume** |
| Q13 | Should the gateway publish its plugin model as a paper? | No peer-reviewed work exists on plugin architecture for AI gateways | Yes — a differentiated opportunity with no incumbent literature to displace |

---

## Appendix A — Compliance Mapping

### A.1 China

| Requirement | Gateway feature | Evidence artifact | Deep design |
|---|---|---|---|
| 生成式人工智能服务管理暂行办法 — content governance | Dual-direction moderation, CN category taxonomy | Moderation decision log per request | Content safety & audit |
| — algorithm filing / registration | Model registry with version + `produceID`; change detection | Filing evidence pack export | Content safety & audit |
| — content security architecture | Three-tier moderation + human review queue | Architecture document + review SLA metrics | Content safety & audit |
| — real-name verification | Principal identity reference joined to audit events | Audit records with identity reference | Identity & access |
| — complaint / takedown & emergency response | Review console with SLA timers; emergency block | Review + operator audit trail | Content safety & audit |
| AI生成内容标识办法 (2025-09-01) / GB 45438-2025 | Explicit label injection + implicit `ProduceID` / `ContentProducer` metadata | Labeling config + response metadata audit | Content safety & audit |
| 数据出境安全评估 | Residency pinning in the router; DLP before egress | Residency classification log | Provider proxy & routing |
| Audit retention & traceability | Hash-chained ledger, signed checkpoints, WORM storage, exportable | Verifiable audit export + verification report | Content safety & audit |

### A.2 Global

| Requirement | Gateway feature | Evidence artifact |
|---|---|---|
| SOC 2 Type II | RBAC, change management on policy bundles, immutable audit, encryption, HA | Control evidence from the audit ledger |
| GDPR | Purpose-limited retention, minimization, erasure (cache purge + tombstone), residency | Erasure log, residency log |
| HIPAA | PHI detection + redaction, no-logging route mode, encryption, BAA | DLP findings, route config |
| PCI DSS | PAN detection and blocking on the egress guard | DLP findings |
| EU AI Act | Risk-tier tagging, model transparency metadata, logging sufficient for record-keeping. **Art. 50(2) machine-readable marking in force since 2 Aug 2026** — not a standard feature in any surveyed product | Application risk tags + audit export |
| NIST AI RMF 1.0 / GenAI Profile (AI 600-1) | *Measure* → GenAI traces and metrics; *Manage* → guardrails, budgets, kill-switches; *Govern* → policy, inventory, audit logs | Policy + inventory + audit |

### A.3 Cross-cutting controls

| Control | Implementation |
|---|---|
| Encryption in transit | TLS 1.3 (mTLS to the control plane and secret store) |
| Encryption at rest | KMS-backed encryption; tenant-scoped keys for payloads |
| Key management | External secret store; rotation; no credential material in bundles or DBs |
| Access control | RBAC + ABAC; least privilege; delegated admins; audited admin actions |
| Incident response | Emergency block / key revocation propagation; audit chain verification |
| Vulnerability management | Signed, schema-validated plugins; signed policy bundles; dependency scanning in CI |

---

## Appendix B — Research Sources

**Prior research**
- An internal market and product-landscape survey (2026) — market analysis, product landscape, new-product opportunities, six-layer reference architecture
- An internal gateway architecture survey (2026) — gateway/proxy architecture survey, plugin-design best practices, four-plane two-tier reference architecture

**Vendor documentation**
- Cloudflare AI Gateway · LiteLLM · Kong AI Gateway · Envoy AI Gateway / Agent Router · Tyk AI Studio · Apache APISIX AI Gateway · Portkey / Prisma AIRS · Bifrost · vLLM Router · SGLang Model Gateway · llm-d · Traefik Hub AI Gateway · OpenRouter · AWS Bedrock · Google Cloud API Gateway
- Anthropic — prompt caching (breakpoints, TTL, usage fields, pricing multipliers)
- OpenAI — prompt caching (automatic/explicit, usage fields, pricing multipliers)

**Market & compliance**
- Gartner — AI Gateways Market Guide (13 Oct 2025), Market Overview (13 May 2026), How to Select an AI-Ready API Gateway (1 Jun 2026)
- PANW SEC filing — Portkey acquisition ($140M, closed 29 May 2026)
- TBRC / QYResearch market reports
- CAC (cac.gov.cn) — 生成式人工智能服务管理暂行办法 (2023-07-13)
- GB 45438-2025 — 网络安全技术 人工智能生成合成内容标识方法
- AI content labeling measures (effective 2025-09-01)
- EU AI Act enforcement timeline + Commission Guidelines on transparency obligations (20 Jul 2026)
- NIST AI 100-1 (AI RMF 1.0) and NIST AI 600-1 (GenAI Profile)
- FOCUS Specification v1.4 (Linux Foundation, 2026-06-04)

**Academic**
- Shi, Zhang, Cui — *A Programming Paradigm for Spatiotemporal Composability*, arXiv:2608.25512 (cs.PL), 26 Aug 2026
- RouterArena (ICLR 2026) · vLLM Semantic Router (arXiv:2510.08731) · LLMLingua (arXiv:2310.05736) · LLMLingua-2 (arXiv:2403.12968)

---

*End of document.*
