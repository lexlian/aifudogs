# Performance benchmarks — 0.1.3

All numbers below were measured, not estimated. Run date **2026-12-11 (UTC)** on one host:
Apple M5 Pro (arm64), 18 cores, 51,539,607,552 bytes RAM (~48 GiB), macOS release 25.6.0,
Node v26.3.1, pnpm 11.13.1, bun 1.4.4. The working build is this checkout at HEAD; the
gateway was launched from `packages/cli/bin/aifudogs.mjs`. The request path is
byte-identical to the `0.1.0` release (`git diff 98b5a2a..HEAD -- packages/http packages/core
packages/provider packages/routing packages/registry packages/identity packages/guardrail
packages/budget packages/audit packages/llm-adapter packages/plugin packages/control
packages/i18n vendor/` is empty), so these figures also describe the `0.1.0` tree.

Benches were run sequentially (not in parallel) to avoid CPU contention. Raw outputs live
under the gitignored `data/benchmarks/` directory; the generated Markdown reports there are
the source of the in-process figures.

## Headline numbers (release-note candidates)

| Measurement | Result | Budget / comparison | Status |
|---|---:|---|---|
| SSE scanner throughput | 36,808,165 B/s | ≥ 1,000,000 B/s | deterministic fixture replay |
| SSE scanner p99 per chunk | 0.00092 ms | ≤ 0.5 ms | deterministic fixture replay |
| Gateway added p50 / p99 per request | 0.076 / 0.517 ms | ≤ 5 / ≤ 25 ms | in-process, host-sensitive |
| Virtual-key warm verification | 0.025 ms | 1 cold derivation = 17.3 ms | host-sensitive (Argon2id) |
| Async audit phase mean | 0.0337 ms | sync was 4.7171 ms (99.3% saved) | host-sensitive |
| Soak, 20,000 requests @ 20 concurrency | 3,445.8 req/s, p99 13.02 ms | 0 errors; peak 626.0 MiB / ceiling 1,024 MiB | host-sensitive |
| End-to-end chat (200 calls, half SSE) | 337.8 req/s, p50 21.38 ms, TTFT p50 18.30 ms | 200/200 clean | host-sensitive, mock upstream |
| End-to-end duplicate (200 calls) | 547.9 req/s, 93 L1 hits + 93,696 provider-cached tokens | 200/200 clean | host-sensitive, mock upstream |

**Gate proof:** `--slow` modes injected a regression into both budgeted benches and both
gates failed as intended (details below). This is evidence the budgets are enforced, not a
performance result.

## 1. In-process benches

Run from the repo root with a built `lib/` (`bun run build`). Each writes a Markdown report
into `data/benchmarks/`; stdout logs are kept alongside it as `bench-*.stdout.log`.

| Command | Report | What it measures |
|---|---|---|
| `bun run bench:resolution` | `cordis-service-resolution.md` | Cordis service resolution off the request context |
| `bun run bench:sse` | `sse-scanner.md` | Hand-written SSE scanner over a fixed corpus |
| `bun run bench:gateway` | `gateway-overhead.md` | Gateway pipeline cost added around a mock upstream |
| `bun run bench:identity` | `identity-verification.md` | Virtual-key verification and cache |
| `node scripts/bench-audit-closing.ts --count 300 --concurrency 8` | `audit-closing-latency.{json,md}` | Durable-before-ack vs deferred audit closing |
| `bun run bench:gateway:soak` | stdout JSON (`bench-gateway-soak.stdout.log`) | 20,000 requests + 60 s idle memory soak |

`bench:audit-closing` has **no package.json alias**, so it is invoked directly. It writes to
`data/audit-closing-latency.{json,md}`; those files were copied into `data/benchmarks/` for
consistency. Its stdout contains repeated `pricing.rate-card` `fail-open` events for the
mock model (no rate card is configured) — expected noise, not a benchmark failure.

### Service resolution (`bench:resolution`)

20,000 requests, ~15 service reads each, 2026-12-11T09:26:40.189Z.

| Path | p50 / request | mean / request | Budget |
|---|---:|---:|---|
| `ctx.<service>` (Proxy) | 0.0221 ms | 0.0222 ms | — |
| `ctx.reflect.get(name)` (fast path) | 0.0049 ms | 0.0049 ms | — |

Raw resolution cost; the phase-layer budget is < 5 ms of *added* latency per request, so
this is comfortably below it. Deterministic request count, host-sensitive timing.

### SSE scanner (`bench:sse`)

15 fixtures, 50,060 chunks, 350,245 bytes, 2,195 events. Pure-JS scanner path; the native
binding is checked for correctness by the equivalence suite, not benchmarked here.

| Metric | Value | Budget |
|---|---:|---|
| p50 per chunk | 0.00008 ms | — |
| p99 per chunk | 0.00092 ms | ≤ 0.5 ms |
| Throughput | 36,808,165 B/s | ≥ 1,000,000 B/s |
| Peak RSS (harness process) | 90.1 MiB | — |

