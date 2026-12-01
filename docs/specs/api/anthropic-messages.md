# Anthropic Messages API — reference and the gateway passthrough

**Status:** upstream wire reference (§2–§11) + as-built gateway behaviour (§12) + future translator mapping (§13)
**Researched:** 2026-11-12
**Implements:** the provider proxy and routing packages (`packages/provider`,
`packages/routing`, `packages/llm-adapter`); see `docs/architecture.md` §3.
**Upstream sources:** Claude Platform docs (Messages, streaming, prompt caching,
thinking, errors, rate limits, API versions) and the first-party Python SDK type
definitions — see §15.

> **Two documents in one.** §2–§11 are the *reference*: Anthropic's published
> contract and how it differs from OpenAI. §12 describes **what this gateway
> does** with `POST /v1/messages` today; §13 is the mapping a future translator
> would owe. Do not read a §2–§11 statement as a gateway guarantee: the gateway
> forwards the body unmodified, so the upstream contract applies only up to the
> point where the gateway itself refuses a request.
>
> **Why this exists.** The gateway's OpenAI-compatible surface cannot represent
> `cache_control`, thinking signatures, or Anthropic tool-result semantics.
> Rather than translate them lossily, the gateway proxies `/v1/messages` to an
> Anthropic-compatible upstream. This file is the reference a reviewer needs to
> judge that decision, and the checklist for the day a real translator is
> written.

---

## 1. Scope

In scope: the Messages API wire that an Anthropic SDK or a Claude-Code-class
client sends and receives — request shape, content blocks, streaming events,
usage accounting, errors.

Out of scope: the Anthropic **Admin API**, **Files**, **Batch**, **Models**
listing details, cloud-platform variants (Bedrock, Vertex, Foundry, Claude
Platform on AWS) except where they change a header or a limit, and every
Anthropic SDK's client-side helpers.

---

## 2. Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/messages` | Create a Message (streaming via `"stream": true`). |
| `POST` | `/v1/messages/count_tokens` | Count input tokens without generating. |
| `POST` | `/v1/messages/batches` | Create a Message Batch. |
| `GET` | `/v1/messages/batches/{id}` | Retrieve a batch. |
| `GET` | `/v1/messages/batches` | List batches. |
| `POST` | `/v1/messages/batches/{id}/cancel` | Cancel a batch. |
| `GET` | `/v1/messages/batches/{id}/results` | Stream batch results (JSONL). |
| `GET` | `/v1/models` | List models. |
| `GET` | `/v1/models/{model_id}` | Retrieve a model. |
| `DELETE` | `/v1/messages/batches/{id}` | Delete a batch. |

The gateway serves **only** `POST /v1/messages` from this list (§12).
Everything else is upstream-only and unserved by the gateway (see
`docs/architecture.md` §3).

---

## 3. Transport, authentication, versioning

**Base URL:** `https://api.anthropic.com`.

### 3.1 Request headers

| Header | Required | Notes |
|---|---|---|
| `Authorization: Bearer <token>` | One of these two | An API key or a short-lived access token from `POST /v1/oauth/token` (Workload Identity Federation). |
| `x-api-key: <key>` | One of these two | The legacy fallback, still supported. |
| `anthropic-version: <version>` | **Yes** | The API version, e.g. `2026-10-21`. The SDKs set it for you. Omitting it is an error. |
| `content-type: application/json` | **Yes** | — |
| `anthropic-workspace-id: wrkspc_…` | Conditional | Required when an API key is **not** scoped to a workspace; optional otherwise. Omitted for Workload Identity Federation tokens (the workspace is chosen at token exchange). |
| `anthropic-beta: <flag>` | No | Opts into beta features (for example `fast-mode-2026-02-01`, required by some models for `speed`). |
| `anthropic-user-profile-id` | No | Attributes the request to a party other than the org. |

### 3.2 API versions

| Version | Meaning |
|---|---|
| **`2026-10-21`** | Latest at retrieval. Among other changes, **`temperature`, `top_p`, and `top_k` are removed** — sending any of them returns `400` on every model. |
| `2023-06-01` | The long-lived streaming-era version: incremental, named SSE events, no `data: [DONE]`. |
| `2023-01-01` | Initial release. |

The versioning policy is additive and explicitly permits **new enum values and
new streaming event types**; a conforming client must ignore events it does not
know. This is why a passthrough (which does not parse events) is more
future-proof than a translator (which must).

### 3.3 Response headers

| Header | Meaning |
|---|---|
| `request-id` | A unique id such as `req_018EeWyXxfu5pfWkrYcMdjWG`; the same value appears as `request_id` in error bodies. Include it in support tickets. |
| `anthropic-organization-id` | The organization the credential belongs to. |
| `anthropic-workspace-id` | The workspace the request resolved to (`wrkspc_…`); absent when the credential does not resolve to one. |
| `retry-after` | Seconds to wait, on a `429`/`5xx` that carries it. Not every `429` carries it (§10). |
| `anthropic-ratelimit-requests-{limit,remaining,reset}` | Requests-per-period limit, remaining, and RFC 3339 reset time. |
| `anthropic-ratelimit-tokens-{limit,remaining,reset}` | The most restrictive token limit in effect. |
| `anthropic-ratelimit-input-tokens-{limit,remaining,reset}` | Input-token limit. |
| `anthropic-ratelimit-output-tokens-{limit,remaining,reset}` | Output-token limit. |

