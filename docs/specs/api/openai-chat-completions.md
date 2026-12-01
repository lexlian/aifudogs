# OpenAI-compatible Chat Completions — the gateway's as-built surface

**Status:** authoritative client-facing contract
**Verified against the tree:** 2026-11-12
**Implements:** the provider proxy and routing packages (`packages/provider`,
`packages/routing`, `packages/llm-adapter`); see `docs/architecture.md` §3.
**Upstream reference:** OpenAI REST API description (`openai/openai-openapi`,
`openapi.yaml` v2.3.0) and the published Chat Completions reference

> **How to read this document.** Everything below was read out of the running
> server — `packages/http/src/server.ts` and
> `packages/core/src/codec.ts` — and confirmed against a live
> instance. Where the *design* and the *wire* disagree,
> the wire is stated here and the design is linked, not repeated.
>
> **"OpenAI-compatible" is narrower than it sounds.** The gateway implements
> the **Chat Completions** wire shape, the **model list**, and
> `GET /v1/models/{id}`. It does not implement the Responses API, Assistants,
> Batch, Files, Embeddings, Rerank, or Moderations. Those are listed with
> reasons in §9.
>
> **The gateway is a forward proxy, not a general reverse proxy.** Paths are
> fixed; nothing outside this document is proxied.

---

## 1. Scope and terminology

| Term | Meaning here |
|---|---|
| **Canonical model** | The gateway's internal `GatewayRequest` / `StreamChunk` / `TokenUsage` (`packages/core/src/types.ts`). |
| **Wire** | The HTTP JSON/SSE shape in this document. |
| **Codec** | The pure translation layer between the two: `parseChatRequest`, `renderOpenAIStream`, `renderOpenAICompletion`, `renderOpenAIModels`. No I/O. |
| **Conditional auth** | A credential is required *only when an authenticator is configured*. The shipped composition root always configures one, so its data plane is never anonymous (D31, D66). |

The public edge is OpenAI-compatible; internally the canonical model is used.
Decision D2 and the provider-proxy open questions
record that choice.

---

## 2. Endpoint map

Data plane:

| Method | Path | Purpose | Auth | Notes |
|---|---|---|---|---|
| `POST` | `/v1/chat/completions` | Chat completion | Conditional | Streaming and non-streaming. The primary endpoint. |
| `GET` | `/v1/models` | The caller's visible model list | Conditional | Derived from the registry, filtered by tenant visibility **and** policy. |
| `POST` | `/v1/messages` | Anthropic-native passthrough | Conditional | See [`anthropic-messages.md`](anthropic-messages.md) §11. `501` when no passthrough is configured. |
| `GET` | `/v1/models/{id}` | Alias resolution | Conditional | The visible descriptor for one model: capabilities, tiers, region, and `serving_model` (the concrete upstream id). An unknown or invisible id is `404`, indistinguishable from a model that does not exist. Requires `models:list`, like the list. |

Operational:

| Method | Path | Purpose | Auth | Notes |
|---|---|---|---|---|
| `GET` | `/healthz` | Liveness | No | Never consults a dependency. Always `200`. |
| `GET` | `/readyz` | Readiness | No | `200` when ready, `503` otherwise. Consults the warm-up ramp, the drain flag, the state store, and the policy bundle. |
| `POST` | `/drain` | Begin draining | No | Idempotent. Flips readiness so the balancer stops routing here before the process stops answering. |
| `GET` | `/metrics` | Prometheus exposition | No | `text/plain; version=0.0.4`. |

Console (owned by the console app (`packages/console-app`), listed
here only so the map is complete):

| Method | Path | Purpose | Auth |
|---|---|---|---|
| `GET` | `/admin/api/status` | Status snapshot | Console key |
| `GET` | `/admin/api/events` | Live SSE channel | Console key |

