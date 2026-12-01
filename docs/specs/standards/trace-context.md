# W3C Trace Context

**Status:** implemented
**Version:** W3C Recommendation, 23 November 2021
**Canonical URL:** <https://www.w3.org/TR/trace-context/>
**Licence:** W3C; this page is our summary.

## What it defines

Trace Context standardises the `traceparent` and `tracestate` headers so a
request can be correlated across services without a vendor SDK.

**`traceparent`** is four hyphen-separated fields:

```
00-<32 hex trace-id>-<16 hex parent-id>-<2 hex trace-flags>
```

| Field | Length | Rules |
|---|---|---|
| `version` | 2 hex | `00` today. A higher version is accepted if the first two fields are parseable. |
| `trace-id` | 32 hex | Must not be all zero. |
| `parent-id` | 16 hex | Must not be all zero. |
| `trace-flags` | 2 hex | Bit 0 is `sampled`. |

**`tracestate`** is an optional, comma-separated list of vendor key/value
pairs (`key=value`), ordered by the caller. It carries vendor-specific state
alongside the trace.

**Invalid input:** a malformed `traceparent` is not trusted. The receiver
starts a new trace rather than attaching the request to a forged trace id.

## How aifudogs uses it

| Concern | File |
|---|---|
| `traceparent` build / parse / format | `packages/core/src/codec.ts` (`traceparent`, `parseTraceparent`, `formatTraceparent`) |
| Request-path continuation and echo | `packages/http/src/server.ts` (`resolveTrace`) |
| Trace id in spans and audit records | `packages/http/src/spans.ts`, `packages/audit/src/` |
| Tests | `packages/core/tests/codec.spec.ts`, `packages/http/tests/server.spec.ts` |

Behaviour:

- A **well-formed** inbound `traceparent` is continued: the inbound trace id
  is kept and a new parent id is generated for this hop.
- A **malformed** inbound value is ignored and a new trace starts. A forged
  trace id must not attach a request to someone else's trace.
- The echoed header is always version `00`, with the `sampled` flag from the
  inbound context (defaulting to sampled).
- `X-Gateway-Trace-Id` from the design is shipped **as** `traceparent`, not as
  a second proprietary header.

## Conformance notes

- The gateway does not propagate `tracestate` into the response; it is parsed
  only where a downstream adapter needs it.
- The trace id is also the correlation id in the structured span and the audit
  record, so the two planes join on the same value.
- A client-supplied trace id is **not** an authorization signal; it is
  observability metadata only.

## References

- W3C Trace Context: <https://www.w3.org/TR/trace-context/>
- W3C Trace Context Level 2: <https://www.w3.org/TR/trace-context-2/>
- Local: `packages/core/src/codec.ts`,
  `packages/http/src/server.ts`
