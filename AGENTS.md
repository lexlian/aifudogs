# AGENTS.md

`aifudogs` = enterprise LLM AI gateway. Two generations live here: the dependency-free prototype data plane (`.mjs` under `packages/http`, no CLI of its own since 2026-11-18) and the TypeScript workspace that replaces it package by package (`packages/*` + `vendor/`); the CLI is `packages/cli`.

**The docs are the roadmap, the code is the product.** Start with [`docs/architecture.md`](docs/architecture.md) for the package graph and the request path; AP1–AP8 and R1–R11 are in [`docs/enterprise-llm-gateway-design.md`](docs/enterprise-llm-gateway-design.md) §8.

## Working rules (keep this)

* Confirm requirements before designing; don't over-design against assumptions. Search online for prior art first.
* Keep a to-do list while working (`todowrite`) and fan parallel work out to subagents.
* Write research, plans and designs as Markdown under `docs/`.
* Put time-consuming real integration tests (model loading, server startup) in `tests/integration`.
* Use the headless browser, never a GUI browser the user has to watch.
* Answer code questions from the Codegraph MCP (symbol, callers, impact, trace) before a grep-and-read loop.
* Create a new branch to work on code changes, auto-commit a validated code change, never push — see "Git" below.

### Cost rules (keep this)

Model wait in this repo's own sessions, so **turn count and per-turn latency dominate**; tool execution cost is not what to optimise.

* **Batch independent tool calls.** Before sending a step whose only call is `read`, `grep`, `glob` or `shell`, add the second call whose arguments you already have — `git status` plus `git diff --stat`, the file plus its other call site, the spec plus the source it proves. Two adjacent single-`shell` steps are a defect: put the probe sequence in one `execute` script that returns the summary. One call per turn costs a full round-trip. Target ≥1.6.
* **Run the cheapest gate that proves the claim.** Target the touched package's spec first; reserve the full `verify:all` chain for a change that crosses shared seams. A gate that will exceed ~60 s goes to a background shell or a subagent, so the session keeps working instead of idling behind it.
* **Ask once, with a recommendation.** Batch the decisions a task needs into a single `question` call, with the recommended default on each option. Serialised questions idle the session while it waits. Batching changes *when* the confirmation happens, not *whether*.

### Lessons that cost time

The load-bearing eight — a closed issue is a claim not a fact, the package graph picks the seam, a tested library can be dead on the request path, prove ordering with a handshake, read what selects and carries a seam before adding to it.

## Commands

**TypeScript workspace** (needs `pnpm install` once):

```bash
pnpm install
bun run build               # tsc -b — emits lib/ for every package, vendor tree included
bun run test                # vitest run — all three lanes, including integration
bun run test:unit           # carriers + unit only; the <10 s developer loop
bun run lint                # oxlint
bun run verify:all          # the gate chain listed below, in order
bun run gen:catalog         # after adding/renaming a gateway event
bun run gen:brand-mark      # after changing the console favicon (README light/dark variants)
bun run bench:resolution    # rewrite data/benchmarks/* (also bench:sse, bench:gateway)
bun run build:native        # optional N-API binding (also build:standalone, gen:sbom)
node scripts/stage-release-asset.ts --out-dir data/release-stage  # the portable release tarball
bun run rescope:vendor:check  # also vendor:sync (guided upstream sync, dry run by default)
```

The chain `verify:all` runs, in order. `scripts/verify-doc-surfaces.ts` reads this
block, so it cannot drift from `package.json`:

