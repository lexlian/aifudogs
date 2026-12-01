# @aifudogs/gateway-http

The HTTP data plane: six gateway routes on `dsh-host-webserver`, the SSE writer, SSRF egress policy, trusted proxies, readiness, drain, upstream cancellation, the console/admin endpoints, and the observability surface — the `gen_ai.*` span builder and JSON exporter, the Prometheus registry and the design §12.2 metric set, and the §12.3 alert rules.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { defineGatewayServer, GatewayMetrics, JsonlSpanExporter, AlertEvaluator } from '@aifudogs/gateway-http'
```

`/metrics` always serves the full set. The span log and the in-process alert
evaluator are opt-in through `observability.spans` and `observability.alerts`;
both keys are commented in `config/gateway.config.yaml`.

## Tests

```bash
pnpm test packages/http/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
