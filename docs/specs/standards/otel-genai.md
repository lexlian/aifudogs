# OpenTelemetry GenAI semantic conventions

**Status:** implemented (attribute names); no OTel SDK dependency (D42)
**Version:** current GenAI semantic conventions (the `gen_ai.*` namespace)
**Canonical URL:** <https://opentelemetry.io/docs/specs/semconv/gen-ai/>
**Licence:** OpenTelemetry documentation (Apache-2.0); this page is our summary.

## What it defines

The GenAI semantic conventions standardise the attribute names for LLM and
agent telemetry so a chat span from one framework looks like a chat span from
another.

**Span attributes the gateway uses:**

| Attribute | Meaning |
|---|---|
| `gen_ai.operation.name` | `chat`, `embeddings`, etc. |
| `gen_ai.request.model` | The model the caller asked for. |
| `gen_ai.response.model` | The upstream model that served the request. |
| `gen_ai.system` | The provider family (older name; current conventions prefer `gen_ai.provider.name`). |
| `gen_ai.usage.input_tokens` | Prompt tokens. |
| `gen_ai.usage.output_tokens` | Completion tokens. |
| `gen_ai.usage.cached_tokens` | Cache-read tokens. |
| `gen_ai.usage.reasoning_tokens` | Reasoning tokens, where the provider reports them. |
| `gen_ai.request.temperature` | Sampling temperature. |
| `gen_ai.request.max_tokens` | Requested output limit. |
| `gen_ai.response.finish_reasons` | Why generation stopped. |

**Metrics** (when an exporter is added): `gen_ai.client.token.usage` and
`gen_ai.client.operation.duration`, with dimensions for operation, provider,
and model.

**Content capture** (prompts and completions) is **opt-in** in the conventions;
the gateway does not put prompt/response text on a span by default. The audit
record is the place where payload capture is governed by its own mode
(`metadata_only` vs `full_payload`).

## How aifudogs uses it

| Concern | File |
|---|---|
| Span construction and the JSON-lines exporter | `packages/http/src/spans.ts` |
| Span sink wiring | `packages/plugin/src/runtime.ts` (`spanSink`) |
| Design decision D42: structured spans now, OTel adapter later | `packages/http/src/spans.ts` |
| Metrics (separate Prometheus set) | `packages/http/src/metrics.ts` |

The gateway emits **one structured span per request** with the GenAI
attributes, plus the gateway's own decisions that no instrumentation library
could know:

- `gateway.route_reason` — why this model;
- `gateway.cache_layer` — which cache answered;
- `gateway.cost` — the priced cost.

The exporter is a JSON-lines file, not OTLP. D42 is explicit: no
OpenTelemetry dependency ships in v1; an OTel adapter consumes the same
objects later.

## Conformance notes

- The code uses `gen_ai.system` for the provider family; the current
  conventions rename this to `gen_ai.provider.name`. The gateway keeps the
  older name until the OTel adapter lands, and the local span shape is the
  source of truth for the exporter.
- Agent and tool-orchestration conventions are still settling; the gateway
  does not claim conformance for them.
- Prompt/response content is not attached to spans by default.

## References

- GenAI conventions: <https://opentelemetry.io/docs/specs/semconv/gen-ai/>
- Attribute registry: <https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/>
- GenAI semconv repository: <https://github.com/open-telemetry/semantic-conventions-genai>
- Local: `packages/http/src/spans.ts`
