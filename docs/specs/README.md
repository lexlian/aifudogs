# Specifications and standards

**Status:** living index
**Date:** 2026-11-12
**Owner:** architecture

This folder holds three kinds of document, and they must not be confused:

| Kind | Where | What it is |
|---|---|---|
| **Wire contracts we speak** | [`api/`](api/README.md) | Our OpenAI-compatible surface and the Anthropic Messages passthrough reference. |
| **Vendored external specification** | [`focus/`](focus/README.md) | FOCUS v1.4, copied verbatim and read by a CI validator. |
| **Standards summaries** | [`standards/`](standards) | One page per external standard the code binds to: canonical URL, the normative points we rely on, and the local evidence. |

The OpenAI and Anthropic API specs are deliberately **not** summarized in
`standards/`; their wire references live in [`api/`](api/README.md) and are
maintained there.

## Status vocabulary

| Status | Meaning |
|---|---|
| **Vendored** | The text is in this repository and a gate executes against it. |
| **Implemented** | The code implements the normative parts; the local summary names them. |
| **Library-mediated** | A dependency implements the standard; the code binds to its surface. |
| **Cited** | Referenced by a design document or roadmap, not enforced by code. |
| **Researched** | Surveyed as prior art and explicitly **not** adopted. |

## Index

### Billing and FinOps

| Spec | Version | Canonical URL | Local | Status |
|---|---|---|---|---|
| FOCUS — FinOps Open Cost and Usage Specification | v1.4 (2026-06-04) | <https://focus.finops.org/focus-specification/v1-4/> | [`focus/README.md`](focus/README.md), [`focus/v1.4/`](focus/v1.4) | **Vendored** |
| RFC 4180 — Common Format and MIME Type for CSV Files | 2006-10 | <https://www.rfc-editor.org/rfc/rfc4180.html> | [`standards/csv-rfc4180.md`](standards/csv-rfc4180.md) | **Implemented** |
| BCP 14 — RFC 2119 + RFC 8174 normative keywords | 1997-03 / 2017-05 | <https://www.rfc-editor.org/rfc/rfc2119.html>, <https://www.rfc-editor.org/rfc/rfc8174.html> | [`standards/bcp14.md`](standards/bcp14.md) | **Cited** |

### Identity and access

| Spec | Version | Canonical URL | Local | Status |
|---|---|---|---|---|
| SCIM Core Schema — RFC 7643 | 2015-09 | <https://www.rfc-editor.org/rfc/rfc7643.html> | [`standards/scim.md`](standards/scim.md) | **Implemented** |
| SCIM Protocol — RFC 7644, §3.5.2 PATCH | 2015-09 | <https://www.rfc-editor.org/rfc/rfc7644.html> | [`standards/scim.md`](standards/scim.md) | **Implemented** |
| OpenID Connect Core 1.0 | 2014-11-08 | <https://openid.net/specs/openid-connect-core-1_0.html> | [`standards/oidc-oauth.md`](standards/oidc-oauth.md) | **Library-mediated** |
| OpenID Connect Discovery 1.0 | 2014-11-08 | <https://openid.net/specs/openid-connect-discovery-1_0.html> | [`standards/oidc-oauth.md`](standards/oidc-oauth.md) | **Library-mediated** |
| OAuth 2.0 — RFC 6749 | 2012-10 | <https://www.rfc-editor.org/rfc/rfc6749.html> | [`standards/oidc-oauth.md`](standards/oidc-oauth.md) | **Library-mediated** |
| PKCE — RFC 7636 | 2015-09 | <https://www.rfc-editor.org/rfc/rfc7636.html> | [`standards/oidc-oauth.md`](standards/oidc-oauth.md) | **Library-mediated** |
| Bearer Token Usage — RFC 6750 | 2012-10 | <https://www.rfc-editor.org/rfc/rfc6750.html> | [`standards/oidc-oauth.md`](standards/oidc-oauth.md) | **Implemented** |
| JWT — RFC 7519 | 2015-05 | <https://www.rfc-editor.org/rfc/rfc7519.html> | [`standards/jose-jwt.md`](standards/jose-jwt.md) | **Library-mediated** |
| JWK — RFC 7517 | 2015-05 | <https://www.rfc-editor.org/rfc/rfc7517.html> | [`standards/jose-jwt.md`](standards/jose-jwt.md) | **Library-mediated** |
| JWS — RFC 7515 | 2015-05 | <https://www.rfc-editor.org/rfc/rfc7515.html> | [`standards/jose-jwt.md`](standards/jose-jwt.md) | **Library-mediated** |
| Argon2 — RFC 9106 | 2021-09 | <https://www.rfc-editor.org/rfc/rfc9106.html> | [`standards/argon2.md`](standards/argon2.md) | **Library-mediated** |
| HTTP State Management — RFC 6265 | 2011-04 | <https://www.rfc-editor.org/rfc/rfc6265.html> | [`standards/cookies.md`](standards/cookies.md) | **Implemented** |