**Method handling.** Every data-plane handler checks the method **before
admission and before reading a body byte**. A wrong method returns
`405 invalid_request` with an `Allow` header, so a `GET /v1/chat/completions`
or a `POST /v1/models` is a protocol error rather than an accidental `400` or a
model list. `GET` and `HEAD` are both allowed on the read-only operational
routes; `POST` on `/drain`.

---

## 3. Authentication

Authentication is **conditional on the composition root, and the shipped one is
not anonymous.** `defineGatewayServer` requires a credential only when an
authenticator is supplied. `aifudogs serve` always supplies one and **refuses to
start** without a credential family (D31, D66), so the anonymous path is
unreachable in the shipped gateway: `GatewayRuntime.admit()` reports
`unauthenticated` when no `auth` plugin set a principal.

The families `aifudogs serve` accepts are `identityFile`, `apiKeys` on a
loopback listener, and a control-plane key bundle. Without one of them the
process fails at startup with a structured diagnostic rather than serving as a
default tenant.

With an authenticator configured, every data-plane route requires a
credential, and an absent or invalid credential is a generic `401` — the
message never distinguishes an unknown key from a revoked one.

| Credential | Header | Notes |
|---|---|---|
| Virtual key | `Authorization: Bearer sk-gw-…` | The `sk-gw-` prefix is what makes a bearer a virtual key. |
| Virtual key | `x-api-key: sk-gw-…` | Checked **before** the `Authorization` header. |
| Federated | `Authorization: Bearer <jwt>` | A bearer that is *not* `sk-gw-` is treated as federated (OIDC or service account). The family is declared by `x-aifudogs-credential-family: service_account`. |
| IP | — | The coarse fallback when no credential is presented and the client address is in the identity document's allowlist. |

> **Security notes.**
> 1. The caller's credential proves the caller to the **gateway**; it is never
>    forwarded upstream — `withoutCredential()` strips `authorization`,
>    `x-api-key`, and `cookie`.
> 2. The provider's credential is the gateway's own, resolved from a
>    **reference** at dispatch.
> 3. A `403` from the policy layer carries the decision's stable reason code in
>    `details.reason`.
> 4. Authorization is separately conditional on a policy bundle being
>    configured (§12, item 8).

---

## 4. Request headers

