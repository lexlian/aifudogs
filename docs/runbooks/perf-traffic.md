# Runbook — performance traffic utility

**Status:** Utility implemented (`scripts/perf-traffic.ts`, `tests/perf/lib/*`; landed in `ce89cad`,
with the declared-cache-regime, corpus and regime-gate interface landing on
2026-11-20); this runbook documents the shipped CLI. The interface grew out of an upstream-seam
design that also stated criteria which are not implemented — the gaps are called out below.
Update this runbook in the same commit as any interface change.

The utility drives a **running gateway** over HTTP with production-shaped traffic: many calls,
stream and non-stream mixes, duplicate/cache-control prompts, coding-agent tool rounds, and
token/dollar stop conditions. It is the traffic driver; a **mock upstream** sits behind the gateway
so no GPU or paid API key is needed for load runs.

---

## 1. Upstreams

| Kind | Implementation | When |
|---|---|---|
| `llmsim` (default) | In-process `llmsim@0.9.0` (MIT, prebuilt native binding) | Realistic TTFT/ITL, token-accurate usage, scripted multi-turn tool calls, error injection |
| `inline` | Zero-dependency HTTP stub in `tests/perf/lib/inline-stub.ts` | CI without the native binding; it has an internal hostile/malformed-SSE mode, but no CLI flag reaches it |

`--upstream auto|llmsim|inline` (default `auto`): `auto` starts `llmsim` and falls back to `inline`
with a visible `{"type":"upstream","event":"fallback",...}` event (AP8). An explicit `llmsim` that
cannot start is a hard failure. The selected kind and version are recorded in every report; never
compare a baseline across different upstream kinds.

**Live-gateway caveat.** `--upstream` starts the mock server, but an **already-running** gateway
keeps dispatching to whatever its registry says (e.g. oMLX). To actually load llmsim through a
live gateway, write a temp registry whose provider `baseUrl` is the reported `sim.openaiBaseUrl`
(`http://127.0.0.1:<port>/openai/v1`) and restart the gateway before the run. The in-process tier
passes that base URL directly to the test composition and needs no restart. A live run without
this step still exercises the driver, TTFT/ITL and the gateway phases, but not llmsim's tool-call
scenarios.

Scenario JSON files are vendored at `tests/perf/fixtures/llmsim-scenarios/` — the npm package does
not ship them. llmsim only reports `cached_tokens` for prompts of **1,024+ tokens**, so the
`duplicate` scenario uses a long shared prefix.

---

## 2. Commands

```bash
pnpm run perf:traffic -- --help
pnpm run perf:traffic -- --list-scenarios
pnpm run perf:traffic -- --schema                       # JSON Schema of the machine envelope

# Plain chat: 500 calls, half streaming
pnpm run perf:traffic -- chat --count 500 --stream-ratio 0.5 --duration 60

# Cache control: 300 calls, 120 exact duplicates from a 1024-token prefix pool
pnpm run perf:traffic -- duplicate --count 300 --duplicates 120 --prefix-tokens 1024

# Coding agent: 40 sessions with MCP-shaped tools and a llmsim scenario marker
pnpm run perf:traffic -- agent --sessions 40 --turns 8 --upstream llmsim

# Spend/token target with a safety cap
pnpm run perf:traffic -- spend --target-tokens 200000 --target-usd 5 --max-calls 5000

# Production-like weighted mix, including admin endpoints
pnpm run perf:traffic -- mixed --weights 'chat=.5,duplicate=.2,agent=.2,admin=.1'

# Machine/agent use
pnpm run perf:traffic -- --format json chat --count 50 --seed 42
pnpm run perf:traffic -- --format json --dry-run agent --sessions 2

# Declared cache regimes: cold busts both layers, warm reuses the L0 prefix
pnpm run perf:traffic -- chat --count 50 --cache-regime cold --prefix-shape shared
pnpm run perf:traffic -- chat --count 50 --cache-regime warm --prefix-shape shared
pnpm run perf:traffic -- chat --count 50 --cache-regime mixed --cache-repeat-rate 0.2

# Real prompt corpus (deployment material, gitignored; --corpus-size bounds reuse)
pnpm run perf:traffic -- chat --count 300 --corpus data/prompts/prompts.csv --corpus-size 200
pnpm run perf:traffic -- duplicate --count 300 --cache-regime cold --prefix-shape shared \
  --corpus data/prompts/prompts.csv
```

`duplicate` always draws its bodies from the corpus's `long` band — a short prompt can never be a
cacheable prefix — so `--prompt-class` has no effect on that scenario.

