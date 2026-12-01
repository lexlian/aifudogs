# Runbook — the end-to-end load harness

The harness answers one question the rest of the suite cannot:
**what does a sustained chat workload do to the real gateway, and which plugin
or phase is the p90 bottleneck?**

It is not a microbenchmark. `scripts/bench-gateway.ts` measures the in-process
plugin runtime over synthetic chunks; it never opens a socket, never speaks
SSE to a client, and never waits on a model. The load harness drives the
opposite end: a mock OpenAI-compatible client sends real HTTP requests to a
real `WebServer` + `defineGatewayServer` on an ephemeral port, which dispatches
to a **local oMLX gemma model**. Everything between the client and the model is
the production path.

| Piece | File | What it is |
|---|---|---|
| Harness library | [`tests/integration/load/harness.ts`](../../tests/integration/load/harness.ts) | `PhaseAggregator`, `runLoad`, `writeReport`, `compareToBaseline`, `percentile`, `renderMarkdown` |
| Live suite | [`tests/integration/load-omlx.spec.ts`](../../tests/integration/load-omlx.spec.ts) | Gated by `AIFUDOGS_LOAD_E2E=1`; client → gateway → oMLX |
| Self-test | [`tests/integration/load-harness.spec.ts`](../../tests/integration/load-harness.spec.ts) | Ungated; proves an injected plugin delay raises that plugin's p90 |

## 1. Prerequisites