| Header | Direction | Behaviour |
|---|---|---|
| `Authorization` / `x-api-key` | in | The caller's credential (§3). |
| `X-Request-Id` | in / out | **Honored and echoed.** A client-supplied value becomes the gateway's request id, appears in `x-request-id` and `x-gateway-request-id`, and is embedded in the completion's `id` (`chatcmpl-<request-id>`). Absent, the gateway mints `req_<uuid>`. |
| `traceparent` | in / out | W3C trace context. A well-formed inbound value is **continued**; a malformed one is ignored and a new trace is started (a forged trace id must not attach a request to someone else's trace). The echoed header is always version `00`. |
| `X-Forwarded-For` | in | Honored **only** when the socket peer is inside the configured trusted-proxy CIDR list, and then walked right-to-left to the first untrusted hop. Otherwise the socket peer is authoritative. |
| `x-aifudogs-credential-family` | in | Declares the federated credential family (`service_account`). |
| `Content-Type: application/json` | in | **Not enforced.** The body must parse as JSON regardless of the header; an unparseable body is `400 invalid_request`, never `415`. |

**Not implemented.** The parent design's `X-Gateway-*` request headers —
`X-Gateway-Cost-Center` (the tag-based allocation input, `packages/tokenizer`), 
`X-Gateway-Session-Id`, `X-Gateway-No-Cache` — have **no reader** in the
gateway. They are not silently ignored *by policy*; they are simply not read.
`X-Gateway-Trace-Id` is also not read: the trace context travels on the
standard `traceparent` header.

---

## 5. Response headers

| Header | Value |
|---|---|
| `x-request-id` | The request id (echoed or minted). |
| `x-gateway-request-id` | The same value, under the gateway's own name. |
| `traceparent` | The continued or newly-started W3C trace context. |
| `X-Gateway-Model-Resolved` | The concrete upstream model the registry resolved (which may differ from the requested id). |
| `X-Gateway-Route-Reason` | The registry's decision reason, e.g. `registry:gpt-4o`. |
| `X-Gateway-Fallback-Count` | Failover hops taken. It is `0` when the first candidate succeeds and increments for each pre-stream hop. |
| `content-type` | `application/json` (non-streaming), `text/event-stream` (streaming), or `text/plain; version=0.0.4` (`/metrics`). |
| `x-accel-buffering` | `no` — **on streamed responses only**. Deliberately absent on a non-streaming response. |

Streaming responses additionally carry `cache-control: no-cache` and
`connection: keep-alive`.

> **R4 (2026-11-12).** The three attribution headers are set after the opening
> phases and before the response head, so a streamed and a buffered response
> carry the same facts. The remaining parent §10.3 headers are deferred or
> dropped as recorded in
> [parent §10.3](../../enterprise-llm-gateway-design.md#103-response-headers):
> `Cache`/`Cache-Tokens`/`Compression` need P3, `Cost-USD` settles at
> `complete` (after the head), and `Trace-Id` ships as `traceparent`.
>
> **Decided 2026-11-12 (D73).** The failover executor walks
> the ordered candidate list before the first chunk; `X-Gateway-Fallback-Count`
> is therefore a hop count rather than a constant. D68 makes the attribution
> headers true by construction: dispatch dials the target the registry resolved.

---

## 6. `POST /v1/chat/completions`

### 6.1 Request body

```jsonc
{
  "model": "tier-fast",                    // required, non-empty string
  "messages": [                            // required, minItems: 1
    { "role": "user", "content": "hello" } // role + content; see below
  ],
  "stream": true                           // optional; strictly `=== true`
}
```

| Field | Type | Required | Behaviour |
|---|---|---|---|
| `model` | string | ✓ | Must be non-empty. An **exact registry id** wins — the same id `GET /v1/models` returns. If no such model exists it is treated as a **tier name**: the tier resolves to an ordered candidate list, and the head candidate serves the request. A name that is neither is `404`. The resolved model travels in `X-Gateway-Model-Resolved`. |
| `messages` | array | ✓ | At least one entry (`400 invalid_request` when empty); each entry needs a valid `role`. |
| `messages[].role` | string | ✓ | One of `system`, `developer`, `user`, `assistant`, `tool`. |
| `messages[].content` | string or array | ✓ | A string, or the content-parts array. `null`/`undefined` become `""`. An array is accepted **only when the requested model declares the `vision` capability**; it may carry `{type:"text",text}` and `{type:"image_url",image_url:{url,detail?}}`. Any other part type, or an array for a non-vision model, is `400 invalid_request` naming `messages[i].content[j]`. The text projection of the parts stays available to policy and audit. |
| `messages[].tool_calls` | array | — | On an `assistant` message. Each entry: `id` (defaulted to `call_<messageIndex>_<callIndex>`), `function.name` (defaulted to `""`), `function.arguments` (defaulted to `"{}"`). |
| `messages[].tool_call_id` | string | — | **Required** on a `tool` message; must be non-empty. |
| `stream` | boolean | — | Strictly `=== true`. Any other value is non-streaming. |

**Forwarded parameters.** The gateway parses and forwards
`temperature`, `top_p`, `max_tokens` / `max_completion_tokens` (the client's
wire spelling is preserved), `stop`, `presence_penalty`, `frequency_penalty`,
`seed`, `response_format`, `tools`, `tool_choice`, `parallel_tool_calls` and
`user`. The outbound body is the canonical request's parameters, not a
hard-coded subset; the adapter fixture asserts the exact JSON.

**Rejected parameters.** There is one accept-and-ignore case and it is
deliberate: `stream_options.include_usage` (either boolean) asks for the usage
frame the gateway always emits, so it is accepted and ignored rather than
refused — OpenAI-compatible clients such as opencode set it unconditionally, and
a `400` for a request the gateway already satisfies is a false negative. Every
other member of `stream_options` (`chunk_usage`, …) is still refused by name.
`n > 1`, `reasoning_effort`, `logprobs: true`, `top_logprobs`, `service_tier`
and any field the gateway does not know are `400 invalid_request` with
`details.field` naming the parameter. A caller that sends `temperature: 0`
therefore either gets `temperature: 0` applied or a `400` — never a `200` that
silently ran without it (AP8).

`stream: true` is always sent upstream; the gateway buffers a stream when the
client asked for a non-streaming response, so usage and tool calls are still
observed from the provider's frames.

### 6.2 Body limit

32 MB by default (`DEFAULT_MAX_BODY_BYTES`, R4). A larger body is refused with
`400 invalid_request` naming the limit. The cap is enforced **while reading**,
so an oversized body is not buffered in full.

### 6.3 Non-streaming response — `200`

```json
{
  "id": "chatcmpl-req_8f6d0bd0-9640-4a63-8b63-f93fa044d80a",
  "object": "chat.completion",
  "created": 1794367743,
  "model": "tier-fast",
  "choices": [
    { "index": 0, "message": { "role": "assistant", "content": "…" }, "finish_reason": "stop" }
  ],
  "usage": { "prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3 }
}
```

| Field | Notes |
|---|---|
| `id` | `chatcmpl-` + the request id. |
| `object` | Always `chat.completion`. |
| `created` | Unix seconds. |
| `model` | **The requested model name**, echoed — not the resolved upstream model. The resolved model travels in `X-Gateway-Model-Resolved` (§5). |
| `choices[].message` | `role`, `content`, and `tool_calls` when the completion called a tool (`id`, `function.name`, `function.arguments` as a JSON string). A reasoning delta is rendered as `reasoning_content`. |
| `choices[].finish_reason` | `stop`, `length`, or `tool_calls`. |
| `usage` | The provider's block. `prompt_tokens_details.cached_tokens` is present when the provider reported a cache read, and `completion_tokens_details.reasoning_tokens` when it reported reasoning. |

> **On `usage` when the provider sent none.** The canonical model marks the
> *record* `estimated: true` (AP3 — a self-count is never billed as the
> provider's), and the **body omits `usage` entirely** rather than rendering
> zeros. A client can therefore tell "the provider reported zero tokens" from
> "the provider reported nothing".

### 6.4 Streaming response — `200`, `text/event-stream`

Each frame is `data: <json>\n\n`; the stream ends with `data: [DONE]\n\n`.

```
data: {"id":"chatcmpl-req_…","object":"chat.completion.chunk","created":1794367752,"model":"tier-fast","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}

data: {"id":"chatcmpl-req_…","object":"chat.completion.chunk","created":1794367752,"model":"tier-fast","choices":[{"index":0,"delta":{"reasoning_content":"thinking"},"finish_reason":null}]}

data: {"id":"chatcmpl-req_…","object":"chat.completion.chunk","created":1794367752,"model":"tier-fast","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"f","arguments":"{\"a\":"}}]},"finish_reason":null}]}

data: {"id":"chatcmpl-req_…","object":"chat.completion.chunk","created":1794367752,"model":"tier-fast","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"chatcmpl-req_…","object":"chat.completion.chunk","created":1794367752,"model":"tier-fast","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3,"prompt_tokens_details":{"cached_tokens":5}}}

data: [DONE]
```

| Frame | Shape |
|---|---|
| Text delta | `choices[0].delta.content` |
| Reasoning delta | `choices[0].delta.reasoning_content` — an **extension**, not part of the Chat Completions spec. Some OpenAI-compatible providers call the same idea `reasoning`; the adapter reads `reasoning_content` from the upstream and re-emits it under the same name. |
| Tool-call delta | `choices[0].delta.tool_calls[0]` with `index`, `id`, and `function.{name?,arguments}`. The arguments are split across frames exactly as the provider split them. |
| Usage | `choices: []` plus a top-level `usage`. This matches OpenAI's `stream_options.include_usage` shape. It arrives **after** the finish frame when the provider sends it as a trailing chunk, which is what OpenAI's own stream does; a provider that puts `usage` in the same frame as `finish_reason` produces usage-then-finish. The gateway relays whichever order the provider chose. |
| Finish | `choices[0].delta: {}` with `finish_reason`. |
| Terminal | `data: [DONE]` — always last. |

**Heartbeat.** During a generation pause the gateway emits the SSE comment
`: heartbeat\n\n` every 15 s (configurable), so an intermediary's idle timeout
does not kill a stream that is merely thinking. It is a comment, not an event:
a conforming SSE client ignores it.

**Backpressure.** A `res.write()` that returns `false` waits for `drain`, so a
slow client cannot make the gateway buffer without bound (R3).

**Ordering.** The gateway does **not** stop at the finish chunk: a provider
that sends its authoritative usage block *after* the finish still has that
usage relayed to the client. The `usage`-before-`finish` invariant is enforced
at the `dsh-llm` bridge, not on this wire.

### 6.5 Abnormal endings

A stream that is cut short still ends with a well-formed terminal frame, so a
client is never left without an end marker:

| Cause | Terminal frame |
|---|---|
| Guardrail abort | `{"error":{"code":"guardrail_terminated",…},"choices":[]}` then `[DONE]` |
| Client disconnect | `{"error":{"code":"request_aborted",…},"choices":[]}` |
| Chunk inspector blocked | `{"error":{"code":"content_blocked",…},"choices":[]}` |
| Mid-stream upstream failure | `{"error":{"code":"upstream_error","message":…,"requested_model":…,"attempts":[…],"failure_class":…},"choices":[]}` |

Each is followed by `data: [DONE]`. The error body shape is
`{"error":{"code","message"}}` — the same `error` envelope as the
non-streaming body, minus `details` — **except** a mid-stream upstream failure,
which also names the request: `requested_model` (the address the caller sent),
`attempts` (the `{provider, model}` pairs tried, in order) and `failure_class`
(the classification table's class). The extra keys are additive; the guardrail,
client-disconnect and inspector frames keep exactly `code` + `message`, and
`model` on the frame stays the **served** model id.

---

## 7. `GET /v1/models`

```json
{
  "object": "list",
  "data": [
    { "id": "tier-fast", "object": "model", "owned_by": "mock", "created": 0 }
  ]
}
```

The list is **derived from the registry and the caller's policy**, not from a
static array:

1. `registry.visible({ tenant })` — tenant entitlement plus the effective-dated
   availability window. A model the tenant may not use is **not listed**; a
   model outside its window is **not listed** either.
2. The `modelFilter` predicate, when configured.
3. The policy evaluator, per model, with the action `models:list`.

So the list and the route can never disagree about what a model is — both read
the same descriptor. `owned_by` is the provider; `created` is a placeholder `0`.
The list names **models**, not tiers: a tier is a routing rule over those models,
so a client that asks for a tier still sees the concrete model ids it may use,
and `GET /v1/models/{id}`'s `tiers` says which rules a model participates in.

`GET /v1/models/{id}` reads the same descriptor: `registry.get(id)` plus the
same visibility check, `modelFilter` and per-model policy predicate the list
uses. It adds the facts a client needs to choose a model — `capabilities`,
`tiers`, `region`, and `serving_model` (the concrete upstream id, which the
list cannot show). An unknown or invisible id is the same `404` body, so a
tenant cannot probe another tenant's catalogue.

---

## 8. `POST /v1/messages` — the Anthropic-native passthrough

This route is specified in [`anthropic-messages.md`](anthropic-messages.md).
The summary that matters for an OpenAI client:

- The body is forwarded **byte for byte**; `cache_control`, thinking blocks,
  and Anthropic tool semantics survive intact.
- The caller's `authorization`, `x-api-key`, and `cookie` are stripped before
  forwarding; the provider credential is applied by the passthrough.
- The route requires a credential (admission). The `messages:complete`
  authorization action is evaluated **after** the `501` check, so on an
  unconfigured route a caller denied the action sees `501`, not `403`.
- It returns `501` when no passthrough is configured — which is the case in
  the shipped `aifudogs serve` composition root today.
- It produces **no** canonical usage record and does **not** go through the
  chunk waterfall.

---

## 9. Endpoints not served

| Endpoint | Parent design §10.1 | Status |
|---|---|---|
| `POST /v1/responses` | OpenAI Responses API passthrough | **Not implemented.** No route. The canonical model has no Responses-API equivalent. |
| `POST /v1/embeddings` | — | **Authenticated structured refusal (`501 not_implemented`).** The capability exists, but the current authorization and provider pipeline is chat-only; the gateway never bypasses it with a direct embedding call. |
| `POST /v1/rerank` | Where a provider supports it | **Not implemented.** No route, no canonical model. |
| `POST /v1/batches` | Async batch submission and retrieval | **Not implemented.** No `dsh-jobs`, no `serviceTier` producer. |
| `GET /v1/models/{alias}` | Alias resolution and capability descriptor | **Not implemented.** No route; the model descriptor has no alias field. |
| `POST /v1/moderations`, `/v1/files`, `/v1/assistants` | — | **Not implemented.** Never designed as data-plane routes. |

Three of the parent's eight data-plane endpoints are served; the design
coverage audit records the same finding (§C2).

---

## 10. Error responses

Every failure is a structured body — never a stack trace, never an HTML error
page.

```json
{
  "error": {
    "code": "not_found",
    "message": "model \"nope\" is not available to this tenant",
    "details": { "model": "nope" }
  }
}
```

| `code` | Status | Typical cause |
|---|---|---|
| `invalid_request` | 400 | Malformed JSON, a missing/empty `model`, a bad `role`, a non-string `content`, a missing `tool_call_id`, a body over the cap. |
| `unauthorized` | 401 | The credential is missing or invalid. |
| `forbidden` | 403 | The policy denied the action. `details.reason` carries the stable reason code. |
| `not_found` | 404 | The model is unknown **or** not visible to this tenant — deliberately indistinguishable, so a tenant cannot probe another's catalogue. |
| `budget_exceeded` | 402 | The budget scope has insufficient headroom. |
| `rate_limited` | 429 | The provider asked the caller to slow down. |
| `upstream_error` | 502 | Any provider-side or transport failure, including an unresolvable credential reference. |
| `local_model_loading` | 503 | A local model server is loading or swapping. |
| `unavailable` | 503 | The gateway could not decide: an identity provider or policy engine it depends on is unreachable, so a fail-closed `auth` plugin refused admission. Also returned when a request arrives while the instance is draining. |
| `plugin_failure` | 500 | A plugin failed under a policy that did not contain it. |
| `internal` | 500 | Any other throw. The message is reported; no stack and no internal detail cross the boundary. |

A **non-JSON body** on the chat route produces `400 invalid_request` with the
message *"the request body is not valid JSON"* — not a `415`.

> **Status codes are a design choice, not an accident.** `budget_exceeded` is
> **402**, not 429 or 403 — the request was authorised and affordable at
> entry; it is the *money* that is short, and 402 (Payment Required) is the
> status that says so. `not_found` is 404 rather than 403 for an invisible
> model, so a tenant cannot distinguish "does not exist" from "not yours" —
> the enumeration defence is the status code.

The closed taxonomy lives in `packages/core/src/errors.ts`.

---

## 11. A complete request/response trace

```
POST /v1/chat/completions
Authorization: Bearer sk-gw-abc123
X-Request-Id: my-trace-1
traceparent: 00-11111111111111111111111111111111-2222222222222222-01
Content-Type: application/json

{"model":"tier-fast","messages":[{"role":"user","content":"hello"}],"stream":true}
```

```
HTTP/1.1 200 OK
content-type: text/event-stream
cache-control: no-cache
connection: keep-alive
x-accel-buffering: no
x-request-id: my-trace-1
x-gateway-request-id: my-trace-1
traceparent: 00-11111111111111111111111111111111-2222222222222222-01

data: {"id":"chatcmpl-my-trace-1","object":"chat.completion.chunk",…,"delta":{"content":"hello"}}

data: {"id":"chatcmpl-my-trace-1",…,"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}

data: {"id":"chatcmpl-my-trace-1",…,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

The same request **without** `"stream": true` returns a single JSON body (§6.3)
and **without** the `x-accel-buffering` header.

---

## 12. What this surface does not do

1. **The accepted parameter set is finite and enforced.** Sampling, tool and
   response-format fields are forwarded; an unknown field is a `400` naming it
   (§6.1), never a silent drop.
2. **Multimodal content is capability-gated.** The content-parts array is
   accepted for a model that declares `vision` and refused otherwise (§6.1).
3. **Tool calls are rendered in both shapes.** Streamed `delta.tool_calls` and
   the non-streaming `choices[].message.tool_calls` (§6.3, §6.4).
4. **`reasoning_tokens` renders when reported,** and an absent usage block is
   omitted rather than zero-filled (§6.3).
5. **The `X-Gateway-*` request headers are absent; three response headers
   ship.** `Model-Resolved`, `Route-Reason`, and `Fallback-Count` are written
   (R4); the rest are deferred or dropped (§5). `Fallback-Count` becomes a real
   hop count when the failover executor lands (D73).
6. **`GET /v1/models/{id}` is served;** `/v1/embeddings` is an authenticated
   `501 not_implemented` until an embedding request/response pipeline is
   added; `/v1/responses`,
   `/v1/rerank` and `/v1/batches` are not (§9).
7. **A wrong method is a `405` with `Allow`,** checked before admission and
   before the body is read (§2).
8. **Policy posture follows the listener (D66).** The `authorize` seam is
   supplied by the composition root: `aifudogs serve` loads a
   configured bundle, verifies it at startup, and **refuses to start** on a
   tampered bundle or a missing secret. With no bundle, a **non-loopback**
   listener refuses to start; a loopback listener (or an explicit
   `policy.mode: "off"`) runs unpoliced and reports
   `policy.posture: "unpoliced"`.
9. **Tier names resolve.** An exact id is looked up first; otherwise `model` is a tier and the head of its ordered candidate list serves the request (§6.1).
   Decided 2026-11-12 (D68/D71) to change; this row is the
   contract until that ships.

---

## 13. Deltas from the upstream OpenAI specification

The upstream schema is broader than this surface. A client written against
OpenAI will compile against the gateway and then discover these differences at
runtime:

### 13.1 Request

| Upstream OpenAI field | Gateway behaviour |
|---|---|
| `model` | Accepted, but must be an **exact registry id**. OpenAI accepts any provider model name; the gateway accepts only what its registry exposes to the tenant. |
| `messages` | Accepted; at least one entry (`400` when empty). `content` is a **string**, or a text/image parts array for a model that declares `vision`; other part types are `400`. |
| `messages[].role` | Accepted: `system`, `developer`, `user`, `assistant`, `tool`. |
| `stream` | Accepted (`=== true`). |
| `stream_options.include_usage` | **Accepted and ignored** (either boolean). The gateway always requests usage from the upstream (`includeUsage` defaults to `true`) and always emits the usage frame when the provider supplies one, so the request is already satisfied. Any other member of the object is `400` naming it. |
| `temperature`, `top_p`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, `response_format` | **Forwarded** unchanged when set, and asserted by the adapter fixture. |
| `n` | Accepted only as `1`; `n > 1` is `400` (the stream scanner emits one choice). |
| `max_tokens`, `max_completion_tokens` | **Forwarded** under the spelling the client used. |
| `tools`, `tool_choice`, `parallel_tool_calls` | **Forwarded.** The gateway also renders the resulting `tool_calls` in both response shapes. |
| `logit_bias`, `top_logprobs`, `modalities`, `audio`, `prediction`, `reasoning_effort`, `web_search_options`, `store`, `metadata`, `service_tier` | **Rejected** with `400 invalid_request` naming the field; there is no accept-and-ignore path. `logprobs: false` is a no-op. |
| `user` | **Forwarded.** It is a provider-side tag; the gateway's principal remains the identity. |

### 13.2 Response

| Upstream OpenAI field | Gateway behaviour |
|---|---|
| `id` | `chatcmpl-<request-id>` — the request id, not a random completion id. |
| `object` | `chat.completion` / `chat.completion.chunk` ✓ |
| `created` | Unix seconds ✓ |
| `model` | **The requested id**, echoed. Upstream typically echoes the resolved model. Use `X-Gateway-Model-Resolved` for the resolved id. |
| `choices[].message.tool_calls` | Present when the completion called a tool: `id`, `function.name`, `function.arguments` (a JSON string). Streamed `delta.tool_calls` is unchanged. |
| `choices[].message.refusal` | Absent. A provider refusal is ordinary `content`. |
| `choices[].logprobs` | Absent. |
| `usage.prompt_tokens_details.cached_tokens` | Present **only** when the provider reported a cache read. |
| `usage.completion_tokens_details.reasoning_tokens` | Present when the provider reported reasoning. |
| `usage` when the provider sent none | **Omitted** from the body; the *record* is marked `estimated: true`. |
| `system_fingerprint` | Absent. |
| `service_tier` | Absent. |
| `delta.reasoning_content` | **Non-standard extension.** Chat Completions has no reasoning field; the gateway emits `reasoning_content` (DeepSeek-style), not `reasoning` (which some other OpenAI-compatible providers use). |

### 13.3 Transport

| Upstream OpenAI behaviour | Gateway behaviour |
|---|---|
| `Authorization: Bearer <provider key>` | The bearer is a **gateway** virtual key (`sk-gw-…`) or a federated JWT; it is never forwarded upstream. |
| `OpenAI-Organization`, `OpenAI-Project`, `OpenAI-Beta` headers | Not read. |
| `429` + `Retry-After` on rate limit | A `429` carries `Retry-After` in delta-seconds when the provider supplied a delay; the header is absent, never invented, when none is known. |
| `405` for a wrong method | Returned with an `Allow` header, before admission and before the body is read (§2). |
| `415` for a non-JSON body | Not returned; `400 invalid_request` instead (§10). |

---

## 14. Sources and maintenance

| | |
|---|---|
| Gateway implementation | `packages/http/src/server.ts`, `packages/core/src/codec.ts`, `packages/core/src/errors.ts` |
| Tests that pin this contract | `packages/http/tests/server.spec.ts`, `streaming.spec.ts`, `authorize.spec.ts`; `packages/provider/tests/openai-compatible.spec.ts`, `fixtures.spec.ts`, `equivalence.spec.ts` |
| Upstream OpenAI reference | OpenAI REST API description, `openapi.yaml` v2.3.0 (`openai/openai-openapi`), retrieved 2026-11-12 |
| Design record | `docs/architecture.md` §3 (the request path, file by file) |
| Console/API contract | [`docs/openapi.json`](../../openapi.json) |

**When this document changes.** A change to `parseChatRequest`, the renderers,
a route's status mapping, or the response-header set is a change to this
document. Update it in the same commit and bump the verification date.

---

*End of document.*
