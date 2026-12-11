# Release engineering plan — aifudogs 0.1.0

**Status:** Plan. Decisions agreed with the owner on 2026-12-10: first npm/binary release **0.1.0**,
npm package ships the **single-file standalone** bundle, benchmark results live as a **tracked
summary doc + GitHub Release assets** (raw run output stays gitignored). Nothing here is pushed or
published without the operator's explicit go — every section lists its exact commands so the run
is mechanical.

This plan covers three tasks: (1) a solid GitHub release, (2) the npm publish, (3) real
performance data for the release. Docker Hub image publishing is a separate gap, called out in
§6.

---

## 1. Verified state (facts the plan rests on)

| Area | Finding |
|---|---|
| Tag vs Release | `0.0.2` tag pushed (`e9a773ad` → `321e5ee`), but **no GitHub Release exists** (`gh release list` → `[]`) |
| CI | `ci.yml` runs `test:unit` + `verify:all` + OSV on push/PR; `main` == `origin/main` == `9acb06a`, green |
| npm | Not logged in (`ENEEDAUTH`); registry `registry.npmjs.org`; **no `files` field** → `npm pack` today is 5.8 MB packed / 17.4 MB unpacked of src+vendor+docs, and `bin` (`packages/cli/bin/aifudogs.mjs`) imports `../lib/main.js`, which is not in the tarball → the package as it stands would install a broken CLI |
| Standalone bundle | `dist/aifudogs.mjs`: 16 MB esbuild ESM, **only `node:*` externals** (`external: ['node:*']`), fully self-contained, platform-portable. `dist/aifudogs` is a POSIX-only `sh` launcher (uses `dirname $0`) |
| Console SPA | `packages/console-app/dist` (vite build, `assets/ fonts/ index.html`); **not in the bundle** — served via `AIFUDOGS_CONSOLE_DIR` |
| Bench tooling | `bench:resolution`, `bench:sse --write`, `bench:gateway` (in-process), `bench:gateway:soak`, `bench:identity`, `bench:audit-closing`, plus `scripts/perf-traffic.ts` (needs a **running** gateway + virtual key). `data/benchmarks/` is gitignored and absent. `llmsim@0.9.0` is in the pnpm store but **not linked** (needs `pnpm install`). Native SSE binding already built |
| Release mechanics | No version-sync script; `0.0.2` was a manual `chore(release): record 0.0.2 and align the docs` commit touching ~20 files (24 workspace/vendor manifests, CHANGELOG, docs, NOTICE, k8s image tags) |
| Gates that inspect `bin` | None — `verify:cli-json` tests the repo path `packages/cli/bin/aifudogs.mjs`, not the `bin` field |

## 2. Decisions

1. **Version:** `0.0.2 → 0.1.0` (first npm/binary milestone; 0.x semver permits breaking).
2. **npm shape:** single-file standalone — `files: ["dist", "packages/console-app/dist", …]`,
   `bin` keeps its three entries (the two `aifudogs-verify-*` bins are dependency-light Node-only
   scripts, so they ship alongside without breaking). `@aifudogs/*` stay bundled — **no**
   `pnpm publish -r`, nothing else is published.
3. **Benchmark data:** raw `data/benchmarks/*` stays gitignored; add a tracked
   `docs/benchmarks.md` (methodology + headline numbers) and attach the full reports to the
   GitHub Release.

---

## 3. Task 1 — GitHub release

### 3.1 Release commit

Bump every manifest at once (preserves formatting, `sed`):

```bash
grep -rl '"version": "0.0.2"' package.json packages/*/package.json vendor/*/package.json \
  | xargs sed -i '' 's/"version": "0.0.2"/"version": "0.1.0"/'
# sanity: expect 25 lines, all 0.1.0
grep -rn '"version": "0.1.0"' package.json packages/*/package.json vendor/*/package.json | wc -l
```

Then one `chore(release): record 0.1.0 and align the docs` commit, mirroring the `0.0.2` diff
(`git show 321e5ee --stat` is the template):

- `CHANGELOG.md` — new `[0.1.0]` section (Keep a Changelog; `verify:repo-hygiene` checks version alignment).
- Docs alignment: README/README.zh measured counts, supported-versions table, `docs/openapi.json` version, `deploy/k8s/*.yaml` image tags.
- Regenerate generated files: `bun run gen:notice && bun run gen:sbom` (they carry the version).

### 3.2 Gates before tagging

