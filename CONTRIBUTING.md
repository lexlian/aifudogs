# Contributing to aifudogs

aifudogs is an enterprise LLM gateway: one OpenAI-compatible endpoint in front
of many providers, with tenancy, budgets, audit evidence and a control plane
behind it. The design is written down in
[`docs/enterprise-llm-gateway-design.md`](docs/enterprise-llm-gateway-design.md);
the package graph and the request path are in
[`docs/architecture.md`](docs/architecture.md).

This file is the human hand-off: how to build it, how to run the gates, what a
commit looks like, and where to report what.

---

## 1. Prerequisites

| Tool | Version | Where it is pinned |
|---|---|---|
| Node.js | **≥ 24.9** | `package.json` → `engines.node` |
| pnpm | **11.13.1** | `package.json` → `packageManager`, CI's `pnpm/action-setup` |
| Bun | **1.4.4** | `.bun-version` (the script launcher) |

```bash
node --version    # v24.9.0 or newer
pnpm --version    # 11.13.1
bun --version     # 1.4.4
```

Bun runs the scripts; pnpm owns the lockfile and the workspace install. Node
executes the script bodies, so a Node-native type-stripping runtime is
required (`node scripts/verify-*.ts` — no `tsx`, no transpile step).

## 2. Build and test

```bash
pnpm install          # once; pnpm owns pnpm-lock.yaml
bun run build         # tsc -b, then the console build
bun run test          # vitest — unit, carriers and integration lanes
```

`bun run test:unit` is the sub-10-second loop for a change that does not
cross a seam. `bun run test` is the full gate. Push/PR CI runs only the
carrier and unit lanes (`bun run test:unit`); the integration lane, the full
suite, the coverage ratchet/diff and the live Keycloak round trip run in the
nightly workflow.

Optional, for the native scanner:

```bash
bun run build:native   # node-gyp; the pure-JS scanner is the fallback
```

CI and nightly build the native binding and set `AIFUDOGS_REQUIRE_NATIVE=1`,
so a build that produced no binding fails there instead of quietly falling
back. Run it locally too if you touch `packages/native-sse`.

### A note on `dataDir`

`dataDir` is relative to the **current working directory**. Run the gateway
from the repository root, or you will silently create a second data directory.
`data/` is gitignored: `control.sqlite`, `keys.json` and `usage.jsonl` live
there. Delete the directory to reset state. Virtual key secrets (`sk-gw-…`)
are shown **once** at creation.

## 3. The gate chain

`bun run verify:all` runs **37** gates in a fixed order. The list is owned by
`package.json` and mirrored in `AGENTS.md` between the
`<!-- verify:all-chain:start -->` and `<!-- verify:all-chain:end -->` markers;
`scripts/verify-doc-surfaces.ts` compares the two, so they cannot drift apart
silently.

The chain, in order:

```
verify:cordis-boundary   verify:package-deps    verify:package-layout
verify:canonical-owners  verify:source-literals verify:licences
verify:repo-hygiene      verify:exposure        verify:vendor
verify:vendor-tree       verify:catalog         verify:rules
verify:sql               verify:sse-budget      verify:gateway-budget
verify:edge-config       verify:focus           verify:console-client
verify:console-gate-defaults
verify:console-contract  verify:console-budget
lint:a11y                verify:notice          verify:headers
verify:docs              verify:brand-mark      verify:sbom
verify:sdk-surface       verify:cli-json        verify:bun-setup
verify:scope-keys        verify:shipped-state   verify:bundle-contract
verify:bundle-format     verify:doc-surfaces    verify:test-import-aliases
verify:test-isolation
```

Two rules make this cheap:

- **Run the cheapest gate that proves the claim.** Target the touched
  package's own spec first; reserve the full chain for a change that crosses
  a shared seam. A gate that will take more than a minute belongs in the
  background, not in front of you.
- **A gate that fails for an unrelated, pre-existing reason is a report, not
  a silent pass.** Say so in the pull request and leave the fix alone.

Other gates worth knowing:

| Command | What it proves |
|---|---|
| `bun run verify:coverage` | The measured coverage still clears the committed ratchet |
| `bun run verify:coverage-diff` | The **added** lines of this change meet the patch floor (90% lines / 85% branches; 80% for a new file) |
| `bun run verify:test-manifest` | Every obligation and every skip is registered |
| `bun run verify:osv` | The SBOM has no known vulnerability (needs `osv-scanner`) |
| `bun run gen:notice` | Regenerates `NOTICE` after a dependency or vendor change |
| `bun run gen:sbom` | Regenerates the SBOM after a production-closure change |
| `bun run rescope:vendor:check` | The vendored tree is still in sync |

The two coverage gates above and their coverage artefact are nightly gates;
push/PR CI keeps only the static manifest, skip and reachability gates.