### Global flags

| Flag | Meaning | Default |
|---|---|---|
| `--base-url` | Running gateway base | `http://127.0.0.1:8080` |
| `--control-url` | Control plane base, used only by the `budget` scenario's provisioning | `http://127.0.0.1:9080` |
| `--key` / `AIFUDOGS_KEY` | Gateway virtual key | required |
| `--model` | Gateway-facing model | `gpt-4o-mini` |
| `--models` | Comma-separated model pool; one is picked per call from the seeded RNG (overrides `--model`) | `--model` value |
| `--concurrency` | Parallel workers | 8 |
| `--duration` | Run window, seconds | 60 |
| `--seed` | Reproducible corpus selection, nonces, markers, sampling | `1` (or `PERF_SEED`) |
| `--upstream` | `auto\|llmsim\|inline` | `auto` |
| `--format text\|json`, `--json` | Human or machine output | `text` |
| `--out` | Report base path (`.json` + `.md`); **unset means no report file is written** — stdout only | unset |
| `--error-mix` | Inject bad-key 401s; with llmsim also inject upstream 429/5xx/timeout (default clean) | off |
| `--max-calls` | Safety cap | none |
| `--dry-run` | Print planned calls without sending | off |
| `--validate` | Preflight key/model/upstream reachability, then exit | off |
| `--marker` | *(hidden — not in `--help`)* Override the upstream scenario marker appended to the first user message of each `agent` session | generated from the upstream + `--seed` |

`--models` and `--marker` are accepted by the CLI but omitted from `--help`. Matching `PERF_*`
environment variables supply the defaults when a flag is absent: `PERF_BASE_URL`,
`PERF_CONTROL_URL`, `PERF_MODEL`, `PERF_CONCURRENCY`, `PERF_DURATION_SEC`, `PERF_SEED`. An explicit
flag wins; the virtual key comes from `AIFUDOGS_KEY` when `--key` is not given.

`--error-mix` does **not** generate gateway 402s or oversized requests. It sets a deterministic slice
of calls to an invalid key (`Bearer sk-invalid-perf-key` → 401) and, when the selected upstream is
llmsim, passes error rates of 5% rate-limit / 2% server-error / 1% timeout to the mock upstream. The
inline stub ignores those rates. A 402 is produced only by a real gateway budget stop and the driver
merely records it (see §4).

### Scenario options — cache regime and corpus

These flags are grouped under "Scenario options" in `--help` (the table above is the global set).
Together they make the run's cache state a **declared, reproducible property of the plan** rather
than an accident of the prompt text (D-PERF-1/D-PERF-2).

| Flag | Meaning | Default |
|---|---|---|
| `--cache-regime cold\|warm\|mixed` | Where the per-request nonce lands, and therefore which cache layer the run defeats | `cold` |
| `--prefix-shape none\|shared` | Whether the conversation carries a stable-prefix region at all | `none` |
| `--cache-repeat-rate F` | `mixed` only: fraction of requests that repeat an earlier one byte-for-byte | `0.1` |
| `--corpus PATH` | Prompt corpus CSV (deployment material, read from an explicit path) | none — built-in templates |
| `--corpus-size N` | How many distinct corpus entries the plan may use | all of them |

`--cache-bust` is **refused** with a named error: a boolean could not say which layer it defeated.
The error names the replacement (`--cache-bust none` ≈ `warm`, `--cache-bust all` ≈ `cold`).

**The corpus format.** `--corpus` reads a CSV with the columns
`act,prompt,for_devs,type,contributor` (the "Awesome ChatGPT Prompts" shape). A dependency-free
parser handles quoted commas and newlines. Prompts are banded by estimated tokens — `short` < 256,
`medium` 256–1023, `long` ≥ 1024 (the provider cache minimum) — and `code` means `for_devs=TRUE`.
`--corpus-size` bounds how many entries a run draws from; selection is a seeded shuffle, so the
same `--seed` selects the same entries. The corpus is **deployment material, not source**: it is
never vendored, and a missing or malformed file is a named failure (`corpus_unreadable` /
`corpus_invalid`), never a silent fallback to a one-prompt run. A corpus is optional — without one,
the historical built-in templates remain the fallback. The dataset used to validate this interface
is `data/prompts/prompts.csv` (1,845 logical rows, gitignored); its format is the one above.

### What each cache regime measures

The gateway has two independent cache layers: **L1**, the response cache, whose key covers the
whole canonical request (so any per-request nonce busts it), and **L0**, the provider's prefix
cache, whose key covers only the stable prefix — the system prompt, tool schema and history
before the last user turn. A nonce in the last user turn busts L1 but not L0.