**Within budget.** Corpus is fixed, so work is deterministic; wall-clock per chunk is host-sensitive.

### Gateway overhead (`bench:gateway`)

60 requests × 202 chunks, measured in-process so socket timing does not hide pipeline cost.

| Metric | Value | Budget |
|---|---:|---|
| Added p50 | 0.076 ms | ≤ 5 ms |
| Added p99 | 0.517 ms | ≤ 25 ms |
| Chunk overhead p50 | 0.0001 ms | ≤ 0.3 ms |
| Chunk overhead p99 | 0.0004 ms | ≤ 0.3 ms |
| Peak RSS (in-process harness) | 88.4 MiB | ≤ 512 MiB |

**Within budget.** The RSS row is the benchmark harness's own process, **not** a `serve`
gateway; it must not be compared with a container limit. A real `serve` process is measured
separately (`data/benchmarks/serve-process-memory.md`). Host-sensitive.

### Virtual-key verification (`bench:identity`)

Mean of 5 rounds on the writing host; shipped Argon2id parameters are 19 MiB / 2 iterations.

| Path | Mean | Argon2id derivations |
|---|---:|---:|
| Cold (first request per key per TTL) | 17.3 ms | 1 |
| Warm (verified-key cache) | 0.025 ms | 0 |
| Rotation overlap (two live secrets) | 33.5 ms | 2 |

The cache is a bounded LRU keyed by `HMAC-SHA256(process key, presented)`, valid only while
the record is enabled and `updatedAt` is unchanged; it stores neither the secret nor the
Argon2 digest. Host-sensitive.

### Audit closing (`node scripts/bench-audit-closing.ts`)

300 requests, concurrency 8, both profiles on the same build against the in-process mock
model. `sync` awaits the audit file write and checkpoint check; `async` (the new default)
queues the write.

| Profile | Audit mean | Client p50 | Client p99 | Throughput |
|---|---:|---:|---:|---:|
| sync | 4.7171 ms | 6.081 ms | 12.144 ms | 1,224.43 req/s |
| async | 0.0337 ms | 3.909 ms | 6.681 ms | 1,950.52 req/s |

Mean audit-phase saving **4.6834 ms/request (99.3%)**. Histogram p50/p90/p99 are bucket
upper bounds; `mean` is exact (`sum / count`). Client latency includes the whole request and
is a sanity check, not the audit-phase measurement. Host-sensitive (filesystem).

### Bounded soak (`bun run bench:gateway:soak`)

Run in the background with the script's built-in stop condition: 20,000 requests at
concurrency 20, followed by a 60 s idle window (`--requests` / `--idle-seconds`). Request and
idle bounds are explicit, so this was run rather than skipped. Sampled 2026-12-11T09:28:26Z.

| Metric | Value | Ceiling |
|---|---:|---:|
| Requests / errors | 20,000 / 0 | — |
| Throughput | 3,445.8 req/s | — |
| Latency p50 / p99 / max | 4.70 / 13.02 / 52.25 ms | p99 ≤ 500 ms |
| RSS idle / peak / settled | 258.5 / 626.0 / 321.3 MiB | 512 / 1,024 / 512 MiB |
| Growth / retained per request | 367.45 MiB / 18.81 KiB | — |
| Duration | 5,804.2 ms | — |
| Written usage / audit data | 29,720,001 / 35,368,894 B | — |

**ok: true, no failures.** Peak is below the 1,024 MiB ceiling and settled memory is back
under the 512 MiB idle ceiling. Host-sensitive; the ceilings are structural leak checks, not
capacity planning for a production host.

### Regression proof (`--slow` modes)

`bun run verify:sse-gate-proof` runs `node scripts/bench-sse.ts --slow`, and
`bun run verify:gateway-gate-proof` runs `node scripts/bench-gateway.ts --slow`. Both
printed "slow scenario correctly exceeded the budget":

| Gate | Injected regression | Result |
|---|---|---|
| SSE | throughput 139,072 B/s (p99 0.00154 ms) | fails: throughput below 1,000,000 B/s |
| Gateway | chunk overhead p50 0.4002 ms / p99 0.4009 ms | fails: both above 0.3 ms |

This confirms the budget checks catch regressions; it is not a normal-path measurement.

## 2. End-to-end load (`perf-traffic`)

`node scripts/perf-traffic.ts` was driven against a **running** gateway. The mock upstream
was `llmsim` 0.9.0 (native binding loaded — **no inline fallback was used**) bound to a
loopback port; the gateway was configured with `egress.allowPrivate: true` for that loopback
upstream. An isolated config/registry under `data/benchmarks/perf-gateway/` defined one
virtual model `v_chat` → `llmsim/gpt-4o`, a virtual key `sk-gw-perf`, data plane on port
18080, control plane on 19080, and L0 + L1 caches enabled. Readiness was checked with
`/healthz` and `/v1/models` (401 unauthenticated; 200 with the key). The gateway and llmsim
were killed after the runs; no processes remain.