```bash
bun run build            # tsc -b + console
bun run verify:all       # full 38-gate chain
bun run smoke            # 15-check data-plane gate
bun run build:standalone # fresh dist/aifudogs.mjs + launcher + map
bun run gen:sbom         # fresh dist/sbom.cdx.json
```

CI re-runs `verify:all` on push anyway; the local run is the pre-tag proof.

### 3.3 Tag + push

```bash
git tag -a 0.1.0 -m "aifudogs 0.1.0 — first npm/binary release"
git push origin 0.1.0    # operator's explicit go required (never auto-push)
```

### 3.4 Portable asset

One universal asset (the bundle is pure Node — no per-platform binaries). Stage the console
inside it so asset users get a complete server:

```bash
bun run build && bun run build:standalone && bun run gen:sbom
node scripts/stage-release-asset.ts --out-dir data/release-stage
```

The script stages a **package root** — `package.json`, `dist/aifudogs.mjs`, `dist/aifudogs`,
`dist/sbom.cdx.json`, `console/`, `scripts/`, `LICENSE`, `NOTICE`, the READMEs — and tars it
into one top-level directory, `aifudogs-<version>-node26/`, next to `sha256sums.txt`.

**The layout is not cosmetic.** The bundle resolves its own manifest and its console
*relative to itself* (`new URL('../package.json', import.meta.url)` in
`packages/cli/src/version.ts`, `new URL('../console/', import.meta.url)` in
`packages/cli/src/control.ts`), so the bundle must sit exactly one level below the manifest.
The first published 0.1.0 asset flattened it to the tarball root, and every command in it
died with `Cannot find module '../package.json'` — see §3.7.

Asset consumers unpack it and run the bundle in place; the console is found beside it:

```bash
tar -xzf aifudogs-0.1.0-node26.tar.gz
node aifudogs-0.1.0-node26/dist/aifudogs.mjs serve
```

`verify:release-asset` stages the same tree, unpacks the tarball and runs `--version` on the
**extracted** bundle, so a flattening regression fails the gate instead of the user.
`tests/integration/release-asset-boot.spec.ts` starts a real gateway from the unpacked
tarball.

### 3.5 Release object

Draft first; publish after the checks above are green:

```bash
export HTTPS_PROXY=http://127.0.0.1:7897
gh release create 0.1.0 \
  --title "aifudogs 0.1.0" \
  --notes-file release-notes.md \
  --draft \
  aifudogs-0.1.0-node26.tar.gz sha256sums.txt
gh release edit 0.1.0 --draft=false   # when the operator is satisfied
```

Notes content: what it is (AI gateway / LLM proxy), install paths (npm, GitHub asset, Docker),
headline benchmark numbers from §5, links to `docs/architecture.md` and the runbooks. `gh
release view` then verifies.

### 3.6 Repo polish

- Topics (check current set first): `gh repo view --json repositoryTopics`, then
  `gh repo edit --add-topic ai-gateway --add-topic llm-gateway --add-topic llm-proxy --add-topic sse`.
- Social preview image: web-UI upload only (the API cannot set it); `scripts/gen-brand-mark.ts` can
  produce the artwork.
- `.github/workflows/publish.yml` publishes npm with provenance via OIDC trusted publishing on
  `workflow_dispatch` and on future published Releases (§4.3). In scope: requested during this
  release after the registry refused token-based publishing.

---

### 3.7 The 0.1.0 asset defect and its repair

The first published 0.1.0 asset (`aifudogs-0.1.0-node26.tar.gz`) was **broken**: the §3.4
recipe flattened `dist/aifudogs.mjs` to the tarball root, so the bundle's own
`new URL('../package.json', import.meta.url)` resolved outside the tarball and every command in
it — `--version` included — died with `Cannot find module '../package.json'`. No gate opened the
asset, so the defect shipped.

The repair has three parts:

1. **The recipe.** `scripts/stage-release-asset.ts` stages the npm package's layout: a package
   root holding the manifest, with the bundle one level below it and the console beside it. The
   tarball wraps that root in exactly one top-level directory, so an unpack never scatters
   files over the directory it is unpacked into.
2. **The gate.** `verify:release-asset` (in the `verify:all` chain) stages the asset, checks the
   layout, unpacks the tarball and runs `--version` on the **extracted** bundle. The bundle is
   compiled fresh into a temporary directory, so the gate proves the current source rather than a
   stale `dist/`.