On Claude Platform on AWS, an `x-amzn-requestid` is added alongside
`request-id`; the AWS id is the primary one for CloudTrail.

### 3.4 Request size limits

| Endpoint | Maximum |
|---|---|
| Messages, Token Counting | **128 MB** |
| Message Batches | 256 MB |
| Files | 500 MB |

Exceeding it is `413 request_too_large` (Cloudflare rejects before the API
servers on the first-party platform). Partner platforms differ: Bedrock 20 MB,
Google Cloud (Google-managed) 30 MB, Claude Platform on AWS / Anthropic-managed
Google Cloud / Foundry 32 MB.

---

## 4. Request body

```jsonc
{
  "model": "claude-opus-5-5",          // required
  "max_tokens": 1024,                   // required (0 = cache pre-warm only)
  "messages": [                         // required
    { "role": "user", "content": "Hello" }
  ],
  "system": "You are a careful reviewer.", // optional; string or text blocks
  "stream": false
}
```

### 4.1 Required

| Field | Type | Notes |
|---|---|---|
| `model` | string | The model id. |
| `max_tokens` | integer ≥ 0 | **Required, unlike OpenAI.** `0` populates the prompt cache without generating: empty `content`, `stop_reason: "max_tokens"`, populated `usage`. Thinking tokens count toward this ceiling. |
| `messages` | array of `MessageParam` | At most **100,000** messages per request. See §5. |

### 4.2 Optional

| Field | Type | Notes |
|---|---|---|
| `system` | string \| `TextBlockParam[]` | The system prompt, **top-level** — not a `system` role in the array (an SDK may still accept a `system` message and lift it). |
| `stream` | boolean | `true` → SSE (§7). |
| `metadata.user_id` | string ≤ 512 | An opaque external user id for abuse detection; never PII. |
| `stop_sequences` | string[] | Custom stop strings. A match yields `stop_reason: "stop_sequence"` and `stop_sequence` set. |
| `tools` | `ToolUnion[]` | Client tools and server tools (§5.5). |
| `tool_choice` | object | `{"type":"auto"\|"any"\|"tool"\|"none"}`; the three with `disable_parallel_tool_use?: boolean` except `none`. |
| `thinking` | object | `{"type":"adaptive"}` (preferred), `{"type":"disabled"}`, `{"type":"between_tools"}`, or the deprecated manual `{"type":"enabled","budget_tokens":N}`. `display?: "summarized"\|"omitted"`. |
| `output_config` | object | `effort?: "low"\|"medium"\|"high"\|"xhigh"\|"max"`; `format?: {type:"json_schema", schema}` for structured outputs. |
| `service_tier` | `"auto"` \| `"standard_only"` | Priority capacity if available, or standard only. The *response* reports `standard`, `priority`, or `batch`. |
| `speed` | `"standard"` \| `"fast"` | High output-tokens-per-second mode; some models need the `fast-mode-2026-02-01` beta header. |
| `inference_geo` | string | Geographic region for inference; defaults to the workspace's `default_inference_geo`. |
| `cache_control` | `{type:"ephemeral", ttl?}` | **Top-level automatic caching**: the breakpoint is applied to the last cacheable block and moves forward as the conversation grows (§8). |
| `container` | object | Container reuse for code-execution tools. |
| `diagnostics.previous_message_id` | string ≤ 256 | Ask the response for `diagnostics.cache_miss_reason` explaining a prompt-cache divergence from that prior message. |

### 4.3 Parameters that no longer exist

In API version **`2026-10-21`**, `temperature`, `top_p`, and `top_k` were
**removed**; a request that sends any of them returns `400`. Older clients and
many third-party "Anthropic-compatible" servers still send them, which is one
reason a passthrough must not normalize the body: the version header, not the
gateway, decides the schema.

### 4.4 Other request rules

- **Consecutive turns** with the same role are combined into one turn.
- **Prefill:** if the final message is `assistant`, the response continues that
  text. Models that do not support prefill return `400`.
- Caching order is `tools` → `system` → `messages`; only the prefix up to a
  `cache_control` breakpoint is cacheable.
- The response's `usage` is authoritative for billing; token counts do not
  correspond one-to-one with visible characters.

---

## 5. Messages and content blocks

A message is `{ role, content }`, where `role` is `user` or `assistant` (a
`system` message may be accepted by the SDK but the canonical place is the
top-level `system` field). `content` is either a **string** — shorthand for one
text block — or an **array of content blocks**:

```jsonc
{ "role": "user", "content": [
  { "type": "text", "text": "What is in this image?" },
  { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "…" } }
] }
```

### 5.1 Request content blocks

