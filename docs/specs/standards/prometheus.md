# Prometheus text exposition format 0.0.4

**Status:** implemented
**Version:** text exposition format 0.0.4
**Canonical URL:** <https://prometheus.io/docs/instrumenting/exposition_formats/>
**Licence:** Prometheus documentation (Apache-2.0); this page is our summary.

## What it defines

Prometheus scrapes a plain-text metrics endpoint. Format `0.0.4` is the
long-standing text format:

```
# HELP <metric_name> <help text>
# TYPE <metric_name> counter|gauge|histogram|summary|untyped
<metric_name>{<label>="<value>",...} <value> [<timestamp>]
```

Rules the gateway follows:

- A metric name matches `[a-zA-Z_:][a-zA-Z0-9_:]*`; a label name matches
  `[a-zA-Z_][a-zA-Z0-9_]*`.
- `# HELP` and `# TYPE` appear once per metric family, before its samples.
- Counters end in `_total`; histograms expose `_bucket`, `_sum`, and `_count`
  with a `le` label on the buckets.
- Label values are escaped (`\\`, `\"`, `\n`).
- The endpoint is served as `text/plain; version=0.0.4`.

**Alerting rules** are a separate YAML format (`groups` → `rules` with `alert`,
`expr`, `for`, `labels`, `annotations`), evaluated by Prometheus or by the
gateway's in-process evaluator.

## How aifudogs uses it

| Concern | File |
|---|---|
| Metric registry and text rendering | `packages/http/src/metrics.ts` |
| `GET /metrics` response and content type | `packages/http/src/routes/health.ts` (`text/plain; version=0.0.4`), route registration in `packages/http/src/server.ts` |
| Alert rules | `deploy/observability/prometheus-rules.yaml` |
| In-process alert evaluator | `packages/http/src/alerts.ts` |
| Grafana dashboard | `deploy/observability/grafana-dashboard.json` (schema v39) |
| Tests | `packages/http/tests/metrics.spec.ts`, `tests/integration/metric-names.spec.ts` |

The exposition is **hand-rolled**; there is no `prom-client` dependency. The
metric names are the design §12.2 set, and `gateway_cost_usd` is the one
deliberate non-`_total` name because that is the series the dashboard reads.

## Conformance notes

- A series is emitted only after it was observed; the registry does not
  fabricate a zero.
- The gateway does not expose the OpenMetrics `# EOF` marker; it serves the
  `0.0.4` text format, not OpenMetrics 1.0.
- The alert rules are duplicated as an in-process evaluator so a deployment
  without Prometheus still fires the same conditions; the two are tested
  against each other.

## References

- Exposition formats: <https://prometheus.io/docs/instrumenting/exposition_formats/>
- Alerting rules: <https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/>
- Local: `packages/http/src/metrics.ts`,
  `deploy/observability/`