3. **The boot proof.** `tests/integration/release-asset-boot.spec.ts` starts a real gateway from
   the unpacked tarball and checks `/healthz`, the 401 boundary and the packaged console.

The asset is re-uploaded to the same `0.1.0` release with `--clobber`; npm is unaffected
(`stage-npm-package.mjs` already used the `<pkg>/dist/` layout).

---

## 4. Task 2 — npm publish

### 4.1 Package shape (single-file standalone)

Edits to root `package.json` only:

- `"files"` lists `dist`, the console assets and the two verify scripts; LICENSE/NOTICE are
  already inside `dist/`. Source maps are excluded (`"!**/*.map"`) — they were 26 MB of a
  43 MB unpacked tarball. `scripts/stage-npm-package.mjs` assembles the publish surface from the
  built tree: same code, but `bin.aifudogs` points at the single-file bundle and the console sits
  at `console/`, leaving the root manifest's CLI-owned `bin` intact. Tarball: 4.0 MB compressed,
  19.4 MB unpacked, 75 entries.
- `"bin"` **unchanged** — all three entries stay, because the two verify scripts are shipped
  (dependency-light, Node builtins only, verified). Do **not** repoint the main bin to the `sh`
  launcher: `dist/aifudogs.mjs` has the `#!/usr/bin/env node` shebang and is cross-platform.
- `"publishConfig": { "access": "public" }`.
- `"prepublishOnly"` — build + smoke so a stale bundle can never be published:

```json
"prepublishOnly": "node scripts/build-standalone.ts && node dist/aifudogs.mjs --version && node dist/aifudogs.mjs config dump --json"
```

- Keep `"engines": { "node": ">=26.0.0" }` and document the requirement in the README quickstart
  (`npm install -g aifudogs` fast path, with the Node 26 note).

### 4.2 Dry-run before anything touches the registry

```bash
export HTTPS_PROXY=http://127.0.0.1:7897
npm pack --dry-run --json    # confirm entries = dist/* + console + 2 verify scripts
tar -tzf aifudogs-0.1.0.tgz  # eyeball the tree
```

### 4.3 Auth

`npm whoami` works, but the account has **2FA disabled**, so `npm publish` returns 403 even with
a fresh OTP: npm requires 2FA or a bypass-enabled granular token. The chosen path is npmjs
**Trusted Publisher** OIDC. Because npm needs a package to exist before a publisher can be bound,
the package was bootstrapped with `npm stage publish` (placeholder `0.0.0-stage`, staged `0.0.1`
awaiting review); no 2FA is required to stage. The one-time operator step is to add the GitHub
publisher on `https://www.npmjs.com/package/aifudogs/access` with owner `lexlian`, repository
`aifudogs`, workflow `publish.yml`, no environment, and **Allow `npm publish`** checked —
configurations created after 2026-09-03 default to stage-only publishing. CI then publishes with
`npm publish --provenance --access public` and no registry token.

### 4.4 Publish + post-publish verification

```bash
gh workflow run publish.yml --repo lexlian/aifudogs   # OIDC publish from the release commit
# verify in a clean dir:
npm view aifudogs version dist.attestations
cd "$(mktemp -d)" && npm pack aifudogs && npm install ./aifudogs-*.tgz
./node_modules/.bin/aifudogs --version
./node_modules/.bin/aifudogs doctor --strict   # live check against a booted gateway
```

**Incident and resolution.** The first OIDC publish of `0.1.0` succeeded but the
published manifest still contained `link:vendor/cordis` and `workspace:*`
entries, so `npm install aifudogs` failed with `EUNSUPPORTEDPROTOCOL`. npm
versions are immutable — an unpublished version can never be reused — so the
fix ships as `0.1.1`: `stage-npm-package.mjs` now deletes `dependencies`,
`devDependencies` and `scripts` from the staged manifest (the bundle only needs
`node:*`), and `workflow_dispatch` accepts a `version` input for metadata-only
patches. A second npm-only patch, `0.1.2`, fixes a packaging bug the fresh-dir
walk found: the CLI only looked for `console-app/dist` next to the bundle while
the tarball ships `console/`, so `/console` answered `503`. The composition root
now checks both locations and `0.1.2` is `latest`; the `0.1.0` Git tag, GitHub
Release and portable asset are unchanged. Publish verification compares the
exact staged version (npm accepts a publish with `202` before the version is
served) and waits for propagation rather than trusting `latest` immediately.

