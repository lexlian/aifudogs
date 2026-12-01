# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The version in `package.json` is the version this file must account for; the
`verify:repo-hygiene` gate fails when it does not.

## [0.0.1] - 2026-12-01

The first public release: an enterprise LLM gateway with a control plane, an
admin console and a CLI, published as source under Apache-2.0.

### Gateway

- An OpenAI-compatible `/v1/chat/completions` and `/v1/models`, with streaming
  served through a hand-written SSE scanner — no regex splitting, bounded
  buffers, mandatory backpressure, and `X-Accel-Buffering: no`.
- Virtual models as contracts: a caller names a virtual model, the gateway
  resolves it to a provider and model, and the mapping lives in
  `config/registry.yaml` rather than in client code.
- Routing across providers with adapters, streaming pass-through, and
  prefix-aware request compression.
- A signed model registry: publish, distribute and install signed generations.
- Provider-reported usage as the billing truth; self-counted tokens are
  estimates and are never billed.

### Identity and tenancy

- Virtual API keys (Argon2id), with rotation and revocation, plus a resolver
  seam for OIDC, service-account and workload identity.
- Identity is fixed at admission, before the body is read: `principal` and
  `tenant` are required and immutable, and the tenant comes from the
  principal, never from a header or the model.
- No anonymous mode: the gateway refuses to start without a credential family,
  and config API keys are refused on a non-loopback listener.
- An organisation tree with delegations, tenant-scoped storage, and RBAC/ABAC
  over tenant-defined scopes.

### Spend

- Budgets that cap spend before it happens, with a parent's limit acting as a
  ceiling for its whole subtree and unit-level default tags.
- An append-only usage ledger written directly to SQLite, plus a pricing phase
  that turns recorded usage into cost.
- Chargeback reports finance can close, and nightly invoice reconciliation
  that is idempotent per period and refuses to write prices while a hold is
  open.

### Guardrails and audit

- Guardrails that read the stream, with a `revise` action enforced rather than
  advisory.
- A tamper-evident audit hash chain written off the response path, with a
  visible backlog and visible drops instead of silent loss.
- Audit decisions and evidence exports, including the identity of the human
  behind a reconciliation override.

### Cache

- L0 and L1 response caches with prefix-aware keys, deferred writes off the
  response path, purge records, and a proof of streaming fidelity for cached
  responses.

### Console

- An admin SPA covering the overview, organisation, budgets and limits, model
  pricing with draft/publish, routing tables, signed bundles, API keys, audit
  and guardrail decisions, and the cache panel.
- Keyed `en`/`zh` UI bundles, so a Chinese deployment does not need a forked
  front end.

### Platform

- A plugin runtime with declared phases and per-plugin failure policy; plugin
  failures degrade visibly and are never silent.
- A dependency-free prototype data plane kept beside the TypeScript workspace
  as a reference and a 15-check smoke gate.
- A CLI (`serve`, `admin`, `control`, `doctor`, `config`, `keys`, `org`,
  `cache`, `registry`, `audit`, `vendor`) that runs from a built tree with no
  runtime install.
- Packaging: a container image, a single-file esbuild bundle, an Apache-2.0
  `LICENSE` and `NOTICE`, and a generated CycloneDX SBOM.
- Three Vitest lanes (unit, carriers, integration), a manifest-backed skip
  register, and a coverage ratchet with a patch gate.