### Security and audit

| Spec | Version | Canonical URL | Local | Status |
|---|---|---|---|---|
| W3C Trace Context | Recommendation, 2021-11-23 | <https://www.w3.org/TR/trace-context/> | [`standards/trace-context.md`](standards/trace-context.md) | **Implemented** |
| Ed25519 — RFC 8032 | 2017-01 | <https://www.rfc-editor.org/rfc/rfc8032.html> | [`standards/ed25519-sha256.md`](standards/ed25519-sha256.md) | **Library-mediated** |
| FIPS 180-4 — Secure Hash Standard (SHA-256) | 2015-08 | <https://csrc.nist.gov/pubs/fips/180-4/upd1/final> | [`standards/ed25519-sha256.md`](standards/ed25519-sha256.md) | **Library-mediated** |

### Observability and protocols

| Spec | Version | Canonical URL | Local | Status |
|---|---|---|---|---|
| Prometheus text exposition format | 0.0.4 | <https://prometheus.io/docs/instrumenting/exposition_formats/> | [`standards/prometheus.md`](standards/prometheus.md) | **Implemented** |
| OpenTelemetry GenAI semantic conventions | current | <https://opentelemetry.io/docs/specs/semconv/gen-ai/> | [`standards/otel-genai.md`](standards/otel-genai.md) | **Implemented** |
| WHATWG Server-Sent Events | living standard | <https://html.spec.whatwg.org/multipage/server-sent-events.html> | [`standards/sse.md`](standards/sse.md) | **Implemented** |
| OpenAPI Specification | 3.1.0 | <https://spec.openapis.org/oas/v3.1.0.html> | [`standards/openapi.md`](standards/openapi.md) | **Implemented** |
| Splunk HTTP Event Collector | vendor docs | <https://docs.splunk.com/Documentation/Splunk/latest/Data/UsetheHTTPEventCollector> | [`standards/siem-sinks.md`](standards/siem-sinks.md) | **Implemented** |
| Elasticsearch Bulk API | vendor docs | <https://www.elastic.co/guide/en/elasticsearch/reference/current/docs-bulk.html> | [`standards/siem-sinks.md`](standards/siem-sinks.md) | **Implemented** |
| Grafana Loki HTTP API | vendor docs | <https://grafana.com/docs/loki/latest/reference/loki-http-api/> | [`standards/siem-sinks.md`](standards/siem-sinks.md) | **Implemented** |
| Apache Kafka protocol | vendor docs | <https://kafka.apache.org/protocol.html> | [`standards/siem-sinks.md`](standards/siem-sinks.md) | **Implemented** |

### Supply chain and licences

