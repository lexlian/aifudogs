# Reference edge configuration

These files are the shipped reference for putting **aifudogs** behind a load
balancer. They exist because the three defaults that break LLM streaming are
still the defaults:

| Problem | Wrong default | This configuration |
|---|---|---|
| Connection balancing | round robin | `least_conn` |
| Response handling | buffering | `proxy_buffering off` |
| Long generations | 60 s read timeout | `proxy_read_timeout 86400s` |

- `nginx.conf` — NGINX OSS (BSD-2-Clause).
- `k8s/gateway.yaml` — Deployment, Service, and an NGINX Ingress with the
  streaming annotations, plus an upstream ConfigMap with `least_conn`.
- `k8s/reconcile-cronjob.yaml` — the nightly invoice reconciliation as a
  CronJob. It exits `3` when a month does not reconcile or an organization's
  price writes are on hold, so a failed Job is the alert.
- `systemd/aifudogs-reconcile.{service,timer}` — the same job for a host
  install, with `OnFailure` as the alert hook.

The manifests reference `aifudogs/gateway:0.0.2`. **No image is published to
any registry**, so build and push it to your own registry first, then point
the manifests at it:

```bash
docker build -t aifudogs/gateway:0.0.2 .
docker tag aifudogs/gateway:0.0.2 <your-registry>/aifudogs/gateway:0.0.2
docker push <your-registry>/aifudogs/gateway:0.0.2
```

The gateway also emits `X-Accel-Buffering: no` on every streaming response, so
a correctly configured intermediary disables buffering even if the route-level
setting is missed.

## Scaling past one instance

Two replicas need shared state, not just a balancer. Add to the gateway's
config:

```json
{ "state": { "redis": { "url": "redis://cache:6379", "prefix": "aifudogs" } } }
```

Without it each instance counts its own budget, so a team can spend its daily
limit twice. An unreachable Redis is a startup failure by design. See the
deployment section of [`docs/architecture.md`](../docs/architecture.md).
The statelessness claim (one key served by both replicas, one counter, a
mid-stream kill that loses no reservation) is proven by
[`tests/integration/two-instance-l7.spec.ts`](../tests/integration/two-instance-l7.spec.ts),
which runs real nginx in front of two real processes:

```bash
AIFUDOGS_L7_E2E=1 REDIS_URL=redis://127.0.0.1:6379 npx vitest run tests/integration/two-instance-l7.spec.ts
```

## Verification

`pnpm run verify:edge-config` lints both files. It fails when
`proxy_buffering off`, `least_conn`, or a read timeout of at least 300 s is
missing. The end-to-end probe (`tests/integration/edge-probe.spec.ts`) proves
that a streaming hop preserves inter-token intervals and that a buffering hop
does not.

Do not put a CDN in front of `/v1/*` unless it is explicitly configured for
SSE passthrough: CDNs buffer SSE by default.
