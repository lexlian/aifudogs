# SIEM and log sink formats

**Status:** implemented
**Version:** vendor APIs as documented at the URLs below
**Canonical URLs:**
- Splunk HEC: <https://docs.splunk.com/Documentation/Splunk/latest/Data/UsetheHTTPEventCollector>
- Elasticsearch Bulk: <https://www.elastic.co/guide/en/elasticsearch/reference/current/docs-bulk.html>
- Grafana Loki: <https://grafana.com/docs/loki/latest/reference/loki-http-api/>
- Apache Kafka protocol: <https://kafka.apache.org/protocol.html>

**Licence:** vendor documentation; this page is our summary.

## What they define

The audit chain has one canonical record. These sinks are **delivery
adapters**, not different audit formats: each one carries the same JSON record.

### NDJSON over HTTP

Newline-delimited JSON: one complete JSON object per line, `Content-Type:
application/x-ndjson`. It is the default sink and the simplest replayable
format.

### Splunk HTTP Event Collector (HEC)

```
POST https://<host>:8088/services/collector/event
Authorization: Splunk <token>
Content-Type: application/json

{ "event": { ... }, "source": "...", "sourcetype": "...", "index": "...", "time": 1234567890 }
```

`event` may be a string or a JSON object. `time` is epoch seconds. The response
is a JSON object with `code` and `text`; a non-zero `code` is a delivery
failure.

### Elasticsearch Bulk API

```
POST /_bulk
Content-Type: application/x-ndjson

{"index":{"_index":"aifudogs-audit"}}
{"...record..."}
```

The body is **NDJSON action/document pairs**, not a JSON array. Each action
line names the operation and the target index; the next line is the document.

### Grafana Loki push API

```
POST /loki/api/v1/push
Content-Type: application/json

{ "streams": [ { "stream": { "job": "aifudogs" }, "values": [ ["<ns>", "<line>"] ] } ] }
```

Timestamps are nanoseconds since the epoch, encoded as strings. Labels are the
stream selector; the line is the log body.

### Apache Kafka

The Kafka protocol is a binary TCP protocol (produce/fetch, topics, partitions,
offsets). The gateway uses a producer, not a custom wire implementation: the
`kafkajs` client is injected or lazily loaded, and the sink writes one message
per audit record.

## How aifudogs uses it

| Concern | File |
|---|---|
| Sink interface and all four drivers | `packages/audit/src/siem.ts` |
| NDJSON exporter | `packages/audit/src/exporter.ts` |
| Sink selection from config | `packages/cli/src/config.ts` |
| Tests | `packages/audit/tests/`, `tests/integration/siem-export.spec.ts` |

The record written to every sink is the same chained `AuditRecord`; the sink
changes the transport, not the schema. A failed write is a recorded
degradation, not a request failure (the audit plugin is `fail-open`).

## Conformance notes

- Splunk HEC and Elasticsearch `_bulk` are **vendor APIs**, not IETF standards.
  The canonical URLs above are the normative source.
- The Elasticsearch body is NDJSON action/document pairs; sending a JSON array
  is a common mistake and is rejected by Elasticsearch.
- Loki timestamps are nanoseconds-as-strings; a millisecond number is the
  other common mistake.
- Kafka's client is not a hard dependency: a deployment that does not use the
  Kafka sink does not install `kafkajs`.

## References

- NDJSON: <https://github.com/ndjson/ndjson-spec>
- Splunk HEC: <https://docs.splunk.com/Documentation/Splunk/latest/Data/UsetheHTTPEventCollector>
- Elasticsearch Bulk: <https://www.elastic.co/guide/en/elasticsearch/reference/current/docs-bulk.html>
- Loki HTTP API: <https://grafana.com/docs/loki/latest/reference/loki-http-api/>
- Kafka protocol: <https://kafka.apache.org/protocol.html>
- Local: `packages/audit/src/siem.ts`