<!-- verify:all-chain:start -->
`verify:cordis-boundary`, `verify:package-deps`, `verify:package-layout`, `verify:canonical-owners`, `verify:source-literals`, `verify:licences`, `verify:repo-hygiene`, `verify:exposure`, `verify:vendor`, `verify:vendor-tree`, `verify:catalog`, `verify:rules`, `verify:sql`, `verify:sse-budget`, `verify:gateway-budget`, `verify:edge-config`, `verify:focus`, `verify:console-client`, `verify:console-gate-defaults`, `verify:console-contract`, `verify:console-budget`, `lint:a11y`, `verify:notice`, `verify:headers`, `verify:docs`, `verify:brand-mark`, `verify:sbom`, `verify:release-asset`, `verify:sdk-surface`, `verify:cli-json`, `verify:bun-setup`, `verify:scope-keys`, `verify:shipped-state`, `verify:bundle-contract`, `verify:bundle-format`, `verify:doc-surfaces`, `verify:test-import-aliases`, `verify:test-isolation`
<!-- verify:all-chain:end -->

- Bun 1.4.4 is the launcher (`.bun-version`, `bunfig.toml`); pnpm owns the lockfile, `run.bun = false` keeps Node as script executor. `bun --bun run test` is an opt-in experiment; coverage and CI stay on Node.
- Node 26 LTS is the runtime (`engines`). Push/PR CI runs only `bun run test:unit`; the nightly workflow owns the full suite, coverage, Keycloak/SCIM, nginx L7 and the console browser walk.
- `node scripts/verify-*.ts` and `gen-*.ts` run on Node's native type stripping — no `tsx`.
- **The N-API scanner is not built by an install script** — `bun run build:native` compiles `packages/native-sse`; without it the pure-JS scanner runs. CI builds it and sets `AIFUDOGS_REQUIRE_NATIVE=1` so the equivalence suite cannot pass by falling back.

**The CLI** (build once, then no runtime install):

```bash
node packages/cli/bin/aifudogs.mjs <serve|admin|control|doctor|config|budgets|keys|org|cache|registry|audit|vendor|version>
npm run serve | admin | doctor | keys | test-client | smoke
```

The command surface, with every flag, is §3 of [`docs/using-the-cli-and-test-client.md`](docs/using-the-cli-and-test-client.md); `scripts/verify-doc-surfaces.ts` compares it with the shipped help text, so a command added without a doc row fails the gate. `budgets sync|show|verify` is dispatched but not in the help text yet.

- `aifudogs control serve` starts the control plane on its own listener (default `127.0.0.1:9080`) with `<dataDir>/control.sqlite`. It needs an admin credential: `AIFUDOGS_CONTROL_ADMIN_KEY` (or `controlPlane.adminToken`), else a bootstrap token is printed once; `/admin/api/admin/*` returns 401 without a token. `AIFUDOGS_CONTROL_SIGNING_SECRET` pins the policy-bundle signer and is required beyond one instance. `aifudogs control reconcile --period YYYY-MM --invoice <file> --json` is the nightly invoice reconciliation: same SQLite database, so it runs with or without the listener, idempotent per (period, invoice); exit `3` means the month did not reconcile or price writes are on hold, and `--accept --actor NAME` clears a hold (the audit trail names the human).
- `bun run smoke` — the dependency-free data plane's 15-check gate (`tests/integration/prototype-smoke.spec.ts`); boots the gateway in-process on an ephemeral port and calls models by `<provider>/<model>`.
- `node scripts/test-client.mjs --base http://127.0.0.1:8080 --key sk-gw-... --stream` drives a **running** gateway (exits 2 with no key; `--key` or `AIFUDOGS_KEY`).
- `aifudogs doctor` is a **live** check — exits 1 when any check is `fail`; an unreachable server is a warning, and `--strict` promotes warnings to failures. Its `models-gate` asserts `/v1/models` returns 401 unauthenticated. `aifudogs config check` validates the YAML config and refuses JSON; `config dump --json` redacts secrets as `[redacted]`.
- `aifudogs admin` opens a real browser (`spawn('open')`) — under the headless rule, use `aifudogs serve` and drive the console with the headless browser tool.

## Engineering principles

