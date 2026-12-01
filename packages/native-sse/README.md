# @aifudogs/gateway-sse-native

The optional N-API binding for the SSE scanner line walk. A pure-JS fallback always exists; CI proves both produce identical events.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
pnpm run build:native
```

## Tests

```bash
pnpm test packages/native-sse/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
