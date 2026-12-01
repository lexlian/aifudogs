# @aifudogs/gateway-llm-adapter

The first-party `LlmAdapter` that registers the gateway with `dsh-llm` and appears in `llm/stream`, plus the atomic route swap.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { GatewayLlmAdapter } from '@aifudogs/gateway-llm-adapter'
```

## Tests

```bash
pnpm test packages/llm-adapter/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