- **AP2** — streaming fidelity is correctness, not performance: no buffering; SSE responses carry `X-Accel-Buffering: no`.
- **AP3** — the provider's usage block is the billing truth; self-counted tokens are estimates, never billed.
- **AP5** — Apache-2.0 boundary: AGPL, SSPL, Unlicense and BSL are denied, transitively as well as directly.
- **AP6** — no module imports the plugin runtime directly; all access is through the adapter boundary.
- **AP7** — the core stays thin; capability is a plugin with a declared phase and failure policy.
- **AP8** — degrade visibly, never silently.
- **R1–R11** (`docs/enterprise-llm-gateway-design.md` §8) — hand-written SSE scanner (never regex-split a stream), backpressure mandatory, bounded buffers, no `console.log` on the hot path.

### Decisions that bind the code

- **Identity is decided at admission**, before the request scope exists: `auth` runs against a transport-only record (headers, client address, proxy verdict, listener — never the body); a refused admission mints no fiber and `runtime.run()` refuses to run `auth` at all. `principal` and `tenant` are required and immutable; the tenant comes from the principal, never from a header or the model. A throwing auth plugin is `unavailable` → 503; a bad credential is `unauthenticated` → 401.
- **No anonymous mode** — the gateway refuses to start without a credential family; config `apiKeys` are refused on a non-loopback listener and alongside `identityFile`.
- **Credentials are virtual keys** (Argon2id, rotation, revocation); OIDC / service-account / workload verification is a resolver seam.
- **The ledger uses `node:sqlite` directly** — append-only is not a KV facet, so `UsageLedger` is the seam a `dsh-storage` implementation fills.
- **The single-file build is an esbuild bundle** (`dist/aifudogs.mjs` + launcher), not a platform executable.

### Operational traps

Plugin handler order, the `vendor/` patch-log discipline and the two-Cordis single-instance trap are in [`docs/architecture.md`](docs/architecture.md) §9.

## Config & runtime state

- `config/gateway.config.yaml` is committed with deployment defaults; `config/registry.yaml` is the model registry and the **only** place a model is defined. `packages/cli/src/config.ts` → `defaultConfig()` is the source of truth when the file is absent. An unparseable config is non-fatal for `doctor`, fatal for `serve`/`admin`/`keys`; YAML is a hard cut and the JSON reader is gone.
- `dataDir` is relative to the **current working directory** — run from the repo root or you silently create a second data dir. `data/` is gitignored: `control.sqlite` (product key store and control state), `keys.json` (prototype key records), `usage.jsonl` (append-only ledger). Delete it to reset state; key secrets (`sk-gw-…`) are shown once.

## Git

 `data/`, `node_modules/`, `lib/`, `*.log` are gitignored; `docs/`, `packages/`, `scripts/`, `vendor/`, `config/gateway.config.yaml` and `config/registry.yaml` are tracked. The vendored tree is tracked — it is the framework layer, not a build artefact.

### Auto-commit policy

When a task's code change (source or test files, not a docs-only edit) touches any file, commit it automatically once the work is complete and verified — do not wait for the user to say "commit".

- **Validate first**: the relevant tests plus `bun run build` must pass. If a gate is red for an unrelated pre-existing reason, report it and leave the commit to the user.
- **Stage explicitly** only the files belonging to this task. Never sweep in unrelated work — a pre-existing dirty file, another agent's in-progress edit, or an untracked experiment. If ownership is unclear, ask.
- **One logical change per commit**: split by concern, use `type(scope): summary`, and reference the issue ids the commit closes.
- **Never auto-commit** secrets, credential files, `data/` state, or work that is still mid-task. **Never push** — only the local commit is automatic.

This repository instruction overrides the "Conservative (default)" no-commit guidance of an agent harness; a direct "do not commit" from the user or orchestrator still wins.

## Issue tracking

Issues live on GitHub: [`lexlian/aifudogs` issues](https://github.com/lexlian/aifudogs/issues). One tracker, no markdown TODOs, no duplicate tracking. A closed issue is a claim, not a fact — re-read the code before relying on it.