| Requirement | Detail |
|---|---|
| Node | ≥ 24.9 (`engines.node`; the repo runs on Node's native type stripping) |
| pnpm | The workspace layout; `pnpm install` once |
| oMLX | Listening at `http://127.0.0.1:8000/v1` with a chat model loaded |
| API key | oMLX requires one; pass it as `AIFUDOGS_LOCAL_LLM_KEY` |
| Model id | Auto-picked from `/v1/models` (a gemma/chat id); set `AIFUDOGS_LOCAL_LLM_MODEL` to force one |
| Docker | **Not needed.** The gateway runs in-process; only the model is external. |
| Redis | Not needed for this suite. |

The harness bootstraps the same way `local-llm.spec.ts` does: `WebServer` on
port 0, a `ModelRegistry` with one chat descriptor, the OpenAI-compatible
dispatch, and `onUsage`. It also registers the rest of the first-party set with
in-memory/test doubles — a budget snapshot plus the runtime state service, an
in-test rate card, and an `AuditChain` — so the `budget`, `complete` and `audit`
phases contribute real rows. It does not read `gateway.config.yaml`, and it does
not start the CLI.

Confirm the model server before blaming the harness:

```bash
curl -s http://127.0.0.1:8000/v1/models \
  -H "Authorization: Bearer $AIFUDOGS_LOCAL_LLM_KEY" | jq -r '.data[].id'
```

The id that prints must match `AIFUDOGS_LOCAL_LLM_MODEL`. A missing or
non-chat catalogue fails the run (see §8).

## 2. Running it

**The live run.** Two to three minutes of sustained traffic against the model:

```bash
AIFUDOGS_LOAD_E2E=1 \
AIFUDOGS_LOCAL_LLM_KEY=sk-... \
pnpm run perf:omlx
```

`AIFUDOGS_LOCAL_LLM_URL` and `AIFUDOGS_LOCAL_LLM_MODEL` are optional; the
defaults are the oMLX defaults above. The suite skips when the flag is unset.
With the flag set and no reachable chat model it **fails loudly** — a skip
would hide a broken nightly, which is the same rule the Redis, Keycloak and L7
suites follow.

**The self-test.** No model, no network, seconds to run:

```bash
pnpm run load:selftest
```

It injects a synthetic delay into one plugin and asserts that plugin's p90
moves, while its neighbours' do not. It is the proof that the detector works:
a passing live run is only evidence if the harness can fail.

Both scripts are thin `vitest run <file>` wrappers, so every vitest flag works:
`pnpm run perf:omlx -- --reporter=verbose`, `-t 'sustains the configured concurrency'`.
`perf:omlx` and `load:omlx` are the same suite; the second is kept as an alias.

## 3. Environment

| Variable | Meaning | Default |
|---|---|---|
| `AIFUDOGS_LOAD_E2E` | Enables the live suite. Unset → skip; set and no model → fail. | unset (skip) |
| `AIFUDOGS_LOCAL_LLM_URL` | oMLX OpenAI-compatible base URL | `http://127.0.0.1:8000/v1` |
| `AIFUDOGS_LOCAL_LLM_KEY` | API key for the model server | unset (the run fails loudly) |
| `AIFUDOGS_LOCAL_LLM_MODEL` | Model id to request | auto-pick a gemma/chat model from `/v1/models`; set to force one |
| `AIFUDOGS_LOAD_DURATION_SEC` | Wall-clock run window | `180` |
| `AIFUDOGS_LOAD_CONCURRENCY` | Parallel conversations (workers) | `8` |
| `AIFUDOGS_LOAD_MIN_REQUESTS` | Minimum completed chats before the run is meaningful | `100` |
| `AIFUDOGS_LOAD_REPORT` | Report base path; `.json` and `.md` are appended | `data/load-omlx-<timestamp>` |
| `AIFUDOGS_LOAD_BASELINE` | Baseline JSON for the relative gate | `data/benchmarks/load-omlx-baseline.json` |

Streaming and non-streaming alternate by worker index, so both wire paths are
covered in one run. Each worker drives a multi-turn conversation; an in-flight
request is allowed to finish after the window closes, which is why the gate
window is a range (120–180 s) rather than an exact stop.

## 4. Reading the report

Every run writes two files at the same base path, and prints a one-screen
summary first: totals and clean rate, request latency, heap, and the slowest
five `(plugin, phase)` rows by p90.

- `<base>.json` — the machine gate. Stable field names; the only input to
  `compareToBaseline`.
- `<base>.md` — the human table. Rendered by `renderMarkdown`.

### 4.1 The JSON

| Field | Meaning |
|---|---|
| `startedAt`, `finishedAt`, `durationMs` | The measured window, in ISO instants and milliseconds |
| `requests` / `completed` / `failed` | Recorded chats; HTTP-200 responses; transport or non-200 failures |
| `validationFailures` | HTTP-200 responses whose payload broke the wire contract |
| `cleanRate` | `(completed - validationFailures) / requests` — the clean-response share |
| `requestLatency` | Client send → final byte: `p50`, `p90`, `p99`, `max` in ms |
| `throughputPerSec` | Recorded chats per measured second |
| `phases[]` | One row per `(plugin, phase, outcome)`: `plugin`, `phase`, `outcome`, `count`, `errors`, and `p50`/`p90`/`p99`/`max` duration in ms |
| `usage` | The provider usage the harness observed on the wire: `records`, `totalTokens`, `estimated` |
| `heapDeltaBytes` | Heap growth from aggregator construction to the summary |
| `run` | Metadata: `generatedAt`, `model`, `baseUrl`, `concurrency`, `requestedDurationMs`, `minRequests`, optional `maxRequests` and `commit` |

The field names above are the report's contract: `compareToBaseline` reads
them, so a rename is a harness change that updates this table in the same
commit.

`phases[]` is bounded by **O(plugin × phase)** — the aggregator keeps one
histogram per key, not one `PhaseSpan` per request. A run of 10,000 requests
and a run of 100 cost the same span memory; a report whose row count grows with
request count is a bug, not a busy run.

### 4.2 The markdown table

Same numbers, grouped for scanning. Read it in this order:

1. **Requests** — is `cleanRate` ≥ 0.99 and did `completed` clear the minimum?
   If not, stop; per-phase percentiles over a failing run describe the failure,
   not the gateway.
2. **Per phase** — the `p90` column, sorted. The top row is the answer to
   "which plugin is the bottleneck". `outcome` must be `ok` throughout (see
   §5); an `errors` count next to a non-`ok` outcome is the failure the run
   exists to catch.
3. **Request latency** — `p90` against the 30 s ceiling. It is deliberately
   loose; see §6.
4. **Throughput and heap** — a sustained rate and a flat heap. A climbing heap
   delta over two runs of the same duration is the signal, not one absolute
   number.

## 5. The pass criteria

The live suite asserts all of the following:

| Criterion | Threshold |
|---|---|
| Completed chats | ≥ `AIFUDOGS_LOAD_MIN_REQUESTS` (100) in a 120–180 s window |
| Clean responses | ≥ 99% |
| Phase outcomes | every aggregated outcome is `ok` |
| Request p90 | < 30 s |
| Memory | bounded heap delta; span rows O(plugin × phase), not O(request) |
| Baseline | relative gate against a recorded baseline (see §6) |

The first run has no baseline, so it **records numbers and does not fail on
absolute performance**. It still enforces correctness: minimum count, clean
rate, outcomes, and a p90 ceiling loose enough that model jitter cannot trip
it. A run that fails correctness is not a baseline candidate.

## 6. Recording a baseline and the gate

A baseline is a JSON report that has been reviewed and is stable enough to
compare against. Recorded baselines live in `data/benchmarks/`; the default
lookup is `data/benchmarks/load-omlx-baseline.json`.

1. Run the harness twice on a quiet machine (no other model traffic, laptop on
   power). Two runs, not one — a single run cannot tell a regression from a
   cold cache.
2. Check the markdown: `cleanRate` 1.0, every outcome `ok`, and the two runs'
   request p90 within noise of each other.
3. Copy the JSON to the baseline path:

   ```bash
   cp data/load-omlx-2026-11-13T10-00-00.json data/benchmarks/load-omlx-baseline.json
   ```

4. Commit it with the runbook or the change that motivated it. A baseline
   without a recorded date and model id is not reviewable.

**How `compareToBaseline` decides.** The gate is **relative**:
`current.p90 > 1.5 × baseline.p90` **and** `current.p90 > baseline.p90 + 5 ms`,
keyed by `(plugin, phase)`. The absolute `+5 ms` margin is the noise floor: a
sub-millisecond phase cannot be compared meaningfully across machines and
scheduler states, so a 1 ms row must exceed 6 ms before it trips. The gate
covers the intersection of the two runs: a row absent from the baseline is
ignored (a new plugin has no history), and a baseline row missing from the
current run is ignored too (it may have been deliberately removed). The
markdown table is the place to notice a disappeared row.

An absolute p90 gate would fail on a laptop under load. The relative gate
fails on *"this plugin got half again as slow as it was"*, which is the
regression that matters.

## 7. Anti-flake

The model is the noisy part. It shares a GPU with the desktop, its prompt
evaluation time varies with KV-cache state, and a long generation is not a
gateway cost at all.

- **Warm-up.** The harness's first requests are slower (model load, JIT, TCP).
  Worker conversations run for the full window; the reported percentiles cover
  the steady state, not the first request.
- **Model jitter is expected.** Request p90 < 30 s is a ceiling, not a target.
  It catches a hang or a collapsed pipeline; it does not catch a 20% slowdown,
  and should not.
- **The relative gate is the regression detector.** Per-plugin p90 is mostly
  gateway work, so 1.5× is meaningful there even when absolute latency moves.
- **The self-test is the detector proof.** `load-harness.spec.ts` injects a
  known delay and asserts the affected plugin's p90 rises. If that test ever
  fails, the live gate's green is meaningless — fix the harness before
  trusting the run.
- **Compare like with like.** Same model id, same concurrency, same duration,
  same machine class. A baseline recorded at concurrency 8 does not gate a run
  at 32.

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `AIFUDOGS_LOAD_E2E=1` set, suite fails immediately with a missing-prerequisite message | No chat model answered `/v1/models` within the probe timeout | Start oMLX; check `curl .../v1/models`; the failure is deliberate (§2) |
| 401 from the model server | `AIFUDOGS_LOCAL_LLM_KEY` unset or stale | oMLX requires a key; export it in the same shell |
| 404 / "model not found" | `AIFUDOGS_LOCAL_LLM_MODEL` does not match the id the server advertises | Use the exact id from `/v1/models`; common mismatches are the quantisation suffix (`-4bit` vs `-4bit-mlx`), case, and the repo-style prefix (`mlx-community/...`) |
| Run finishes but `completed` < 100 | Window too short for the model, or concurrency too low | Keep the 120–180 s range and raise `AIFUDOGS_LOAD_CONCURRENCY`; do not lower the minimum to make it green |
| `cleanRate` < 0.99 with `finish_reason` errors | The model truncated or the stream terminated early | Inspect the markdown's request section; a single bad worker usually means one conversation outgrew the context |
| Errors on one phase only | A plugin is throwing under concurrency | That is a real finding: the `errors` column names the plugin; take it to the owning package |
| Heap delta large on the first run only | Cold caches, JIT, the model's own memory | Compare the second run; one absolute number is not a leak |
| Baseline gate fails on every row | Baseline from another concurrency/model/machine | Re-record on this class (§6), do not widen the multiplier |
| `pnpm run load:selftest` fails | The aggregator no longer detects an injected delay | Harness bug, not a gateway bug; the live gate cannot be trusted until it passes |
| The key is valid with `curl`, but the suite says no model answered | The probe injects the key through `credentialHeaders`; passing `apiKey`/`credential` directly makes the adapter refuse the request (`invalid_request`), which the probe reports as "no model" | Keep the key in `AIFUDOGS_LOCAL_LLM_KEY`; do not add `apiKey` to the dispatch/probe options |

## 9. Tested evidence

| Claim | Test |
|---|---|
| Sustained client → gateway → oMLX load; per-plugin/phase p50/p90/p99; bounded memory; report artifacts | [`tests/integration/load-omlx.spec.ts`](../../tests/integration/load-omlx.spec.ts) |
| An injected plugin delay raises that plugin's p90 and leaves its neighbours alone | [`tests/integration/load-harness.spec.ts`](../../tests/integration/load-harness.spec.ts) |
| The harness is not a microbenchmark: the added-cost budget stays with `bench-gateway` | [`scripts/bench-gateway.ts`](../../scripts/bench-gateway.ts) |

### 9.1 Reference run (2026-11-13)

Local oMLX, `gemma-4-e4b-it-4bit`, 8 workers, 120 s, through the documented key:

| Metric | Value |
|---|---|
| Requests | 2,435 completed, 0 failed, 0 validation failures |
| Clean rate | 1.0 |
| Request p50 / p90 / p99 | 385 / 437 / 466 ms (max 526 ms) |
| Throughput | 20.2 req/s |
| Phase rows | **9** — auth, cacheLookup, route, request, egressGuard, budget, complete ×2 (budget settlement and pricing), audit |
| Sum of phase p50 / p90 / p99 | 0.242 / 0.374 / 0.571 ms |
| Heap delta | 37.6 MiB |

| Plugin | Phase | p50 | p90 | p99 |
|---|---|---:|---:|---:|
| audit.chain | audit | 0.067 ms | 0.094 ms | 0.126 ms |
| budget.limits | budget | 0.038 ms | 0.050 ms | 0.080 ms |
| budget.limits | complete | 0.011 ms | 0.015 ms | 0.021 ms |
| cache.lookup | cacheLookup | 0.016 ms | 0.022 ms | 0.038 ms |
| guardrail.tier-a | egressGuard | 0.026 ms | 0.055 ms | 0.094 ms |
| guardrail.tier-a | request | 0.035 ms | 0.065 ms | 0.097 ms |
| identity.api-key | auth | 0.016 ms | 0.024 ms | 0.041 ms |
| pricing.rate-card | complete | 0.026 ms | 0.036 ms | 0.052 ms |
| route.registry | route | 0.008 ms | 0.012 ms | 0.022 ms |

The composition wires the real first-party set with in-memory/test doubles
for the three phases that normally need a control plane: a signed-shaped budget
snapshot with one unit limit and the runtime's state service, an in-test rate
card, and an in-memory `AuditChain`. That is enough to measure the handlers;
it is not a claim that the control-plane integration was exercised.

This is evidence that the harness works against the real model; it is **not** a
committed baseline. One run on one machine is not a stable reference, and a
baseline is recorded only after two quiet runs agree (§6).

## 10. Not covered

- **No shared model on CI.** Like `local-llm`, the live suite is `local-only`
  until a shared oMLX endpoint exists; the nightly job is proposed, not wired.
- **No soak.** 2–3 minutes proves sustained behaviour, not a 4-hour leak; that
  remains `tests/resilience` (not built).
- **No multi-instance or edge path.** This is one gateway process, no nginx,
  no Redis. The L7 suites own that axis.
- **No absolute SLO gate.** The planned ceilings are ceilings, not objectives.
  A real latency SLO needs a fixed machine class and a stable model endpoint,
  neither of which the repository has today.
