# @aifudogs/gateway-compression

C1 stage 1 prompt compression for the `aifudogs` gateway. Deterministic,
type-aware elision of the **live zone** — the last user/tool message — with no
model, no network call, and no worker thread.

## Why stage 1

The design's stage 2 (`@atjsh/llmlingua-2`) is a learned token classifier that
needs an optional dependency, a ~57 MB model, an ONNX runtime, and a worker
pool. Stage 1 captures the dominant savings first: tool outputs, logs, JSON
arrays, and duplicated lines. It is the design's own default and the shape
Headroom (Apache-2.0) ships as its default path.

## The live-zone rule

The compressor never mutates the system prompt, tool definitions, or older
turns. Those are the provider's KV-cache hot zone; rewriting them would trade a
reliable cache hit for a speculative token reduction. The `compress` phase runs
before `cacheLookup`, so the prefix identity is computed over the final bytes,
but the prefix is unchanged.

## What it does

| Content | Behaviour |
|---|---|
| JSON array/object | Keeps first/last items, all error/signal items, and a parseable omission marker; compacts whitespace |
| Log output | Keeps first/last lines, errors/warnings, stack traces, and their continuation; elides the rest with a line marker |
| Plain text | Drops exact duplicate lines (8+ chars) and collapses blank runs |
| Source code | Left unchanged — every token is load-bearing in stage 1 |

The pass applies only when the live zone is at least `minTokens` and the
saving clears `minSavings`. Otherwise the original messages are returned
unchanged with a stable `reason`.

## Failure reasons

A rewrite that does not happen is a named state, never an empty result. The
reason vocabulary is closed; `CompressionReason` in `src/types.ts` is its type
owner and `src/compress.ts` is its only producer.

| Reason | When |
|---|---|
| `reason: 'stage-off'` | the profile sets `stage: 'off'`, so no `compress` producer is registered and nothing is rewritten |
| `reason: 'no-live-zone'` | the last message is not a `user`/`tool` message, so there is no live zone to touch |
| `reason: 'below-min-tokens'` | the live zone is under `minTokens` |
| `reason: 'no-savings'` | the content is code-like or otherwise incompressible |
| `reason: 'below-min-savings'` | a rewrite exists but saves less than `minSavings` |

A thrown error is caught by the plugin, recorded as
`applied: false, degraded: true` with one of these reasons, and the request
passes through unchanged (AP8).

## Contract

```ts
import { compressMessages, resolveProfile } from '@aifudogs/gateway-compression'

const { messages, result } = compressMessages(request.messages, {
  profile: resolveProfile({ minTokens: 500 }),
})
```

`resolveProfile` refuses values this stage cannot honour (`learned` /
`abstractive` / `safety-aware`, `after-prefix-hash`, `sharedCacheEligible: true`)
rather than silently falling back.
