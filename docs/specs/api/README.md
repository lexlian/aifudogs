# API wire specifications

**Status:** living reference — the wire contracts the data plane speaks
**Date:** 2026-11-12
**Owner:** the provider proxy and routing packages (`packages/provider`,
`packages/routing`, `packages/llm-adapter`); see `docs/architecture.md` §3.
**Index:** [`docs/specs/`](../README.md) — every external standard the code binds to
**Companion:** [`docs/specs/focus/`](../focus/README.md) (the vendored
FOCUS spec for the chargeback export)

> This folder holds **wire contracts**, not design. A component document says
> *what the gateway should do*; a spec here says *exactly what crosses the
> socket today*, with every divergence named. When a document and the code
> disagree, the code wins and the spec records the disagreement.

---

## 1. Why this folder exists

The gateway has two client-facing protocol families and one operator-facing
contract:

| Surface | Spec | Direction |
|---|---|---|
| `POST /v1/chat/completions`, `GET /v1/models` | [`openai-chat-completions.md`](openai-chat-completions.md) | **As built.** The gateway's own OpenAI-compatible surface, extracted from the
provider proxy and kept authoritative. |
| `POST /v1/messages` | [`anthropic-messages.md`](anthropic-messages.md) | **Upstream reference + as-built passthrough.** What the Anthropic Messages API is, and what the gateway's byte-for-byte proxy does with it. |
| Admin/console API | [`docs/openapi.json`](../../openapi.json) | **As built, machine-readable.** The console client is generated from it (D24). |

Two different questions are answered here, and they must not be confused:

- **"What do I send the gateway?"** → `openai-chat-completions.md` (the
  gateway's contract, which is *a subset* of OpenAI's).
- **"What does Anthropic's API look like?"** → `anthropic-messages.md` §2–§11
  (the upstream contract), followed by §12 (what the gateway does with it).

The parent design document's endpoint wish-list lives at
[`../enterprise-llm-gateway-design.md` §10.1](../../enterprise-llm-gateway-design.md).
The gap between that list and what is served is recorded once, in
[`openai-chat-completions.md` §9](openai-chat-completions.md#9-endpoints-not-served)
and in `docs/architecture.md` §3.

---

## 2. Provenance

These are **our documents**, not vendored upstream text. They quote and
paraphrase the published specifications so a reader does not need a second
browser tab, but the normative source is always upstream.

| Document | Upstream source | Retrieved |
|---|---|---|
| `openai-chat-completions.md` | The OpenAI REST API description (`openai/openai-openapi`, `openapi.yaml` v2.3.0) and the published Chat Completions reference | 2026-11-12 |
| `anthropic-messages.md` | Claude Platform docs: Messages, streaming, prompt caching, thinking, errors, rate limits, API versions (`platform.claude.com/docs/en/...`) and the first-party Python SDK type definitions (`anthropics/anthropic-sdk-python`) | 2026-11-12 |

No upstream text is vendored in this folder. The FOCUS specification *is*
vendored (CC BY 4.0) because a CI validator must read it offline; these API
documents are not executable constraints, so a snapshot would only rot.

> **Two kinds of spec, one tree.** [`docs/specs/focus/`](../focus/README.md)
> holds the vendored external specification that CI executes against;
> `docs/specs/api/` holds *our* API references, read by people and agents. A
> vendored file is immutable and CI-checked; these documents are maintained
> prose.

**Version sensitivity.** Both upstreams evolve under explicit compatibility
policies. Anthropic versions its wire with the required `anthropic-version`
header; the latest version at retrieval is **`2026-10-21`**
(`2023-06-01` remains the older streaming-era version). OpenAI evolves the
Chat Completions schema additively. Each spec names the version it was read
against, and any claim that is version-specific says so.

---

## 3. Status vocabulary

Used identically in both specs and in the proxy:

| Term | Meaning |
|---|---|
| **Built** | Implemented in this repository and covered by a gate or test. |
| **Passthrough** | Forwarded unmodified; the gateway does not interpret the body. |
| **Dropped** | Accepted without error and **not** forwarded upstream. A silent behaviour change — the AP8 anti-pattern. |
| **Not implemented** | No route, or a route that answers `501`. |
| **Diverges** | Designed one way, built another; the built behaviour is stated in place. |

---

## 4. Maintenance rule

1. The **codec** is the source of truth for the OpenAI surface:
   `packages/core/src/codec.ts` (wire ⇄ canonical),
   `packages/http/src/server.ts` (routes, status codes, headers).
2. The **passthrough** is the source of truth for Anthropic: the gateway does
   not translate, so the upstream contract *is* the contract — plus the
   behaviours in `anthropic-messages.md` §12.
3. A change to either must update the matching spec **in the same commit**.
   `pnpm run verify:docs` checks that the documents exist; it cannot check
   that they are true, which is why the "verified against the tree" date is
   part of each header.
4. Do not copy upstream text wholesale. Cite the section, state the delta, and
   keep the gateway's behaviour in the same table — that is the only reason
   these files exist.

---

## 5. Index

| File | Sections |
|---|---|
| [`openai-chat-completions.md`](openai-chat-completions.md) | Scope · endpoint map · auth · request/response headers · chat completions (request, non-streaming, streaming, abnormal endings) · models · messages pointer · unserved endpoints · errors · full trace · limitations · upstream deltas |
| [`anthropic-messages.md`](anthropic-messages.md) | Scope · endpoints · transport & auth · request · messages & content blocks · response · streaming · usage & caching · stop reasons · errors & rate limits · OpenAI differences · **gateway passthrough (as built)** · canonical mapping · open questions |

---

*End of document.*