## 4. The commit convention

```
type(scope): summary (#123)
```

- `type` — `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`,
  `build`, `ci`.
- `scope` — the surface the change touches (`console`, `audit`, `budget`,
  `provider`, `cli`, `config`, `vendor`, `gates`).
- `(#123)` — the issue this change closes, when one exists.

One logical change per commit. A commit that fixes a bug and reformats a file
is two commits. The subject says *what* and *why*; the body says *how*, if the
diff does not already say it.

Direct commits to `main` are the norm here; there is no pull-request gate
before merge.

## 5. Adding a workspace package

1. Create `packages/<name>/package.json` with the workspace's shape —
   `"name": "@aifudogs/gateway-<name>"`, `"private": true`,
   `"type": "module"`, and `"exports"` pointing at the built `lib/`.
2. The directory is picked up automatically: `pnpm-workspace.yaml` already
   globs `packages/*`.
3. `bun run verify:package-deps` then enforces the package graph:
   - `gateway-plugin` is the **only** package that may import the framework
     (`@aifudogs/cordis`, `@deepseek-ai/cordis`) — AP6;
   - `gateway-core` depends on nothing but `dsh-util-values` and
     `dsh-brand`; it is pure types and pure logic;
   - `gateway-core` never imports `gateway-http`, and the reverse is equally
     forbidden;
   - a cross-package type import uses the `import type` form and the
     `./types` subpath;
   - no git submodules — the build must not depend on a sibling clone.
4. Add the package to `config/gates/canonical-owners.json` if it owns a
   fact, and to the coverage floors in `config/gates/coverage-thresholds.json`.
   A new file with no floor is a failure, not an implied 0%.
5. Run `bun run gen:notice` and `bun run gen:sbom` — the package graph
   changed, so both artefacts change.

## 6. The vendored tree

`vendor/` is upstream source, kept byte for byte and rescoped to
`@aifudogs`. The rules:

- **Vendored code keeps its upstream licence and its upstream headers.**
- **Every local modification is recorded** in the "Local modifications"
  section of [`vendor/README.md`](vendor/README.md), naming the file and the
  patch id. A change without a patch-log entry fails
  `bun run verify:vendor-tree`.
- **Vendored history is never squashed.**
- Upstream sync is a guided operation, not a hand edit:
  `bun run vendor:sync` (dry run by default), then `bun run rescope:vendor:check`.
- Dependabot does **not** update `vendor/` — see
  [`.github/dependabot.yml`](.github/dependabot.yml) for why.

## 7. Where to report what

| You want to… | Go to |
|---|---|
| Report a bug, as a human | [`.github/ISSUE_TEMPLATE/bug_report.yml`](.github/ISSUE_TEMPLATE/bug_report.yml) |
| Propose a capability | [`.github/ISSUE_TEMPLATE/feature_request.yml`](.github/ISSUE_TEMPLATE/feature_request.yml) |
| Report a **vulnerability** | [`SECURITY.md`](SECURITY.md) — the private channel, **not** a public issue |
| Ask how to run or operate it | [`SUPPORT.md`](SUPPORT.md) |
| Look at planned work | [the issue tracker](https://github.com/lexlian/aifudogs/issues) |

One tracker: the GitHub issues. A closed issue is a claim, not a fact — re-read
the code before relying on it.

## 8. Before you open a pull request

The checklist lives in
[`.github/pull_request_template.md`](.github/pull_request_template.md). The
short form:

```bash
bun run build && bun run test && bun run verify:all && bun run lint
```

and, if the change touched a dependency, the vendored tree or the package
graph:

```bash
bun run gen:notice && bun run gen:sbom
```

## 9. Behaviour you must not break

The principles are in [`AGENTS.md`](AGENTS.md); the short form:

- **AP2** — streaming fidelity is correctness. No buffering; SSE responses
  carry `X-Accel-Buffering: no`.
- **AP3** — the provider's usage block is the billing truth. Nothing
  self-counted is ever billed.
- **AP5** — the Apache-2.0 boundary holds, transitively as well as
  directly.
- **AP6** — no module imports the plugin runtime directly.
- **AP7** — the core stays thin; capability is a plugin with a declared
  phase and a failure policy.
- **AP8** — degrade visibly, never silently.
- **R1–R11** — a hand-written SSE scanner (never regex-split a stream),
  mandatory backpressure, bounded buffers, and no `console.log` on the hot
  path.

## 10. Code of conduct

[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — Contributor Covenant 2.1, with
the enforcement route.

## 11. Licence

Apache-2.0. The full text is [`LICENSE`](LICENSE); the attribution notice is
[`NOTICE`](NOTICE). By contributing you agree that your contribution is
licensed under Apache-2.0.