| `type` | Shape | Notes |
|---|---|---|
| `text` | `{type, text (minLength 1), cache_control?, citations?}` | — |
| `image` | `{type, source, cache_control?, transformations?}` | `source` is `base64` (`media_type`, `data`), `url`, or `file` (`file_id`). |
| `document` | `{type, source, cache_control?, title?, context?, citations?}` | `source` may be base64 PDF, URL PDF, file, plain text, or a content-block source. |
| `tool_use` | `{type, id, name, input}` | Assistant turn only. |
| `tool_result` | `{type, tool_use_id, content?, is_error?, cache_control?}` | User turn. `content` is a string or a block array (text/image/document/search-result/…). |
| `thinking` | `{type, thinking, signature}` | Assistant turn; the `signature` is opaque and must be returned intact. |
| `redacted_thinking` | `{type, data}` | Opaque redacted reasoning; return as received. |
| `server_tool_use` / `*_tool_result` | tool-specific | Web search, web fetch, code execution, bash, text editor, tool search, browser/computer toolsets. |
| `search_result` | `{type, source, title?, content?, citations?}` | RAG-style input. |
| `container_upload` | `{type, file_id}` | Files uploaded to a container. |

`cache_control: {type: "ephemeral", ttl?: "5m"|"1h"}` may be attached to most
blocks (and to tool definitions) to create a cache breakpoint.

### 5.2 Roles and turn structure

- `user` carries user text, images, documents, and `tool_result` blocks.
- `assistant` carries model output: text, `thinking`, `tool_use`, server-tool
  blocks.
- A `tool_result` must be in the **next user message** and must pair with a
  `tool_use` by `tool_use_id`.

### 5.3 Prefill

Ending with a partial `assistant` message continues it. This is a real
behaviour (used for JSON forcing), not an accident; unsupported models return
`400`.

### 5.4 Message limits

100,000 messages per request; 128 MB body. Long conversations are expected to
use prompt caching, compaction, or the Batch API rather than one giant request.

### 5.5 Tools

```jsonc
{
  "name": "get_weather",
  "description": "Get the current weather in a given location",
  "input_schema": {                      // JSON Schema draft 2020-12
    "type": "object",
    "properties": { "location": { "type": "string" } },
    "required": ["location"]
  },
  "cache_control": { "type": "ephemeral" },  // optional breakpoint
  "eager_input_streaming": true              // optional fine-grained streaming
}
```

- A client tool is named, described, and schema-typed; the model answers with
  `tool_use` blocks and `stop_reason: "tool_use"`.
- A **server tool** (web search, web fetch, code execution, …) is executed by
  Anthropic; its results arrive as server-tool result blocks and are billed via
  `usage.server_tool_use`.
- Parallel tool use is the default; `disable_parallel_tool_use: true` caps it at
  one.
- Tool inputs stream as `input_json_delta.partial_json` fragments — concatenate,
  then parse at `content_block_stop`. The final `tool_use.input` is always an
  object.

---

## 6. Response

A non-streaming `200` returns a `Message`:

```json
{
  "id": "msg_01XFDUDYJgAACzvnptvVoYEL",
  "type": "message",
  "role": "assistant",
  "model": "claude-opus-5-5",
  "content": [
    { "type": "text", "text": "Hi, I'm Claude." }
  ],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 25,
    "output_tokens": 15,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0
  }
}
```

| Field | Notes |
|---|---|
| `id` | `msg_…`; format may change over time. |
| `type` | Always `"message"`. |
| `role` | Always `"assistant"`. |
| `model` | The model that produced the message. |
| `content` | Array of content blocks (§6.1). |
| `stop_reason` | §9. `null` only in a streaming `message_start`. |
| `stop_sequence` | The matched custom stop string, or `null`. |
| `usage` | §8. |
| `container` | Present when a container tool ran. |
| `stop_details` | Present when the stop has structured detail (e.g. a refusal category). |
| `diagnostics` | Present when the request opted in; carries `cache_miss_reason`. |

### 6.1 Response content blocks

| `type` | Shape |
|---|---|
| `text` | `{type, text, citations?}` |
| `thinking` | `{type, thinking, signature}` |
| `redacted_thinking` | `{type, data}` |
| `tool_use` | `{type, id, name, input}` |
| `server_tool_use` | `{type, id, name, input}` |
| `web_search_tool_result`, `web_fetch_tool_result`, `code_execution_tool_result`, `bash_code_execution_tool_result`, `text_editor_code_execution_tool_result`, `tool_search_tool_result` | server-tool results |
| `container_upload` | `{type, file_id}` |

Text citations are typed: `char_location`, `page_location`,
`content_block_location`, `web_search_result_location`,
`search_result_location`.

---

## 7. Streaming

Set `"stream": true`. The response is `text/event-stream` with **named** events:
each event has an `event:` line and a matching `type` inside the JSON `data:`
line. There is **no `data: [DONE]` sentinel** — `message_stop` is the end.

```
event: message_start
data: {"type":"message_start","message":{"id":"msg_…","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":25,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: ping
data: {"type":"ping"}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":15}}

event: message_stop
data: {"type":"message_stop"}
```

### 7.1 Event sequence

1. `message_start` — a `Message` shell with empty `content` and `stop_reason:
   null`; `usage.input_tokens` is available here.
2. Per content block: `content_block_start`, then one or more
   `content_block_delta`, then `content_block_stop`. The `index` matches the
   block's position in the final `content` array.
3. One or more `message_delta` — top-level changes (`stop_reason`,
   `stop_sequence`, `container`, `stop_details`) and **cumulative** output
   usage.
4. `message_stop` — terminal.
5. `ping` — may appear anywhere; ignore it.

### 7.2 Event and delta types