### 4.5 README

Add to the quickstart, next to the pnpm path:

```markdown
npm install -g aifudogs   # Node >= 26 required
aifudogs serve
```

---

## 5. Task 3 — real performance data

### 5.1 Prereqs

```bash
pnpm install     # links llmsim@0.9.0 (currently in store, not linked)
bun run build    # lib/ for in-process benches
```

Native SSE binding is already built; the benches measure the shipped pure-JS scanner (what the
standalone bundle carries) — that is the honest number for the release.

### 5.2 Runs (each writes `data/benchmarks/*.md`, gitignored)

```bash
bun run bench:resolution   # p50 added latency of service resolution, Proxy + fast path (design budget < 5 ms)
bun run bench:sse          # deterministic per-chunk p50/p99, throughput, peak RSS (+ --slow regression proof)
bun run bench:gateway      # in-process: baseline vs gateway overhead vs chunk-inspector cost
bun run bench:identity     # identity/admission cost
bun run bench:audit-closing
bun run bench:gateway:soak # long-run, background
```

End-to-end load (needs a **running** gateway + virtual key — `aifudogs serve` + `aifudogs keys`):

```bash
node scripts/perf-traffic.ts chat --base-url http://127.0.0.1:8080 --key "$AIFUDOGS_KEY" \
  --upstream llmsim --stream-ratio 0.5 --duration 60 --count 250 --out data/benchmarks/perf-chat
node scripts/perf-traffic.ts mixed --base-url http://127.0.0.1:8080 --key "$AIFUDOGS_KEY" \
  --upstream llmsim --duration 60 --out data/benchmarks/perf-mixed
# also: duplicate (cache-control), agent (tool rounds), spend (token stop)
node scripts/perf-traffic.ts --validate   # check /v1/models + upstream before the run
```

Report TTFT / inter-token latency / tokens-per-second per scenario. (If llmsim's native binding
fails to load, degrade visibly to `--upstream inline` per AP8 — and say so in the report.)

### 5.3 Methodology (record with every number)

Hardware and runtime context in every report: `sw_vers`/`sysctl -n machdep.cpu.brand_string`,
`node -v`, date, repro command, `--seed`. State which numbers are deterministic across hosts
(`bench:sse`) and which are host-sensitive (`perf-traffic`).

### 5.4 Results handling (decision §2.3)

- Raw `data/benchmarks/*` stay gitignored.
- New tracked `docs/benchmarks.md`: headline table (benchmark → metric → value → hardware → date),
  methodology, repro commands, pointer to the Release assets.
- Full reports (`data/benchmarks/*.md`) attach to the GitHub Release alongside the binary asset.
- Optional follow-up: add the deterministic `bench:sse` to `nightly.yml` as a long-term
  regression gate (currently nightly has no bench job).
- Marketing: the draft articles (§ marketing/, untracked) must not claim numbers until measured;
  then add a "measured" section.

---

## 6. Execution order (once approved)

1. `pnpm install` → run §5.2 benches → write `docs/benchmarks.md`.
2. §3.1 release commit (bump + CHANGELOG + docs + NOTICE/SBOM).
3. §3.2 gates → §3.3 tag + push (operator go).
4. §4 package.json edits → `npm pack --dry-run` → `npm login`/OIDC → §4.4 publish + verify.
5. §3.4 asset → §3.5 release object (draft → publish).
6. §3.6 polish: topics, social preview; README quickstart line (§4.5).
7. Marketing "measured" section.

**Out of scope / open items:** Docker Hub image publish (separate task), `release.yml`
workflow creation (optional), npmjs Trusted Publisher configuration (one-time, operator), GitHub
social-preview upload (web UI, operator).

## 7. Risks

- **Node ≥ 26 only** limits adoption; it is the designed runtime (`engines`), documented, not a
  defect to paper over.
- **16 MB bundle** — acceptable for a CLI; note in release notes that `--no-node` isn't a thing,
  the single file is the point (portable, zero runtime deps).
- **New docs/gates:** `verify:all` is re-run before tagging so the new `docs/benchmarks.md` and
  any README edits cannot break the chain.
- **llmsim native binding** downloads over the network — needs the proxy/`pnpm install` to
  succeed; inline fallback exists.
- **First publish has no rollback history** — `npm unpublish` only within 72 h and not if
  dependents exist; hence the dry-run + fresh-dir verification before `npm publish`.
