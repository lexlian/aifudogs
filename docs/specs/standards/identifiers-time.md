# Identifiers and timestamps — RFC 9562 and RFC 3339

**Status:** library-mediated (UUID); implemented (timestamps)
**Versions:** RFC 9562 (May 2024), RFC 3339 (July 2002)
**Canonical URLs:**
- <https://www.rfc-editor.org/rfc/rfc9562.html>
- <https://www.rfc-editor.org/rfc/rfc3339.html>
**Licence:** IETF Trust; this page is our summary.

## What it defines

**UUID (RFC 9562).** A 128-bit identifier rendered as five hyphen-separated
groups (`8-4-4-4-12`, 36 characters). The version and variant bits are fixed:

| Version | Meaning |
|---|---|
| v1 | Time-based (MAC address + clock). |
| v4 | Random (122 random bits). |
| v7 | Time-ordered (Unix epoch milliseconds + random). |
| v8 | Custom. |

The gateway uses **v4** (`crypto.randomUUID()`) for the Redis-backed budget
reservation id (`res_<uuid>`); the in-memory state uses a process-local
sequence (`res_<n>`), because it never crosses an instance boundary. A v4 id
is not sortable and carries no information; that is the point.

**RFC 3339 timestamps.** The internet date/time format:

```
YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)
```

`Z` means UTC. Fractional seconds are optional. `Date.prototype.toISOString()`
produces the UTC form with milliseconds (`2026-11-12T08:30:00.000Z`), which is
a valid RFC 3339 timestamp.

## How aifudogs uses it

| Concern | File |
|---|---|
| Budget reservation id (Redis: UUID v4; memory: sequence) | `packages/plugin/src/state-redis.ts`, `packages/plugin/src/state.ts` |
| Request id / trace id | `packages/core/src/codec.ts` |
| Ledger and audit timestamps | `packages/accounting/src/`, `packages/audit/src/` |
| FOCUS `ChargePeriodStart` / `ChargePeriodEnd` | `packages/chargeback/src/focus.ts` |
| Rate-limit reset headers | `docs/specs/api/anthropic-messages.md` (RFC 3339 reset time) |

Timestamps are stored and compared as UTC ISO-8601 strings; the ledger and
audit records never store a local-time string without an offset.

## Conformance notes

- A UUID is **not** a secret and not an authorization token; it is an opaque
  id. The reservation id is a UUID so two gateway instances cannot collide.
- A v4 UUID is random, not time-ordered; do not use it as a sort key.
- `Date` values in the canonical JSON become their ISO-8601 string (see
  [`ed25519-sha256.md`](ed25519-sha256.md)).
- RFC 3339 allows an offset; the gateway normalises to `Z` (UTC) for storage
  and comparison.

## References

- RFC 9562: <https://www.rfc-editor.org/rfc/rfc9562.html>
- RFC 3339: <https://www.rfc-editor.org/rfc/rfc3339.html>
- Local: `packages/core/src/codec.ts`,
  `packages/chargeback/src/focus.ts`