| Event | Payload |
|---|---|
| `message_start` | `{message: Message}` |
| `content_block_start` | `{index, content_block}` |
| `content_block_delta` | `{index, delta}` — see below |
| `content_block_stop` | `{index}` |
| `message_delta` | `{delta: {stop_reason, stop_sequence, …}, usage: MessageDeltaUsage}` |
| `message_stop` | `{}` |
| `ping` | `{}` |
| `error` | `{error: {type, message}}` — may follow a `200` |

| `delta.type` | Payload | Meaning |
|---|---|---|
| `text_delta` | `{text}` | Append to the text block. |
| `input_json_delta` | `{partial_json}` | Append to a `tool_use.input` fragment; parse at `content_block_stop`. |
| `thinking_delta` | `{thinking}` | Append to the thinking block. |
| `signature_delta` | `{signature}` | The integrity signature, delivered **just before** `content_block_stop`. |
| `citations_delta` | `{citation}` | One citation for the text block. |

Unknown event and delta types must be tolerated (versioning policy). A thinking
block opened with `display: "omitted"` sends one empty `thinking_delta` and a
`signature_delta`; the text is redacted but the block still round-trips.

### 7.3 Mid-stream errors

An error can arrive **after** the `200`:

```
event: error
data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}
```

It has the same `error.type` taxonomy as a non-streaming error (§10) but no
HTTP status and no `request_id` in the event. A consumer must handle failure in
two places: the request and the stream.

### 7.4 Recovery

The SDKs can accumulate a stream into the final `Message`. Resuming an
interrupted stream is a client-side strategy: capture the partial text, then
continue — for Claude 4.5 and earlier, by appending the partial text as an
assistant prefill; for 4.6 and later, by sending a user message that asks the
model to continue. Thinking and tool-use blocks cannot be partially recovered;
resume from the last text block.

---

## 8. Usage, prompt caching, and token accounting

### 8.1 The `usage` object

| Field | Type | Meaning |
|---|---|---|
| `input_tokens` | int | **Uncached** input tokens — the tokens *after* the last cache breakpoint. |
| `output_tokens` | int | Output tokens, including thinking. Non-zero even for an empty response. |
| `cache_creation_input_tokens` | int? | Tokens written to the cache this request. |
| `cache_read_input_tokens` | int? | Tokens served from the cache this request. |
| `cache_creation` | `{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`? | The TTL breakdown; sums to `cache_creation_input_tokens`. |
| `output_tokens_details.thinking_tokens` | int | The reasoning share of `output_tokens`; `output_tokens` stays the inclusive, billable total. |
| `server_tool_use` | `{web_search_requests, web_fetch_requests}`? | Server-tool request counts. |
| `service_tier` | `standard` \| `priority` \| `batch`? | Which tier served the request. |
| `speed` | `standard` \| `fast`? | Which speed mode was used. |
| `inference_geo` | string? | Where inference ran. |

