# @aifudogs/gateway-routing

The failover walk, the fallback classification table, retry-policy mapping to `dsh-llm`, per-target cooldown, and credential injection.

A model address (`<provider>/<model>` pin or `<virtual_model>` ring) is resolved by the registry; this package walks the ordered pair list it returns. Tier-based routing and cost/latency candidate ordering are gone: a virtual model's admin order is the order, and `maxAttempts` bounds how far the walk goes. (`<group>/<model>` is retired — the shipped grammar refuses it.)

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { classifyFailure, failoverDispatch } from '@aifudogs/gateway-routing'
```

## Tests

```bash
pnpm test packages/routing/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