Shared settings: `--seed 42`, `--duration 60`, `--upstream llmsim`, `--base-url http://127.0.0.1:18080`,
`--key sk-gw-perf`, `--model v_chat`, default concurrency 8, `--format json`, and
`--out data/benchmarks/perf-<scenario>`. Reports (`.json` + `.md`) and stderr logs are in
`data/benchmarks/`. The repro driver is `data/benchmarks/run-perf-013.sh`.

All end-to-end numbers are **host-sensitive and mock-upstream-specific**: latencies include
HTTP/socket time and an instant mock upstream, so they are not comparable to real model
latency or to production capacity. Seed and call plan are deterministic.

| Scenario | Calls completed / failed | Throughput | p50 / p90 / p99 (ms) | Cache hits | Note |
|---|---:|---:|---:|---:|---|
| `chat` (`--count 200 --stream-ratio 0.5`) | 200 / 0 | 337.8 req/s | 21.38 / 30.32 / 59.23 | 0 (200 misses) | TTFT p50 18.30, p99 55.47 ms; ITL p50 0.0200 ms (114 streamed calls); 26,761 tokens |
| `mixed` (default weights) | 161 / 5 | 525.3 req/s | 16.32 / 19.37 / 52.56 | 13 | **gate failed** `low_clean_rate` 96.99% — see caveat |
| `mixed` (admin excluded, cold) | 161 / 0 | 443.5 req/s | 17.52 / — / 50.11 | 14 | **gate failed** `cache_regime_violated` — see caveat |
| `mixed` (admin excluded, `--cache-regime warm --prefix-shape shared`) | 161 / 0 | 454.8 req/s | 17.50 / 20.34 / 52.43 | 17 | clean pass, used for the headline; 1,536 provider-cached tokens |
| `duplicate` (`--count 200 --duplicates 100 --prefix-tokens 1024 --prefix-shape shared --cache-regime warm`) | 200 / 0 | 547.9 req/s | 14.84 / 19.73 / 26.58 | 93 | 93,696 provider-cached tokens; 338,343 tokens total |
| `agent` (`--sessions 8 --parallel-tools 4`) | 24 / 0 | 214.3 req/s | 10.52 / 61.16 / 79.75 | 0 (24 bypasses) | 24 calls planned by the seeded tool-loop plan; 5,544 tokens |
| `spend` (`--count 200 --target-tokens 20000 --target-usd 1.0`) | 157 / 0 | 442.3 req/s | 17.68 / 20.40 / 23.41 | 0 | stopped at 20,961 tokens by the token target |

Notes on the two `mixed` failures:

- Default weights include an admin GET target `/admin/api/admin/status`, which the driver
  sends to the data-plane base URL. That route is not served there in this isolated
  deployment, so 5 of 166 calls returned 404 and the clean-rate gate (≥ 99%) failed.
  The other 161 calls were clean and their latency numbers are still reported above.
- Removing the admin weight with the default cold/no-prefix regime then hit a
  `cache_regime_violated` gate (14 observed L1 hits vs 18 expected from the plan). Running
  with `--cache-regime warm --prefix-shape shared` produced a clean pass. Both gate
  messages are recorded in `data/benchmarks/perf-mixed*.json`.

## 3. Reproducibility and scope

Exact commands:

```bash
# infrastructure (in-process)
bun run build
bun run bench:resolution
bun run bench:sse
bun run bench:gateway
bun run bench:identity
node scripts/bench-audit-closing.ts --count 300 --concurrency 8
bun run bench:gateway:soak

# gate proof
bun run verify:sse-gate-proof
bun run verify:gateway-gate-proof

# end-to-end (against a running gateway + llmsim upstream)
bash data/benchmarks/run-perf-013.sh
# see data/benchmarks/run-perf-013.sh and data/benchmarks/make-perf-config.mjs
# for the isolated config, registry, upstream and exact per-scenario flags
```

Deterministic vs host-sensitive:

- **Deterministic work:** fixed corpora, request counts and seeds (`--seed 42`) in all benches;
  the plan and call selection repeat exactly.
- **Host-sensitive values:** every wall-clock duration, throughput and RSS figure. One M5 Pro
  host, no container limits, a loopback mock upstream with instant latency. Re-run on the
  target host before using any number as a deployment budget.
- **Structural checks:** budget pass/fail, clean-rate and cache-regime gates, zero-error soak,
  and memory ceilings are assertions over measured values, not capacity estimates.

Scope of this pass: no commit, push or publish; no source, package.json, CHANGELOG.md,
README.md or other tracked docs were changed. The only tracked file written is this report;
all scripts, configs, logs and raw reports are under gitignored `data/benchmarks/`.
