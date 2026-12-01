# @aifudogs/gateway-tokenizer

Global pre-flight token estimation for the `aifudogs` gateway. One deployment
setting selects the estimator; the encoder is constructed once at boot, never
per request.

## Modes

| Mode | Implementation | Use |
|---|---|---|
| `heuristic` (default) | `core.estimateTokens` — CJK characters 1:1, non-CJK `ceil(chars / 4)` | No dependency, no model data, air-gap safe. Gates and savings ratios stay estimates (AP3). |
| `local` | `gpt-tokenizer` with `o200k_base` (or `cl100k_base`) | Higher fidelity for OpenAI-compatible prompts; pure JS, synchronous, no WASM init on the hot path. |
| `provider` | Anthropic `/v1/messages/count_tokens` client | **Interface and base code only in this cycle.** Configuring it fails startup loudly; `compress` runs before `route`, so no per-request provider credential exists yet. |

## Contract

```ts
import { createSyncTokenizer, createAnthropicCountClient } from '@aifudogs/gateway-tokenizer'

const counter = createSyncTokenizer({ mode: 'local' })
const tokens = counter.count(text) // synchronous; encoder built once

// Base code, not wired into serve.ts:
const client = createAnthropicCountClient({ apiKey, model })
const exact = await client.count(text) // throws on non-2xx / malformed body / transport failure
```

`createSyncTokenizer` throws a `RangeError` naming `tokenizer.provider` when
that mode is configured, so a deployment cannot silently run a different
estimator from the one it asked for (AP8).

## Billing truth

None of these numbers are billed. The provider's `usage` block remains the
accounting authority (AP3); every count from this package is a pre-flight
estimate used for `minTokens` gates, savings ratios and cache planning.