| Regime | Nonce placement | L0 prefix | L1 | What the run measures |
|---|---|---|---|---|
| `cold` | System message (letters `p`…`q` + 12 hex; cannot match a PII/secret rule) | busted — a distinct prefix per request | busted | cold prefill + full generation; the provider's worst case |
| `warm` | Last user turn only | reused — the stable prefix is byte-identical across calls | busted | production-shaped: prefix reuse with a fresh body |
| `mixed` | As `warm`, plus `--cache-repeat-rate` byte-identical repeats | reused | hit for the repeated fraction | the L1 hit path at a declared rate |

`cold` puts the nonce in the system message so **one** nonce busts both layers. `warm`/`mixed` keep
the system message and every history turn byte-stable and vary only the last user turn — otherwise
a varying history would silently change the prefix identity and turn `warm` into `cold`.

**Why `cold` + `shared` is the only shape where the L0 bust is observable.** With the default
`--prefix-shape none` the conversation is one user turn with no system message: there is no stable
prefix at all, so L0 is inert and the run measures **L1 only** — "busting" a prefix that does not
exist changes nothing. `--prefix-shape shared` adds a byte-stable system prefix (≥1,024 tokens) and
shared history, which is the only way L0 becomes eligible. `cold` + `shared` is therefore the
combination that both makes L0 reachable and gives every request a distinct prefix hash (verified
`50` distinct prefixes over 50 calls); `warm` + `shared` keeps that one prefix shared (1 distinct
prefix over 50 calls). The plan's own `eligible=` / `stable=` fields, readable from
`X-Gateway-Cache-Plan`, confirm the shape actually sent.

### Observing and gating the regime

Per response the driver reads two non-OpenAI headers:

- **`X-Gateway-Cache`** — `hit` / `miss` / `bypass` / `off`. A bypass means a never-cache rule fired
  (tools, `temperature > 0`, a guardrail termination); `off` means the layer is disabled. Both are
  counted **apart from** `miss`, and the `agent` scenario's tool-bearing bypasses are expected, not
  failures.
- **`X-Gateway-Cache-Plan`** — `prefix=<12 hex>;stable=<n>;bp=<n>;eligible=<bool>`. The driver keeps
  the distinct prefix hashes.

The report always prints a **Cache observation** section (`summary.cacheHits`, `cacheMisses`,
`cacheBypasses`, `cacheOff`, `distinctPrefixes`, and `providerCachedTokens` — `null` when the
upstream does not report provider cache reads, as with the inline stub). The declared regime,
prefix shape, repeat rate and corpus size/path are recorded in `meta`.

The regime is **gated** (AP8): after the wire gates, the driver compares the observation against the
plan's exact derived expectations — `expectedCacheHits` and `expectedDistinctPrefixes`, scaled to
the calls actually executed. A mismatch is **exit 6** with error code `cache_regime_violated`.
**Absence of all cache headers is not a violation** — an older gateway or a route without these
headers proves nothing, so the gate passes but the report shows zero observations; treat such a run
as unverified.

---

## 3. Machine contract

