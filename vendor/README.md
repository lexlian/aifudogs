# Vendored Packages

This directory contains source-vendored copies of the Cordis framework and its
foundation libraries. They are copied into this repository instead of being
depended on via npm, so the gateway owns its framework layer: auditable,
patchable, pinned.

The tree was copied from the **deepseek-harness** monorepo's `vendor/`
directory, which already carries 27 documented local patches (V1–V27). The
gateway inherits that patch log and adds its own entries (G1–G3). Every
vendored package keeps its upstream MIT `LICENSE`, and no upstream copyright
header or history is stripped (architecture principle AP4).

All vendored packages use the **`@aifudogs` scope** — `cordis` →
`@aifudogs/cordis`, `@cordisjs/plugin-loader` →
`@aifudogs/cordis-plugin-loader`. The harness's scope is rewritten by
`pnpm run rescope:vendor`; the npm-published `@deepseek-ai/dsh-scope` still
declares a peer on the harness's scope, so `pnpm-workspace.yaml` overrides that
specifier to this tree — one physical directory, one module instance, one
Cordis.

## Manifest

Upstream: [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness).
Each package lives at `vendor/<directory>/` in that repository.

All nine versions were released together in one public commit,
`60d811de43a819eb4317966845c9fc677c41b50d` — "release(vendor): cordis 4.1.0,
cosmokit 1.9.0, group 1.1.0, hmr 1.1.0, include 1.1.0, loader 1.1.0,
logger-console 1.1.0, schemastery 3.19.0, timer 1.2.0" — on the default
branch. That is the pin: a third party can fetch it and diff the tree here.
The copy is that commit plus the divergences logged under [Local
modifications](#local-modifications) — the `@deepseek-ai` scope rewritten to
`@aifudogs`, and V1–V27 inherited with G1–G3 the gateway's own. `pnpm run
verify:vendor` checks every row against the package's own `package.json`.

| Directory | npm name | Upstream name | Version | Upstream repo | Commit |
|---|---|---|---|---|---|
| `cosmokit/` | `@aifudogs/cosmokit` | `cosmokit` | 1.9.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `schemastery/` | `@aifudogs/schemastery` | `schemastery` | 3.19.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `cordis/` | `@aifudogs/cordis` | `cordis` | 4.1.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `loader/` | `@aifudogs/cordis-plugin-loader` | `@cordisjs/plugin-loader` | 1.1.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `include/` | `@aifudogs/cordis-plugin-include` | `@cordisjs/plugin-include` | 1.1.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `group/` | `@aifudogs/cordis-plugin-group` | `@cordisjs/plugin-group` | 1.1.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `timer/` | `@aifudogs/cordis-plugin-timer` | `@cordisjs/plugin-timer` | 1.2.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `hmr/` | `@aifudogs/cordis-plugin-hmr` | `@cordisjs/plugin-hmr` | 1.1.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |
| `logger-console/` | `@aifudogs/cordis-plugin-logger-console` | `@cordisjs/plugin-logger-console` | 1.1.0 | https://github.com/deepseek-ai/deepseek-harness | `60d811de43a819eb4317966845c9fc677c41b50d` |

The version column is the version the vendored package declares, and the one
in the pinned commit — the harness releases all nine together, so a bump moves
every row to the next release commit.

Third-party dependencies of the vendored packages stay on npm:
`@standard-schema/spec`, `js-yaml`, `chokidar`, `picomatch`,
`@babel/code-frame`, `supports-color`, `node-addon-require-builtin`.

## Why vendored

**T1 is the default; T2 requires a written justification.** Each vendored
package states which of the three justification conditions applies. A package
with no justification is a T1 candidate, and `pnpm run verify:vendor` fails.

- `vendor/cordis` — the framework layer the gateway is built on. It is
  vendored because the gateway's own adaptations (G1–G3) require patches to
  it, and because the framework's API is explicitly unstable: "the API is not
  yet stable and may change without notice."
- `vendor/cosmokit` — Cordis's own dependency. It is vendored with Cordis so
  the framework layer has one owner and one audit trail.
- `vendor/schemastery` — the config-schema library the plugin runtime and the
  configuration surfaces use. Vendored with the framework layer; the harness
  already carries a substantial local patch set (V22).
- `vendor/loader` — the configuration-tree loader the gateway's plugin
  instances are declared through. It carries the harness's local patches
  (V23, V25, V26, V27) that the gateway inherits with it.
- `vendor/include` — the YAML entry-tree plugin the loader composes with.
  Vendored with the loader.
- `vendor/group` — nested plugin groups, used by the loader's tree model.
  Vendored with the loader.
- `vendor/timer` — the periodic-task service the gateway's background work
  (usage flush, budget reconciliation) needs. Vendored with the framework
  layer.
- `vendor/hmr` — hot module reload for development. Vendored with the
  framework layer so a development reload path exists from day one; it is not
  part of the production runtime closure.
- `vendor/logger-console` — the console logger the development runtime uses.
  Vendored with the framework layer.

## Local modifications

Keep this log exhaustive — every divergence from upstream must be listed. Each
entry has a stable ID: remove an entry when its divergence no longer exists,
and never renumber or reuse IDs. The next new entry is **G5**.

The **V** entries are inherited from the harness's patch log; the **G** entries
are the gateway's own.

- **V1 · `hmr/src/index.ts`**: removed the locale YAML imports and the
  `.i18n(...)` config hook, and the `src/locales/` directory. Rationale:
  those imports require a runtime YAML loader hook the gateway does not
  vendor, and the texts only localize config descriptions.
- **V2 · `cordis/package.json`**: regenerated for the gateway release with the
  scoped name, the release version, the publication metadata, and the precise
  bundled-runtime and declaration file entries. The vendored set references
  itself with `workspace:~`.
- **V3 · `cordis/tsconfig.json`**: regenerated to extend the repository-root
  `config/tsconfig.base.json`, emit into `lib/`, and declare project references.
- **V4 · `cordis/src/context.ts`**: local relative imports use explicit `.ts`
  specifiers so TypeScript rewrites the emitted JavaScript to `.js` while the
  declarations keep NodeNext-safe specifiers.
- **V5 · `schemastery/tsdown.config.ts`**: the per-package build-shape
  override the harness added. The gateway builds with `tsc -b` instead, so
  this entry retires when the tree is re-cut.
- **V6 · `cordis/src/fiber.ts`**: the lifecycle hardening the harness added —
  an effect's owner-list wrapper is registered before its setup body runs, a
  synchronous setup failure rolls the collected cleanup back, effect creation
  is rejected while the owner is unloading, and teardown-notification failures
  are contained per observer so one callback cannot starve its peers. The
  gateway's `emit` guard builds on this hardening.
- **V7 · `cordis/src/events.ts`**: the JSDoc enrichment for the public
  plugin-author surface — disposal semantics, waterfall veto, bail conditions.
  Comment-only.
- **V9 · `hmr/src/index.ts`**: module-watcher readiness and native paths;
  `realpath` the watch base and compare config paths by canonical spelling.
- **V10 · `cordis/src/registry.ts`**: the vendored source marks erased imports
  explicitly, so Node's native TypeScript transform never asks for a type as a
  runtime export.
- **V11 · `include/src/index.ts`**: exports upstream's `applyPatches` as
  `applyEntryPatches` and the `!!js` YAML dialect as `entryListSchema`.
- **V14 · `include/src/index.ts`**: persistence results — a flush that still
  has unsaved changes rejects, and a failed refresh reports the unsaved
  runtime changes.
- **V15 · `cordis/src/fiber.ts`**: configuration access — the core owns raw
  config, candidate resolution and awaited updates, and a failed or superseded
  update never replaces the cached config.
- **V16 · `cordis/package.json`**: publishes `src` and exports `./src/*`, so a
  tarball does not carry an export map pointing at absent files.
- **V17 · `cordis/package.json`**: the scope rewrite — every manifest name,
  every internal dependency and every module specifier that reaches the
  vendored set uses the `@aifudogs` names. Re-apply with
  `pnpm run rescope:vendor` after a sync.
- **V22 · `cosmokit/src/index.ts`**: the volatile-config support —
  immutable references, framework-owned commits, and `deepEqual` treating two
  references as equal. The gateway's policy bundles depend on it.
- **V23 · `loader/src/config/entry.ts`**: each entry retains its raw import
  result as `moduleNamespace`, before plugin export normalization.
- **V24 · `timer/locale/en.json`**: local English display metadata.
- **V25 · `loader/src/config/entry.ts`**: lifecycle adaptations — a combined
  context/config update refreshes dependencies locally first, and a disabled
  entry's update awaits disposal.
- **V26 · `loader/src/config/tree.ts`**: cross-tree moves backport
  [cordiverse/cordis#271](https://github.com/cordiverse/cordis/pull/271).
- **V27 · `loader/src/config/tree.ts`**: explicit ids containing `:` are
  accepted.
- **G1 · `cordis/src/events.ts`**: the gateway's emit starvation guard is
  built on the harness's callback enumeration (`EventsService.dispatch`),
  which V6 added. The gateway does **not** patch the framework for it: the
  guard enumerates the listeners and contains each failure in
  `packages/plugin/src/emit.ts`, so the vendored tree stays a faithful
  copy of the harness's patched upstream.
- **G2 · `packages/plugin/src/phase.ts`**: the phase layer is
  implemented in the adapter, not in the framework. The vendored tree is
  unchanged from the harness's copy.
- **G3 · `packages/plugin/src/scope.ts`**: the request scope reuses
  the harness's `dsh-scope` primitive (T1) rather than patching the
  framework. The vendored tree is unchanged from the harness's copy.
- **G4 · `cordis/tsconfig.json`**: all nine vendored `tsconfig.json` files
  now extend `../../config/tsconfig.base.json` because the shared base was
  moved from the repo root into `config/`. Build configuration only — no
  vendored source is changed, and no upstream behaviour is affected.

## Sync procedure

To update a vendored package from upstream:

1. Copy the package's `src/` (and `bin.js`, `README.md`, `LICENSE` if
   changed) from the harness's `vendor/<name>/` over this directory.
2. Run `pnpm run rescope:vendor` — the harness's scope must not survive.
3. Run `node scripts/prepare-vendor.ts` — it restores the single-stage build
   shape (`tsc -b` emits into `lib/`).
4. Re-apply the local modifications listed above, or drop them if upstream
   made them unnecessary — update the log either way.
5. Update the version and commit hash in the manifest table.
6. Run `pnpm install && pnpm run build && pnpm test && pnpm run verify:all`.
