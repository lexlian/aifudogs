# Suites that are deliberately local-only

A suite that cannot run in CI is recorded here rather than pretending a CI job
proves it. `verify:test-manifest` reads this file by default when a manifest row
names `ci_job none` and carries a prerequisite flag; `AIFUDOGS_TEST_ENVIRONMENTS`
points the gate at a different register when a deployment keeps one elsewhere.

| Suite | Why it is local-only | Owner |
|---|---|---|
| `tests/integration/local-llm.spec.ts` | local-only: needs a shared local model server | gateway |
| `tests/integration/cli-serve-key.spec.ts` | local-only: spawns `aifudogs serve` and issues keys through the control API | cli |
| `tests/integration/load-omlx.spec.ts` | local-only: needs a real local model and its key | load |
| `tests/integration/console-e2e/` | local-only: an operator-driven CRUD and traffic walk against a built console | console |