> **The total is a sum, not a field.** Total input tokens =
> `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
> Anthropic's `input_tokens` **excludes** cached tokens; OpenAI's
> `prompt_tokens` **includes** them. Folding one into the other without the
> subtraction/addition is the token-class correctness trap (`packages/tokenizer`).

### 8.2 Streaming usage is cumulative

- `message_start.message.usage.input_tokens` is the input count (cache fields
  may be present there too).
- `message_delta.usage` carries **cumulative** counts: `output_tokens` and,
  when applicable, `input_tokens`, `cache_creation_input_tokens`,
  `cache_read_input_tokens`, `output_tokens_details`, `server_tool_use`.
- Never sum deltas. Take the **final observed** value for each field.

### 8.3 Prompt caching

- Mark a breakpoint with `cache_control: {"type":"ephemeral","ttl":"5m"|"1h"}`
  (default `5m`), either on individual blocks (explicit) or once at the top
  level (automatic — the breakpoint follows the last cacheable block).
- Up to **4** breakpoints; automatic caching consumes one of them when both are
  used. More breakpoints cost nothing by themselves.
- The cache is a **cumulative prefix hash** over `tools` → `system` →
  `messages`, up to the breakpoint. A cache write happens **only at a
  breakpoint**; a read walks backward up to **20 blocks** looking for a
  previously written entry.
- Each model/platform has a **minimum cacheable length**; shorter prompts are
  processed uncached with no error. `cache_creation_input_tokens` and
  `cache_read_input_tokens` both zero means "not cached".
- Pricing multipliers: 5-minute write **1.25×** base input, 1-hour write
  **2×**, cache read **0.1×** (with per-model exceptions).
- `max_tokens: 0` pre-warms the cache: the prompt is read, the breakpoint is
  written, and the response returns with empty `content` and
  `stop_reason: "max_tokens"`.
- Changing `tools`, `system`, the message prefix, or the thinking configuration
  invalidates the cache from that point.

### 8.4 Token counting

`POST /v1/messages/count_tokens` accepts the same `model`, `messages`,
`system`, `tools`, `thinking`, etc., and returns:

```json
{ "input_tokens": 2095 }
```

It counts without generating, and is the only correct way to size an Anthropic
prompt (an OpenAI tokenizer is not a substitute).

---

## 9. Stop reasons and refusals

| `stop_reason` | Meaning | Gateway analogue |
|---|---|---|
| `end_turn` | Natural stopping point. | `stop` |
| `max_tokens` | Hit the requested or model maximum. | `length` |
| `stop_sequence` | A custom sequence matched (`stop_sequence` names it). | `stop` |
| `tool_use` | The model invoked one or more tools. | `tool-calls` |
| `pause_turn` | A long-running turn was paused; resend the response as-is to continue. | — (no canonical equivalent) |
| `refusal` | Streaming classifiers intervened for a policy violation. | `stop` (a successful response, not an error) |
| `model_context_window_exceeded` | The model's context window was exceeded. | `length` or an error, depending on policy |

`stop_details` carries structured refusal information (a category and an
optional explanation) when the stop has detail.

> **A refusal is not an HTTP error.** It is a `200` with `stop_reason:
> "refusal"`. A gateway that treats it as an error and fails over would
> circumvent a provider safety control — the design forbids exactly that
> (the request path; `docs/architecture.md` §3).

---

## 10. Errors and rate limits

### 10.1 Envelope

```json
{
  "type": "error",
  "error": {
    "type": "not_found_error",
    "message": "The requested resource could not be found."
  },
  "request_id": "req_011CSHoEeqs5C35K2UUqR7Fy"
}
```

The top-level `type` is always `"error"`; `error.type` is the machine-readable
class; `request_id` matches the `request-id` header. New `error.type` values
may be added over time.

### 10.2 Status codes

| Status | `error.type` | Meaning | Retry? |
|---|---|---|---|
| 400 | `invalid_request_error` | Malformed request, or a customer-set spend limit reached. | No — fix the request. |
| 401 | `authentication_error` | Key malformed, revoked, or expired; or a CORS/retention rejection (the message says so). | No. |
| 402 | `billing_error` | Billing/payment problem. | No. |
| 403 | `permission_error` | The credential may not use the resource. | No. |
| 404 | `not_found_error` | Unknown path/resource/workspace. | No. |
| 409 | `conflict_error` | Concurrent modification or a uniqueness conflict. | After resolving. |
| 413 | `request_too_large` | Over the endpoint's byte limit (§3.4). | No. |
| 429 | `rate_limit_error` | Rate/spend/acceleration limit. | Yes, honour `retry-after`; a spend-cap 429 has **no** `retry-after` and keeps failing. |
| 500 | `api_error` (or `timeout_error`) | Internal failure or server-side timeout. | Yes, exponential backoff. |
| 504 | `timeout_error` | Processing timed out. | Yes; prefer streaming for long requests. |
| 529 | `overloaded_error` | The API is temporarily overloaded across all users. | Yes, with backoff. |

The official SDKs retry transient failures twice by default with exponential
backoff, honouring `retry-after`.

### 10.3 Rate limits

Limits are per organization/workspace and per model class: requests per minute,
input tokens per minute, output tokens per minute, plus an **acceleration
limit** that rejects a sharp usage ramp with `429`. Read the
`anthropic-ratelimit-*` headers (§3.3) rather than guessing.

---

## 11. How this differs from OpenAI Chat Completions

| Concern | Anthropic Messages | OpenAI Chat Completions |
|---|---|---|
| Path | `POST /v1/messages` | `POST /v1/chat/completions` |
| Auth header | `Authorization: Bearer` or `x-api-key` | `Authorization: Bearer` |
| Version header | **`anthropic-version` required** | None (dated model snapshots instead) |
| System prompt | Top-level `system`, not a message role | A `system` message in the array |
| Required parameter | **`max_tokens` required** | Optional (`max_completion_tokens`) |
| Message content | String **or an array of typed blocks** | String or content parts |
| Tools | `tools[]` with `input_schema`; results are `tool_result` blocks | `tools[]` with `function.parameters`; results are `role: "tool"` messages |
| Tool-call id | `toolu_…` in a `tool_use` block | `call_…` in `tool_calls` |
| Reasoning | `thinking` blocks + `signature`; `thinking_delta` in streams | `reasoning_content` / `reasoning_tokens` (provider-specific) |
| Streaming | Named SSE events; **no `[DONE]`**; `message_stop` ends it | `data:` chunks + `data: [DONE]` |
| Usage names | `input_tokens` (excludes cache), `output_tokens`, `cache_*_input_tokens` | `prompt_tokens` (includes cache), `completion_tokens`, `prompt_tokens_details.cached_tokens` |
| Cache control | Explicit `cache_control` breakpoints, 5 m / 1 h TTL | Automatic prefix caching, no per-block control |
| Stop reasons | `end_turn`, `max_tokens`, `stop_sequence`, `tool_use`, `pause_turn`, `refusal`, `model_context_window_exceeded` | `stop`, `length`, `tool_calls`, `content_filter` |
| Errors | `{type:"error", error:{type,message}, request_id}` | `{error:{message,type,param,code}}` |
| Overload signal | `529 overloaded_error` | `503`/`429` depending on provider |

The two wire models are **not** isomorphic. In particular, `cache_control`,
thinking signatures, `tool_result` pairing, and `pause_turn` have no canonical
equivalent in the gateway today — the reason the gateway proxies rather than
translates (`packages/provider`, the Anthropic translation).

---

## 12. The gateway's `/v1/messages` passthrough (as built)

### 12.1 What it is

`POST /v1/messages` forwards the request body to a configured
Anthropic-compatible upstream and relays the response. **Byte-exactness is a
frame-level property, not a blanket promise:** a request or response frame that
no governance step rewrote is relayed unchanged; a frame a guardrail revised is
re-rendered. The gateway does not translate the body into the canonical chat
model, and it does not translate Anthropic events into `StreamChunk`.

The seam is a plain function (`packages/http/src/server.ts`, implemented
by `routes/messages.ts`):

```ts
export type AnthropicPassthrough = (
  body: string,
  headers: IncomingHttpHeaders,
  context?: { readonly scope: RequestScope },
) => Promise<{ status: number; headers: Record<string, string>; body: AsyncIterable<Uint8Array> }>
```

Supplied through `GatewayServerOptions.anthropic`. `aifudogs serve` supplies it
from the registry (`anthropicPassthroughOf`); a host that embeds the server and
omits it gets the `501` envelope.

> **What is byte-exact.**
>
> | Path | Bytes |
> |---|---|
> | LF-framed SSE frame, no inspector rewrote it | identical to upstream |
> | CRLF-framed SSE | frames are re-terminated with LF; frame text is otherwise preserved |
> | A frame a guardrail revised | re-rendered from the revised payload |
> | A stream past the 1 MiB line / 4 MiB frame bound | raw bytes relayed, governance disabled |
> | Non-SSE body, unmodified | identical to upstream |
> | Non-SSE body a guardrail revised | re-serialized JSON |
>
> The governed exception is deliberate (`D-C06-1`); a client that
> requires bit-identical relay must not route through a governed deployment.

### 12.2 The request path

1. **Admission first.** Identity runs against headers only; a refused caller
   mints no request scope and never reaches the body read (D29).
2. **Body read** under the same 32 MB cap as the chat route
   (`DEFAULT_MAX_BODY_BYTES`, R4). Anthropic's own Messages limit is 128 MB
   (§3.4), so the gateway is stricter than the upstream.
3. **Model extraction.** `modelOf(parseJson(raw))` reads `model` from the
   bounded body clone. A body that does not name a string model is `400`.
   The original raw string, not a re-serialized object, is passed onward.
4. **Governance, then authorization and eligibility.** The `request`, `authorize`
   and `egressGuard` phases run for the named model (`GOVERNANCE_PHASES`); a
   guardrail may revise the body before dispatch, and only the fields a rule fired
   on change. The per-model policy predicate and
   `registry.resolve(model, {tenant}, 'chat')` then enforce policy, tenant
   visibility, availability, and chat capability. An unknown or invisible
   model is `404`; a model without chat capability is refused. None of these
   paths dials the passthrough.
5. **Configuration and dispatch.** Only after authorization and model checks
   does an absent passthrough return `501`. Otherwise the call is
   `anthropic(revisedBody, withoutCredential(req.headers), { scope })`.
6. **Closing phases.** After the relay, `complete` prices the request and `audit`
   chains the record; the usage row is built by the same builder the chat route
   uses, so attribution and guardrail facts cannot drift between the two routes.

### 12.3 Header handling

`withoutCredential()` copies the inbound headers and deletes exactly:

- `authorization`
- `x-api-key`
- `cookie`

Everything else is forwarded, including `anthropic-version`,
`anthropic-beta`, `anthropic-workspace-id`, `content-type`, and `traceparent`.
Consequences:

- The **client** chooses the Anthropic API version; the gateway never pins one
  and never injects `anthropic-version` if it is missing. An Anthropic SDK
  sends one; a hand-written client must.
- The caller's credential proves the caller to the gateway. It is not the
  provider's credential and must not travel upstream — forwarding it would hand
  a gateway key (or a session) to a third-party origin.
- The provider credential is attached by the passthrough implementation the
  host supplies, not by the client and not by the gateway core.

### 12.4 Response relaying

- The upstream status and headers are copied verbatim
  (`res.writeHead(upstream.status, upstream.headers)`), so Anthropic's
  `request-id`, `anthropic-ratelimit-*`, and `retry-after` survive.
- The body is streamed chunk by chunk with backpressure: a `write()` that
  returns `false` waits for `drain` (R3).
- **SSE is decoded and inspected, not blindly copied.** The stream is fed to the
  core SSE scanner; each event is inspected by the Messages governance adapters
  (`inspectMessageEvent`) and a `text_delta`/`thinking_delta` is rewritten only when
  an inspector returns a different text. An unchanged frame is written back as its
  exact `event.raw` plus the terminating blank line; a revised frame is rendered
  from the revised payload. CRLF framing is normalised to LF. There is still no
  heartbeat injection, no `[DONE]` insertion and no synthetic terminal event — the
  upstream's `message_stop` (or `error`) ends the stream.
- **Bounds fail open to the relay.** A line over 1 MiB or a frame over 4 MiB disables
  governance for the rest of the stream and relays the raw bytes, so a hostile or
  pathological upstream cannot grow the gateway's buffer. The bounded condition is
  observable in the logs; the client still receives every byte.
- **Non-SSE bodies** are buffered under the 32 MB request cap, inspected by
  `inspectMessageJson`, and re-serialized only when an inspector revised them. A
  block becomes a gateway-generated 4xx before any body byte is written.
- An upstream error body is relayed with its own envelope — the Anthropic
  `{type:"error", error:{type,message}, request_id}` shape.

### 12.5 What the route does and does not do

| Concern | Today |
|---|---|
| Canonical usage record | For `text/event-stream`, the terminal usage is folded from the decoded `message_start`/`message_delta` events and emitted only after a complete `message_stop`. It maps uncached + cache-read + cache-write input into canonical `inputTokens`, retaining the cache classes, and the row is built by the shared usage-record builder (attribution + guardrail facts). JSON/non-SSE bodies expose `usage` but never carry `message_stop`, so the fold does not complete and no row is written — the behaviour inherited from the replaced observer. |
| Chunk waterfall | **Adapted, not bypassed.** `streamChunk` inspectors see decoded `text_delta`/`thinking_delta` events through `inspectMessageEvent`; other event types (including `input_json_delta`) are not chunk-inspected. The generic `runChunkWaterfall` is not used on this route. |
| Health/metrics | The request is counted; a completed terminal usage fold contributes usage metrics. |
| Guardrails | Applied through the same `request`/`authorize`/`egressGuard` phases as chat, plus event-level inspection. A revision rewrites only the affected frame/body; a block ends the stream with an Anthropic error frame. |
| Model registry | The named model is resolved with tenant visibility and the `chat` capability; the per-model policy predicate is applied before dispatch. The resolved target is an eligibility gate only—the passthrough still receives the requested model and the (possibly revised) body. |
| Tier resolution | Not applicable — the body carries an exact model. |
| Pricing | The `complete` phase runs after the relay, so the usage row is priced when a rate card/pricing plugin is configured; an unpriced model stays honestly unpriced. |
| Retry / failover | None at this layer. A transport error thrown by the passthrough implementation becomes a gateway-generated error; the upstream's own status, headers, and body (including its `5xx`) are relayed as-is. |
| Request parameters | Passed through untouched — including `temperature`/`top_p`/`top_k` on older API versions, and any beta field. |

### 12.6 Error-shape compatibility

This is the sharp edge for an Anthropic SDK client:

- If the request is **relayed**, the error envelope is Anthropic's own.
- If the gateway **refuses first** — including authentication, policy,
  registry, body, configuration (`501`), and pre-response transport failures —
  it uses Anthropic's error envelope:

```json
{ "type": "error", "error": { "type": "permission_error", "message": "…" } }
```

The HTTP status is retained. A wrong-method `405` remains the generic gateway
protocol response; after upstream headers have been sent, a stream failure can
only end the already-started response and is not rewritten.

---

## 13. Mapping to the canonical model (for a future translator)

No translator exists. If one is written, this is the mapping it must implement;
each row names the trap.

### 13.1 Streaming

| Anthropic event | Canonical chunk | Trap |
|---|---|---|
| `content_block_delta` / `text_delta` | `{type:'text-delta', index, text}` | `index` is the content-block index, not a choice index. |
| `content_block_delta` / `thinking_delta` | `{type:'reasoning-delta', index, text}` | Reasoning is billed at the output rate and is exempt from ordinary content rules. |
| `content_block_start` (`tool_use`) + `input_json_delta` | `{type:'tool-call-delta', index, id, name?, argumentsDelta}` | The id and name arrive **once**, in `content_block_start`; deltas carry only `partial_json`. |
| `message_start` usage + `message_delta` usage | `{type:'usage', usage}` | **Cumulative** — take the final values; never sum. `message_start` carries input; `message_delta` carries the final output. |
| `message_stop` | `{type:'finish', reason}` | Map `stop_reason` per §9; a `refusal` is a normal finish, not an error. |
| `ping` | — | Drop. It is a transport keep-alive. |
| `error` (mid-stream) | `{type:'finish', reason:'error', error}` | The `200` already started; the canonical terminal frame is the only legal ending. |
| `signature_delta`, `citations_delta` | — | No canonical field. Dropping them is lossy; a translator cannot round-trip a thinking block without storing the signature out of band. |

### 13.2 Usage

| Anthropic field | Canonical `TokenUsage` | Trap |
|---|---|---|
| `input_tokens` | part of `inputTokens` | **Excludes** cached tokens. |
| `cache_read_input_tokens` | `cacheReadTokens` | `inputTokens` must **include** it (canonical semantics, matching OpenAI's `prompt_tokens`). |
| `cache_creation_input_tokens` | `cacheWriteTokens` | The only wire source of the cache-write class in the whole gateway. |
| `output_tokens` | `outputTokens` | Already includes thinking. |
| `output_tokens_details.thinking_tokens` | `reasoningTokens` | Observability only; do not add it to `outputTokens` again. |
| `cache_creation.{ephemeral_5m,ephemeral_1h}_input_tokens` | — | A translator that needs the 1.25×/2× split must keep it; the canonical type has one write class. |
| `service_tier`, `speed`, `inference_geo` | — | No canonical field; needed for chargeback of priority/batch tiers. |

The worked arithmetic, per the accounting package's own normalizer:

```text
inputTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
```

`normalizeUsage('anthropic', raw)` already does the disjoint-class version of
this (`input` = uncached, `cacheRead`, `cacheWrite`, `output`), and
`canonicalFromClasses()` recombines it into the canonical shape. Two gaps in
that path today:

- `normalizeUsage` sets `reasoning: 0` for the Anthropic shape; it does not read
  `output_tokens_details.thinking_tokens`.
- The Anthropic **known-key set** covers `input_tokens`, `output_tokens`,
  `cache_creation_input_tokens`, `cache_read_input_tokens`, `total_tokens`,
  and `server_tool_use`. A current usage block may also carry `cache_creation`,
  `output_tokens_details`, `service_tier`, `speed`, and `inference_geo`; the
  schema check would report those as unknown. Extend the set before trusting a
  live Anthropic upstream.

### 13.3 Request side

There is no canonical representation for:

- `cache_control` breakpoints (the cache plugin owns cache policy separately).
- Thinking configuration and `signature` round-tripping.
- `tool_result` blocks paired to `tool_use` (the canonical `ChatMessage` has a
  flat `toolCallId` on a `tool` message, which is a lossy analogue).
- `pause_turn`, containers, server tools, citations, images/documents (the
  canonical `ChatMessage.content` is a string).
- `max_tokens` (not in `GatewayRequest` at all).

That list is the argument for keeping the passthrough: a translator today would
silently drop most of the protocol's value.

---

## 14. Open questions for the gateway

| # | Question | Current answer |
|---|---|---|
| A1 | **Passthrough or translate?** | Passthrough. The lossy fields in §13.3 are the reason; revisit when the guardrail plugin needs to cover Anthropic traffic. |
| A2 | **Should `/v1/messages` produce a ledger record?** | **Yes.** The decoded SSE events are folded for usage (`message_start`/`message_delta`, emitted only after `message_stop`) and the row is built by the shared usage-record builder. JSON/non-SSE bodies never carry `message_stop`, so they remain unrecorded; a stream past the line/frame bound disables governance and records no usage rather than inventing one. The emitted record is authoritative and unestimated, and the `complete` phase prices it when a rate card is configured. |
| A3 | **Should the route consult the registry?** | **Yes.** The model must resolve for the authenticated tenant with `chat` capability and pass the per-model policy predicate before the passthrough is called. The raw body and model are still forwarded unchanged. |
| A4 | **Error-envelope compatibility.** | **Resolved.** Gateway-generated refusals use `{type:"error", error:{type,message}}` with the gateway's status preserved, including auth, policy, registry, and configured `501` failures. Upstream responses are relayed frame-for-frame unless a guardrail revised them (§12.1); method `405` is the documented generic-protocol exception. |
| A5 | **Version pinning.** | The client's `anthropic-version` is forwarded; the gateway does not validate or pin one. That is maximum compatibility and minimum control. A governed deployment may want an allowlist. |
| A6 | **Beta headers.** | Forwarded unvalidated. A beta feature can change the wire under the gateway without the gateway noticing. |
| A7 | **Body cap.** | 32 MB gateway vs 128 MB Anthropic. A large-document request the upstream would accept is refused by the gateway with `400` (not `413`). Align the cap or document the lower one as policy. |
| A8 | **`count_tokens`.** | Not served. A client that sizes prompts (Claude Code does) needs it; today it must call the upstream directly or guess. |
| A9 | **Batch.** | Not served; the Batch API is a 50% discount and is entirely absent (§2, `docs/architecture.md` §3). |
| A10 | **Cache-write billing.** | Terminal SSE usage now carries `cacheWriteTokens` into the canonical usage record. It is not priced on this passthrough because the `complete`/pricing phase is bypassed; the 1.25×/2× Anthropic multipliers remain unapplied here. |

---

## 15. Sources

| Topic | Source | Retrieved |
|---|---|---|
| Messages request/response, content blocks, streaming events, usage, errors | `https://platform.claude.com/docs/en/api/messages` | 2026-11-12 |
| Streaming event flow, delta types, error events, recovery | `https://platform.claude.com/docs/en/build-with-claude/streaming` | 2026-11-12 |
| Prompt caching: breakpoints, TTL, lookback, multipliers, `usage` fields | `https://platform.claude.com/docs/en/build-with-claude/prompt-caching` | 2026-11-12 |
| Thinking: adaptive vs manual, `budget_tokens`, display | `https://platform.claude.com/docs/en/build-with-claude/extended-thinking` | 2026-11-12 |
| Errors: status table, envelope, request ids, size limits | `https://platform.claude.com/docs/en/api/errors` | 2026-11-12 |
| Rate limits and `anthropic-ratelimit-*` headers | `https://platform.claude.com/docs/en/api/rate-limits` | 2026-11-12 |
| API versions (`2026-10-21`; `temperature`/`top_p`/`top_k` removed) | `https://platform.claude.com/docs/en/api/versioning` | 2026-11-12 |
| Authentication headers and response headers | `https://platform.claude.com/docs/en/api/overview` | 2026-11-12 |
| Wire types (`Usage`, `MessageDeltaUsage`, `StopReason`, content blocks, `ToolChoice*`) | `github.com/anthropics/anthropic-sdk-python` → `src/anthropic/types/` | 2026-11-12 |
| Gateway implementation | `packages/http/src/server.ts` (`handleMessages`, `AnthropicPassthrough`, `withoutCredential`) | 2026-11-12 |
| Gateway usage normalization | `packages/accounting/src/usage.ts` (`normalizeUsage('anthropic', …)`) | 2026-11-12 |

**Version caveat.** Anthropic's versioning policy permits new enum values and
new event types within a version. This document is accurate for the version
named in §3.2 at the retrieval date; a later event type or field is an addition,
not a contradiction, unless the version header changes.

---

*End of document.*
