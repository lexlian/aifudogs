# @aifudogs/gateway-provider

Provider adapters and the streaming core: OpenAI-compatible/local/oMLX dispatch, the byte-level SSE scanner, the `eventsource-parser` oracle, failure classification, and credential references.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { SSEByteScanner, createOpenAICompatibleDispatch } from '@aifudogs/gateway-provider'
```

## Tests

```bash
pnpm test packages/provider/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
