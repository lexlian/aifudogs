# @aifudogs/gateway-cache

L0 prompt-cache awareness and the L1 response-cache store: stable/variable prefix
segmentation, the provider-agnostic prefix plan, the Anthropic `cache_control`
and OpenAI `prompt_cache_key` adapters, the prefix-discipline linter, the
minimum-prefix check, the economics advisor, and the L1 store with
single-flight.

Part of the [aifudogs](../../README.md) workspace. The cache decisions are
recorded in the package's own doc comments and in [`docs/architecture.md`](../../docs/architecture.md).

## Use

```ts
import { applyAnthropicBreakpoints, planPrefix, anthropicPrefixInput } from '@aifudogs/gateway-cache'

const body = JSON.parse(prompt) as AnthropicBody
const plan = planPrefix(anthropicPrefixInput(body), { namespace: scope.cacheNamespace, style: 'anthropic' })
const { body: marked, breakpoints } = applyAnthropicBreakpoints(body, plan, { ttl: '5m' })
```

For the L1 store:

```ts
import { MemoryCacheStore, SingleFlight } from '@aifudogs/gateway-cache'

const store = new MemoryCacheStore({ maxEntries: 1_000 })
const flight = new SingleFlight<readonly StreamChunk[]>()
```

## Tests

```bash
pnpm test packages/cache/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
