# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The version in `package.json` is the version this file must account for; the
`verify:repo-hygiene` gate fails when it does not.

## [0.1.3] - 2026-12-11

The first release whose **published package boots the documented one-liner**.
`0.1.0`'s npm tarball carried code and no deployment, so `npm install -g
aifudogs && aifudogs serve` refused for want of an identity; this patch ships
the deployment beside the bundle and adds a gate that boots the extracted
artifact, so a packaging regression fails the build instead of the user.

> **npm follow-up:** `0.1.0` published code without its deployment — no
> `config/gateway.config.yaml`, no `config/registry.yaml` — so the one-liner
> refused (`no credential family`). `0.1.1` and `0.1.2` were metadata/console
> patches on the same broken tree; **`0.1.3` is the first npm patch whose
> package carries the deployment.** npm versions are immutable, so the earlier
> npm versions remain superseded on the registry.

### Fixed

- The npm one-liner (`npm install -g aifudogs && aifudogs serve`) now boots a
  gateway. The published package carries the canonical `config/gateway.config.yaml`
  and `config/registry.yaml`, and the CLI resolves the deployment relative to
  the installed bundle when the working directory has none — the same trick it
  already used to find the console. A packaged-config fallback
  (`resolveDefaultConfigPath` / `packagedConfigCandidates`) is unit-tested;
  an explicit `--config` never falls back.
- The portable GitHub Release asset ships the deployment in the same package
  layout (`scripts/staged-config.mjs` is the one home for the seed files).
  The first `0.1.0` asset carried no `config/` at all.
- A `verify:release-asset` gate now compiles a fresh bundle, stages the
  artifact, unpacks it and boots the extracted bundle; the staged npm tree is
  checked for the `config/` files the one-liner needs.
- `verify:shipped-state` gained the `npm-one-liner-boots` claim (anchored to
  the CLI fallback, the shared seed list and both README promises) and the
  `no-unpublished-container-image-advertised` claim — the docs no longer
  advertise a container image no registry serves.
- The console's toast timer leaked on unmount (`window is not defined` after
  navigation); timers are now cleared and the regression is covered by a spec.
- `SECURITY.md` no longer claims "container images still carry this tag" —
  none is published anywhere — and states the npm package and release asset
  are the published artifacts.

### Changed

- Measured performance baselines re-recorded for this tree in
  `docs/benchmarks.md` (2026-12-11); the request path is byte-identical to
  `0.1.0`, and all budgets still pass.
- Supported-versions table and the issue template name `0.1.3` as current.

## [0.1.0] - 2026-12-10

The first release shipped as an npm package and a standalone single-file
bundle, with measured performance baselines to back the gateway's budgets.
Earlier releases were source releases; this is the first installable artifact.

> **npm follow-up:** the first npm tarball for `0.1.0` carried the repository's
> `link:`/`workspace:*` dependency entries, which npm cannot resolve at install
> time (`EUNSUPPORTEDPROTOCOL`). The standalone bundle is self-contained, so the
> published manifest now drops dependencies and devDependencies, and **`0.1.1`
> was published as `latest` with provenance** as a metadata-only correction.
> A second npm-only patch, **`0.1.2`**, fixes console discovery in the installed
> package: the CLI now finds the SPA shipped at `<pkg>/console`, so
> `aifudogs serve` serves `/console` without setting `AIFUDOGS_CONSOLE_DIR`.
> npm versions are immutable, so earlier npm versions remain superseded on the
> registry; the Git tag, this Release and the portable asset remain `0.1.0`.

> **npm follow-up (the deployment):** the published tarball carried code and no
> **deployment** — no `config/gateway.config.yaml`, no `config/registry.yaml` —
> so the one-liner the README promises, `npm install -g aifudogs && aifudogs
> serve`, refused for want of an identity (`no credential family`) instead of
> booting. A refusal, not a crash, which is why it shipped unnoticed. The
> package now carries the deployment beside the bundle, and the CLI resolves it
> relative to the installed bundle when the working directory has none, so the
> one-liner starts a gateway whose model list comes from the packaged
> registry. The next npm patch carries it.

> **Asset follow-up:** the first portable asset uploaded with this Release was
> flattened to the tarball root, so the bundle resolved its own manifest
> *outside* the tarball and every command in it — `--version` included —
> aborted with `Cannot find module '../package.json'`. The asset now ships
> the npm package's layout (a package root carrying `package.json`, with the
> bundle one level below it and the console beside it), wrapped in exactly one
> top-level directory. The tarball was rebuilt and re-uploaded to this
> Release; `sha256sums.txt` records the current digest. The staging recipe is
> now `scripts/stage-release-asset.ts`, the `verify:release-asset` gate stages
> the asset, unpacks the tarball and runs the extracted bundle, and
> `tests/integration/release-asset-boot.spec.ts` boots a gateway from it.

### Added

- `npm install -g aifudogs` installs the CLI as one self-contained ESM file
  (Node 26 LTS or newer), with the admin console shipped beside it. The
  `aifudogs`, `aifudogs-verify-pack` and `aifudogs-verify-chain` bins are all
  in the package; `@aifudogs/*` stay bundled, so nothing else is installed.
- A portable GitHub Release asset with the standalone bundle, console,
  licence, notice and SBOM, plus SHA-256 checksums. The asset carries the
  npm package's layout, so `npm install -g aifudogs` and the tarball ship the
  same tree.
- A `verify:release-asset` gate: it stages the portable asset, checks the
  layout the bundle's relative resolution depends on, unpacks the tarball and
  runs `--version` on the **extracted** bundle — so a packaging regression
  fails the build instead of the user.
- Measured performance baselines in `docs/benchmarks.md`: service resolution,
  the SSE scanner, gateway overhead, identity and production-shaped load
  scenarios driven by llmsim. Raw reports stay gitignored; the full reports
  attach to the Release.

### Changed

- The version is aligned across the root and every workspace manifest, the
  server version literal, the OpenAPI document, the security support table
  and the issue-template version list. No container image is published to a
  registry: the `Dockerfile` builds one locally, and the docs say so instead
  of advertising a pull-able tag.
- Packing rebuilds and smokes the standalone bundle through a `prepack` hook,
  so a stale bundle cannot be published.

### Fixed

- The published npm package and the portable release asset now ship the
  **deployment** beside the bundle (`config/gateway.config.yaml` and the
  `config/registry.yaml` it points at), and the CLI resolves it relative to the
  installed bundle when the working directory has no configuration of its own.
  Before this, `npm install -g aifudogs && aifudogs serve` refused for want of
  an identity — the tarball carried code and nothing to run it with. The
  working directory still wins over the package, and a `--config` path is
  still read exactly as named. The `verify:release-asset` gate now requires the
  pair in both trees, the boot suite boots the unpacked asset from an **empty**
  working directory with no `--config`, and a `verify:shipped-state` claim
  holds the promise the README makes.
- The console toast's auto-dismiss timer is now cleared when the toast
  provider unmounts. The timer used to outlive the tree and fire against a
  torn-down environment, which surfaced as an unhandled
  `ReferenceError: window is not defined` **after** a test file had passed —
  a failure attributed to an unrelated file. The fix tracks every pending
  dismiss timer and clears them in an effect cleanup, matching what the other
  four console components already did. A new `console-app` toast spec covers
  the surface and asserts that unmounting leaves no timer behind.

## [0.0.2] - 2026-12-02

A maintenance release: the CI lanes are split so a push stays fast, the
dependency tree is refreshed, and the standalone bundle and container path are
proven end to end again.

### Changed

- Node 26 LTS is the runtime in `engines`, the Dockerfile and both workflows.
  pnpm stays pinned at 11.13.1 because 11.29 refuses this workspace's local
  subdependencies.
- Push/PR CI runs only the carrier and unit lanes (`bun run test:unit`). The
  integration lane, the full suite, the coverage ratchet and patch gates, the
  live Keycloak/SCIM round trip, the nginx L7 statelessness and rolling-deploy
  evidence, and the console walk in headless Chrome moved to a nightly
  workflow that fails when a prerequisite is absent instead of skipping.
- The test-lane budget step is out of push CI; the script remains for local
  use, and Vitest is quiet when `CI` is set.
- Refreshed the tooling group: Vitest 5, `@vitest/coverage-v8` 5, ESLint 10,
  oxlint 1.95, Vite 8.4 and node-gyp 13. TypeScript stays on 6, `baseUrl` is
  gone from the shared tsconfig, and Dependabot ignores `typescript >= 7`
  until typescript-eslint can parse it.
- Refreshed the runtime group: `js-yaml` 5, `ioredis` 6, `jose` 6.2,
  `openid-client` 6.9, `pdfkit` 0.21, `@pydantic/genai-prices` 0.2.5 and
  `@deepseek-ai/dsh-scope` 0.2.2-rc.5.

### Fixed

- The single-file bundle inlines the `unicode-properties` trie through its
  browser loader instead of reading `dist/data.trie` beside `import.meta.url`,
  a file the bundle does not ship.
- `js-yaml` 5 throws on an empty document where version 4 returned
  `undefined`; the CLI's `loadYaml()` wrapper restores the contract callers
  rely on, so a whitespace-only config still takes the defaults path.
- `@deepseek-ai/cordis` is a direct link dependency of the plugin package, so
  one Cordis instance serves the tree and the scope filter's module-local
  symbol actually filters.
- node-gyp 13 streams the headers download through a checksum transform into
  `tar.extract()`, whose streaming form tar 8 removed; a pnpm patch hands the
  stream to `Unpack` with the `fs/promises` API, and the container build stage
  copies `patches/` before `pnpm install --frozen-lockfile`.

### Security

- Cleared the 2026-12-01/02 OSV findings with scoped overrides: `cross-spawn`
  7.1.0, `casbin>csv-parse` 7.0.2, `cacache>glob` 14.0.6, `minimatch` 11.0.10
  for the three parents that requested an affected range, `exceljs>uuid`
  11.1.1, `zod` 4.6.6 and `tar` 8.0.2.

## [0.0.1] - 2026-12-01

The first public release: an enterprise LLM gateway with a control plane, an
admin console and a CLI, published as source under Apache-2.0.

### Gateway

- An OpenAI-compatible `/v1/chat/completions` and `/v1/models`, with streaming
  served through a hand-written SSE scanner — no regex splitting, bounded
  buffers, mandatory backpressure, and `X-Accel-Buffering: no`.
- Virtual models as contracts: a caller names a virtual model, the gateway
  resolves it to a provider and model, and the mapping lives in
  `config/registry.yaml` rather than in client code.
- Routing across providers with adapters, streaming pass-through, and
  prefix-aware request compression.
- A signed model registry: publish, distribute and install signed generations.
- Provider-reported usage as the billing truth; self-counted tokens are
  estimates and are never billed.

### Identity and tenancy

- Virtual API keys (Argon2id), with rotation and revocation, plus a resolver
  seam for OIDC, service-account and workload identity.
- Identity is fixed at admission, before the body is read: `principal` and
  `tenant` are required and immutable, and the tenant comes from the
  principal, never from a header or the model.
- No anonymous mode: the gateway refuses to start without a credential family,
  and config API keys are refused on a non-loopback listener.
- An organisation tree with delegations, tenant-scoped storage, and RBAC/ABAC
  over tenant-defined scopes.

### Spend

- Budgets that cap spend before it happens, with a parent's limit acting as a
  ceiling for its whole subtree and unit-level default tags.
- An append-only usage ledger written directly to SQLite, plus a pricing phase
  that turns recorded usage into cost.
- Chargeback reports finance can close, and nightly invoice reconciliation
  that is idempotent per period and refuses to write prices while a hold is
  open.

### Guardrails and audit

- Guardrails that read the stream, with a `revise` action enforced rather than
  advisory.
- A tamper-evident audit hash chain written off the response path, with a
  visible backlog and visible drops instead of silent loss.
- Audit decisions and evidence exports, including the identity of the human
  behind a reconciliation override.

### Cache

- L0 and L1 response caches with prefix-aware keys, deferred writes off the
  response path, purge records, and a proof of streaming fidelity for cached
  responses.

### Console

- An admin SPA covering the overview, organisation, budgets and limits, model
  pricing with draft/publish, routing tables, signed bundles, API keys, audit
  and guardrail decisions, and the cache panel.
- Keyed `en`/`zh` UI bundles, so a Chinese deployment does not need a forked
  front end.

### Platform

- A plugin runtime with declared phases and per-plugin failure policy; plugin
  failures degrade visibly and are never silent.
- A dependency-free prototype data plane kept beside the TypeScript workspace
  as a reference and a 15-check smoke gate.
- A CLI (`serve`, `admin`, `control`, `doctor`, `config`, `keys`, `org`,
  `cache`, `registry`, `audit`, `vendor`) that runs from a built tree with no
  runtime install.
- Packaging: a container image, a single-file esbuild bundle, an Apache-2.0
  `LICENSE` and `NOTICE`, and a generated CycloneDX SBOM.
- Three Vitest lanes (unit, carriers, integration), a manifest-backed skip
  register, and a coverage ratchet with a patch gate.