Exactly one JSON document on stdout, diagnostics on stderr:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "data": {
    "scenario": "agent",
    "summary": {
      "calls": 0, "completed": 0, "failed": 0, "cleanRate": 0, "throughputPerSec": 0,
      "cacheHits": 0, "cacheMisses": 0, "cacheBypasses": 0, "cacheOff": 0,
      "distinctPrefixes": 0, "providerCachedTokens": null
    }
  },
  "meta": {
    "seed": 42, "durationMs": 0, "upstreamKind": "llmsim", "upstreamVersion": "0.9.0",
    "cacheRegime": "cold", "prefixShape": "shared",
    "corpusSize": 200, "corpusPath": "data/prompts/prompts.csv"
  }
}
```

The summary count is `calls`, not `requests`. The optional `data` members are `perCall`, `phases` and
`fallback`: `phases` is declared in `--schema` but the CLI never populates it, and `fallback` is
**omitted** (not `null`) unless `auto` actually degraded to the inline stub. `error` is likewise
omitted on success; `next` carries suggested follow-ups. `perCall[].cacheState` and
`perCall[].cachePrefix` carry the per-response L1 verdict and L0 prefix hash when the headers were
present. `meta.cacheRegime` and `meta.prefixShape` are always present; `cacheRepeatRate` appears
**only** for the `mixed` regime, `corpusSize` only when a corpus was supplied, and `corpusPath` only
when `--corpus` was passed. All are declared in `--schema`.

Exit codes: **0** success, **2** usage (including an unreadable/invalid `--corpus`,
`corpus_unreadable` / `corpus_invalid`), **3** auth, **4** retryable/network, **5** protocol/tool
error, **6** wire-validation failure **or `cache_regime_violated`** (the observed cache state
contradicted the declared regime). A run with zero calls or a clean rate below 0.99 in clean mode
exits non-zero. `--schema` prints the JSON Schema; agents should validate against it rather than
reading prose tables.

---

## 4. What each scenario proves

| Scenario | Modules exercised | New coverage |
|---|---|---|
| `chat` | plugin, http, provider, guardrail, identity, policy, budget, audit | Both wire paths and TTFT/ITL (per-phase latency is not reported in the envelope today) |
| `duplicate` | cache, single-flight, accounting | Hit ratio and single-flight collisions under concurrency; all-distinct control run must show ~0% |
| `agent` | core codec, tool-call guardrails, streamChunk waterfall, audit tool facts | Streamed tool-argument reassembly, parallel tool calls, MCP-shaped tool names |
| `spend` | budget, pricing, accounting | Client-side token/dollar stop conditions and an incidental 402 stop path |
| `mixed` | control, distribution, http, console APIs | Admin/control-plane load alongside data-plane traffic |

Every scenario now reports the **cache observation** (§2) and is gated against its declared regime,
so a "green" run can no longer quietly mean "the cache answered everything". The evidence that
forced the regime axis, measured against the shipped planner before the fix:

| Plan (50 calls) | Before: distinct L1 keys | Implied hit rate |
|---|---:|---:|
| `chat` default (short, turns=1) | 1 | 98 % |
| `budget` | 4 | 92 % |
| `spend`, `duplicate --cache-bust all` | 50 | 0 % |

The default `chat` and `duplicate` plans also had **0 stable tokens** (one user turn, no system
message), so L0 was ineligible. What the shipped flags now produce:

| Plan (50 calls) | Result |
|---|---|
| `chat` `cold` (default `none` shape) | 50 distinct L1 keys; **0 stable tokens — L0 inert** (see §2) |
| `chat` `cold --prefix-shape shared` | 50 distinct L1 keys **and** 50 distinct L0 prefixes — L0 reachable and busted |
| `chat` `warm --prefix-shape shared` | 50 distinct L1 keys, 1 shared L0 prefix — prefix reuse with fresh bodies |
| `duplicate` | byte-identical repeats from the long-class pool (llmsim's ≥1,024-token cache oracle fires) |
| `mixed --cache-repeat-rate 0.2` | 10 expected L1 hits over 50 calls |

`duplicate` survives as its own explicit cache-hit scenario; its bodies are now always the `long`
class because a short prompt can never be a cacheable prefix.

Dollar figures in the report today are a **client-side estimate** (`summary.estimatedUsd`, usage × a
static rate); the driver does not read `data/usage.jsonl`. The design decision remains that dollars
be **ledger-authoritative** — `contractCostMicros ?? costMicros` — because cache-write tokens are
folded into the wire's `inputTokens`, L1 hits replay usage but bill zero, and the served
provider/tier/multipliers are not on the wire. Do not read `estimatedUsd` as proof of the ledger.

Budget signals **are** captured on the wire (landed in `b2f6fb1`, the budget scenario):
`executeCall()` reads `X-Gateway-Budget-Warning` and parses 402/429 error envelopes, so the report
carries `summary.budgetWarnings`, `budgetRefusals`, `budget402`, `budget429` and a `perCall[].budgetRefusal`
with the refusal's `details` (including `used`/`limit`). The `budget` scenario's gate requires at
least one warning or refusal. In `spend` a 402 still stops the run only incidentally
(`stopReason: "budget_exceeded"`). These are server-side boundary confirmations, not ledger rows:
the clean-rate gate is not a proof of the budget boundary or of billed dollars.

---

## 5. Testing tiers

The tiers below reflect the intended structure, not shipped gating. **Only the
functional tier is wired**: there is no `AIFUDOGS_PERF_E2E` environment variable and no perf
integration spec, so the integration and performance rows are criteria to implement, not commands
you can run today.

| Tier | Trigger | Upstream | Gate |
|---|---|---|---|
| Functional | every PR (ungated) | `inline` | Plan/schema tests, tool-call shapes, hostile SSE, deterministic seed |
| Integration | *not implemented* (`AIFUDOGS_PERF_E2E` appears only in this runbook) | `llmsim` | Real gateway + real tool-call SSE; cache hits; guardrail decisions; 402; admin endpoints |
| Performance | nightly / weekly | `llmsim` with `gpt5`/`sol`/`luna` | TTFT/ITL/goodput, arrival-rate, baseline compare keyed by scenario × upstream kind |

Other design-doc criteria that are **not implemented** in `scripts/perf-traffic.ts`: `--malformed-sse`
and `--speed` flags, a scenario-tool-name preflight, and comparing `sim.stats()` totals against the
ledger. (`sim.stats()` is exposed on the upstream handle but the driver never calls it; the inline
stub's malformed mode exists internally but no flag reaches it.) Treat these as backlog, not runnable
checks.

The detector self-test is a prerequisite for the performance tier: a green live run is meaningless
until the utility proves it can fail when a phase is slowed. Record two quiet baselines per
(`scenario`, `upstream kind`) before enabling any relative gate. With the regime axis shipped,
baselines are now keyed by `(scenario, upstream kind, cacheRegime, prefixShape, corpusSize)` —
a `cold`/`shared` number is not comparable with a `warm`/`none` one.

**Partial (D-PERF-4):** the minimal generator alignment *did* land. The load harness
`tests/integration/load/harness.ts` now records `promptMode: fixed` in its report (`RunMetadata`
and `writeReport()`), and `scripts/perf-live-gateway.ts` records `promptMode: 'fixed' | 'random-nonce'`
with both comments that falsely claimed a nonce makes a prefix-cache miss corrected to say it only
defeats the gateway's exact-response cache (L1), not the provider prefix cache (L0). The full
alignment — a `--cache-regime` vocabulary and `X-Gateway-Cache` header observation for those two
generators — remains future work: `perf-live-gateway.ts` still uses `PERF_RANDOM_PROMPT` with
`randomUUID()`. Their reports now declare their prompt mode, so read that field before comparing
their numbers with a regime-declared perf-traffic run.

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `upstream fallback` event in the report | llmsim binding unavailable or failed to bind | Check the reason field; pin the exact version; use `--upstream inline` for CI |
| Unknown scenario → HTTP 400 | Scenario JSON not loaded | Verify `tests/perf/fixtures/llmsim-scenarios/` and the `scenarios` path passed to `Server.start()` |
| `cached_tokens` stays 0 | Prompt prefix shorter than 1,024 tokens (or no stable prefix at all) | Raise `--prefix-tokens` to ≥1024; use `--prefix-shape shared` so a stable prefix exists, and send the `long` prompt class |
| Tool call → HTTP 400 from upstream | Scenario names a tool the request did not offer | Add the tool to the driver's `tools` array or use an `any_read`/`any_write`/`any` placeholder |
| `402 budget_exceeded` | Budget hard limit reached | Expected in `spend`; the driver records `stopReason: "budget_exceeded"` and decodes `details.used/limit` into `perCall[].budgetRefusal.details`; do not treat it as a transport failure |
| Exit 6, `wire_validation` | A wire contract broke (empty content with `finish_reason:"stop"` on a tool-only reply counts as valid; check for missing `[DONE]`, bad JSON) | Inspect the top-level `error` and `perCall[].error` fields in the JSON envelope |
| Exit 6, `cache_regime_violated` | The observed hits / distinct prefixes do not match the plan's `expectedCacheHits` / `expectedDistinctPrefixes` for the declared regime | Read the **Cache observation** rows; check `--cache-regime`, `--prefix-shape` and `--cache-repeat-rate`, and whether L1/L0 is enabled on the gateway. Bypasses and `off` are reported but are not violations |
| No cache observation (all counters 0) | Gateway did not send `X-Gateway-Cache` / `X-Gateway-Cache-Plan` (older gateway, or a non-chat route); absence of evidence is **not** a violation | Treat the run as unverified; point `--base-url` at a gateway that emits the headers before trusting a regime result |
| Exit 2, `corpus_unreadable` / `corpus_invalid` | `--corpus PATH` missing, unreadable, empty, lacking an `act`/`prompt` column, or with no non-empty prompts | Check the path and CSV columns `act,prompt,for_devs,type,contributor`; omit `--corpus` to use the built-in templates |
| `--cache-bust` rejected | The boolean could not say which cache layer it defeated | Use `--cache-regime cold\|warm\|mixed` (and `--prefix-shape none\|shared`), as the error message names |
| Clean rate below 0.99 | Upstream or gateway failures | Stop; per-call percentiles over a failing run describe the failure, not the gateway |