| Spec | Version | Canonical URL | Local | Status |
|---|---|---|---|---|
| CycloneDX SBOM | 1.7 | <https://cyclonedx.org/specification/overview/> | [`standards/cyclonedx.md`](standards/cyclonedx.md) | **Implemented** |
| SPDX license identifiers and expressions | 3.x | <https://spdx.github.io/spdx-spec/> | [`standards/spdx.md`](standards/spdx.md) | **Implemented** |
| OSV schema | current | <https://ossf.github.io/osv-schema/> | [`standards/osv.md`](standards/osv.md) | **Implemented** |

### Accessibility and data formats

| Spec | Version | Canonical URL | Local | Status |
|---|---|---|---|---|
| WCAG | 2.2 | <https://www.w3.org/TR/WCAG22/> | [`standards/wcag.md`](standards/wcag.md) | **Implemented** |
| UUID — RFC 9562 | 2024-05 | <https://www.rfc-editor.org/rfc/rfc9562.html> | [`standards/identifiers-time.md`](standards/identifiers-time.md) | **Library-mediated** |
| Date and Time on the Internet — RFC 3339 | 2002-07 | <https://www.rfc-editor.org/rfc/rfc3339.html> | [`standards/identifiers-time.md`](standards/identifiers-time.md) | **Implemented** |

### API wire contracts (maintained here, not summarized)

| Contract | Version | Local | Status |
|---|---|---|---|
| OpenAI Chat Completions / Models | `openai/openai-openapi` v2.3.0 | [`api/openai-chat-completions.md`](api/openai-chat-completions.md) | **Implemented** |
| Anthropic Messages API | `anthropic-version: 2026-10-21` | [`api/anthropic-messages.md`](api/anthropic-messages.md) | **Implemented** |

## Researched, not adopted

These have **no code path** in this repository. They are listed so a reader
does not mistake a survey for a dependency.

| Spec / system | Why not adopted |
| --- | --- |
| Model Context Protocol (MCP) | Tier 2 tool surface is deferred; no MCP server or client ships. |
| A2A | Survey only. |
| WebAssembly / WASM plugin ABI | Tier 3 is deferred until the Tier 2 contract stabilises. |
| gRPC / protobuf, Envoy `ext_proc` | Candidate for the out-of-process plugin tier; not built. |
| OpenTelemetry Collector config model | Pattern reference for ordering/config, not a runtime dependency. |
| OPA / Cedar | The policy engine is in-house RBAC/ABAC plus a Casbin adapter. |
| Zanzibar / OpenFGA (ReBAC) | Requires a separate service; not in the closure. |
| SPIFFE / SVID | Workload identity is a resolver seam, not a shipped implementation. |
| PASETO, FIDO / WebAuthn | Not adopted. |
| AsyncAPI, CloudEvents | Not adopted. |
| RFC 3161 timestamp / Sigstore Rekor | Planned external anchoring for audit checkpoints; not implemented. |
| RFC 9865 (SCIM cursor pagination) | A `scimgateway` feature; this repo does not use `scimgateway`. |
| JSON Schema 2020-12 | The plugin SDK ships a deliberately small JSON-schema-shaped subset. |

## Adding a spec

1. Put the summary in `standards/<slug>.md` using the template below.
2. Add a row to the index with the canonical URL, version, local file and
   status.
3. If the text is vendored and CI executes against it, put it under a
   versioned folder and add a gate — do not copy prose into `standards/`.
4. Keep the **local evidence** section current: a path that no longer exists is
   a broken claim.

Template:

```markdown
# <Spec title>

**Status:** implemented | library-mediated | cited
**Version:** <version / date>
**Canonical URL:** <url>
**Licence:** <if vendored>

## What it defines
<the normative points the gateway relies on>

## How aifudogs uses it
<exact files and behaviour>

## Conformance notes
Divergences, omissions, and why.

## References
<canonical URL, related RFCs, local tests>
```

## Provenance

The summaries were written from the published specifications and checked
against the code on **2026-11-12**. They are **our** notes, not copies of the
normative text; the canonical URL is always the source of truth. The FOCUS
v1.4 text is the only vendored specification, and its provenance and licence
are recorded in [`focus/README.md`](focus/README.md).
