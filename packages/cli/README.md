# @aifudogs/gateway-cli

The `aifudogs` CLI: serve, admin, control serve/reconcile, doctor, config check/dump, keys, vendor, and version — with lazy per-command imports, `--json`, and structured startup diagnostics.

`control reconcile` is the nightly invoice reconciliation: it runs
against the control-plane database, is idempotent per `(period, invoice)`, and
exits `3` when a month does not reconcile or an organization's price writes
are on hold.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
pnpm run build && ./packages/cli/bin/aifudogs.mjs doctor --json
```

## Tests

```bash
pnpm test packages/cli/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
