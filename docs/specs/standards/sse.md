# Server-Sent Events — WHATWG HTML, §9.2

**Status:** implemented
**Version:** WHATWG HTML living standard (Server-Sent Events section)
**Canonical URL:** <https://html.spec.whatwg.org/multipage/server-sent-events.html>
**Licence:** WHATWG (CC BY 4.0 for the standard); this page is our summary.

## What it defines

An SSE stream is an HTTP response with:

```
Content-Type: text/event-stream
Cache-Control: no-cache
```

The body is UTF-8 text divided into **events** by a blank line. Each event is
a sequence of fields:

| Field | Meaning |
|---|---|
| `data:` | One line of the event payload. Multiple `data:` lines are joined with `\n`. |
| `event:` | The event type; defaults to `message`. |
| `id:` | The event id; the client remembers it and sends `Last-Event-ID` on reconnect. |
| `retry:` | Reconnection delay in milliseconds. |
| `:` (comment) | Ignored; often used as a heartbeat. |

A line ending may be `\n`, `\r\n`, or `\r`. A leading space after the colon is
removed. An event with no `data:` is not dispatched. The stream ends when the
connection closes; a client may reconnect with `Last-Event-ID`.

SSE is a **one-way** stream (server → client) over ordinary HTTP. It is not
WebSocket and has no client→server frames.

## How aifudogs uses it

| Concern | File |
|---|---|
| Byte-level SSE scanner (hand-written, R1) | `packages/provider/src/sse.ts` |
| `eventsource-parser` oracle for equivalence tests | `packages/provider/src/oracle.ts` |
| SSE writer: backpressure, heartbeat, `X-Accel-Buffering: no` | `packages/http/src/sse.ts` |
| Terminal frame on truncation / abort / guardrail block | `packages/http/src/server.ts`, `packages/plugin/src/` |
| Tests | `packages/provider/tests/sse*.spec.ts`, `packages/http/tests/` |

The scanner never regex-splits a chunk: a partial line and a partial frame
survive chunk boundaries. The writer awaits `drain` when `res.write()` returns
`false`, and a disconnect releases the writer. The response carries
`X-Accel-Buffering: no`; the edge reference is `proxy_buffering off`.

## Conformance notes

- **`data: [DONE]` is not SSE.** It is the OpenAI chat-completions sentinel
  that marks the end of the provider's stream. The gateway treats it as a
  protocol sentinel, not as an SSE event type.
- The gateway does not use the browser `EventSource` API on the server; the
  console uses it for the live channel, which is why the cookie session exists.
- An SSE response is never gzip-compressed; `dsh-host-webserver` already
  excludes `text/event-stream`.
- The scanner is the correctness boundary: a frame split across TCP chunks
  must produce exactly one event, and a partial line at EOF is a terminal
  condition, not a silent drop.

## References

- WHATWG SSE: <https://html.spec.whatwg.org/multipage/server-sent-events.html>
- `eventsource-parser`: <https://github.com/rexxars/eventsource-parser>
- Local: `packages/provider/src/sse.ts`,
  `packages/http/src/sse.ts`
