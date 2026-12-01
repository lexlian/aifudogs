# OpenAPI Specification 3.1.0

**Status:** implemented (our admin/data-plane contract)
**Version:** 3.1.0
**Canonical URL:** <https://spec.openapis.org/oas/v3.1.0.html>
**Repository:** <https://github.com/OAI/OpenAPI-Specification/blob/main/versions/3.1.0.md>
**Licence:** Apache-2.0; this page is our summary.

## What it defines

OpenAPI is the machine-readable description of an HTTP API. A 3.1 document
has:

| Member | Meaning |
|---|---|
| `openapi` | The specification version (`3.1.0`). |
| `info` | Title, version, description. |
| `servers` | Base URLs. |
| `paths` | Path items and their operations (`get`, `post`, …). |
| `components` | Reusable schemas, parameters, responses, security schemes. |
| `security` | Security requirements applied globally or per operation. |
| `webhooks` | 3.1 addition: callbacks initiated by the provider. |

3.1 aligns the schema dialect with **JSON Schema 2020-12**, so `$ref` can sit
beside other keywords, `type` can be an array, and `nullable` is replaced by
`type: ["string", "null"]`.

## How aifudogs uses it

| Concern | File |
|---|---|
| The admin and data-plane contract | `docs/openapi.json` — `openapi: 3.1.0`, 57 paths |
| Console client generation from the document | `scripts/gen-console-client.ts` |
| Contract drift check | `scripts/verify-console-contract.ts` |
| The API reference prose | `docs/specs/api/README.md` |

The console's operation map is **generated** from `docs/openapi.json`; a path
that exists in the SPA but not in the spec (or vice versa) fails
`verify:console-contract`. The document is our contract, not a third-party
upstream.

## Conformance notes

- The document is **ours**; the OpenAI and Anthropic wire contracts in
  `docs/specs/api/` are separate and are not expressed as OpenAPI here.
- The data plane's `/v1/chat/completions` and `/v1/models` are documented in
  `docs/specs/api/openai-chat-completions.md`; the admin/control surface is in
  `docs/openapi.json`.
- The spec is checked into the repo rather than generated at build time, so a
  review sees the contract diff. `verify:console-contract` keeps it honest.
- The plugin SDK's config schema is a **deliberately small subset** of JSON
  Schema, not a 2020-12 implementation; see `packages/plugin/sdk-surface.md`.

## References

- OpenAPI 3.1.0: <https://spec.openapis.org/oas/v3.1.0.html>
- OpenAPI 3.1.0 repository: <https://github.com/OAI/OpenAPI-Specification/blob/main/versions/3.1.0.md>
- JSON Schema 2020-12: <https://json-schema.org/draft/2020-12>
- Local: `docs/openapi.json`, `scripts/gen-console-client.ts`
