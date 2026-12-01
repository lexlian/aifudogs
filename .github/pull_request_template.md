<!--
  The checklist below is the one this repository actually enforces. If a box
  cannot be ticked, say why in the body — a PR that explains an unmet gate is
  reviewable; a PR that quietly skips one is not.
-->

## What this changes

<!-- One paragraph. The problem, then the approach. -->

## Type of change

- [ ] Bug fix (non-breaking)
- [ ] New capability (non-breaking)
- [ ] Breaking change (a gate, a CLI flag, a wire format, or a policy default)
- [ ] Documentation only
- [ ] Vendored tree

## Gates

The chain is `bun run verify:all` — 34 steps, owned by `package.json` and
mirrored in `AGENTS.md`. Run it before you push, not after review.

- [ ] `bun run build` is green.
- [ ] `bun run test` is green (all three lanes: unit, carriers, integration).
- [ ] `bun run verify:all` is green.
- [ ] `bun run lint` is green.

## Coverage

`verify:coverage-diff` requires the **added executable** lines of this change
to reach **90% lines / 85% branches**, or **80%** for a file the change
creates. A comment or a type alias is not debt.

- [ ] Added lines meet the patch-coverage floor.
- [ ] Every new source file appears in the coverage report.
- [ ] A new file with no floor in `config/gates/coverage-thresholds.json` is a
      failure, not an implied 0%.

## Generated artefacts

- [ ] `NOTICE` is regenerated (`bun run gen:notice`) if a dependency, the
      vendored tree, or the workspace package graph changed.
- [ ] `sbom.cdx.json` is regenerated (`bun run gen:sbom`) if the production
      closure changed.
- [ ] `config/registry.yaml` is the only place a model is defined; a new model
      is declared there and nowhere else.

## Vendored tree

If this change touches `vendor/`, the patch log is not optional — the
`vendor/README.md` "Local modifications" section must name the file and the
patch id, and `bun run rescope:vendor:check` must pass. Vendored code keeps
its upstream licence and headers, and its history is never squashed.

- [ ] N/A — no vendored file is touched, **or** the patch log entry is in
      `vendor/README.md` and `rescope:vendor:check` is green.

## Principles

- [ ] AP2 — streaming fidelity: no buffering introduced; SSE responses still
      carry `X-Accel-Buffering: no`.
- [ ] AP3 — the provider's usage block is the billing truth; nothing
      self-counted is billed.
- [ ] AP5 — the Apache-2.0 boundary holds; no AGPL, SSPL, Unlicense or BSL
      dependency, directly or transitively.
- [ ] AP6 — no module imports the plugin runtime directly; the adapter
      boundary is the only way in.
- [ ] AP7 — the core stays thin; new capability is a plugin with a declared
      phase and failure policy.
- [ ] AP8 — degrade visibly, never silently.
- [ ] R1 — the SSE scanner is hand-written; no stream is ever regex-split.
- [ ] R11 — no `console.log` on the hot path.

## Commit and tracking

- [ ] The commit subject is `type(scope): summary` and names the surface it
      touches.
- [ ] The issue number is in the subject when one exists:
      `type(scope): summary (#123)`.
- [ ] One logical change per commit.

## Checklist

- [ ] `bun run verify:docs` and `bun run verify:doc-surfaces` pass — a new
      command, flag, or config key has a row in the documentation.
- [ ] No credential, customer datum, or provider key appears in the diff, the
      logs, or the test fixtures.
- [ ] The change degrades visibly: a failure is a typed error and a log line,
      not a silent default.
