# `@aifudogs/gateway-budget`

How budget definitions reach a running data plane
without a control-plane call on the request path (D32).

- **`snapshot.ts`** — the versioned snapshot; canonical JSON, strict
  validation, and per-organization merging. A snapshot that fails any check is
  refused whole.
- **`window.ts`** — `5hour` (tumbling, anchored at the next whole hour after
  creation), `daily`, `monthly` (org timezone), and the reservation key.
- **`reload.ts`** — installation of an already-verified snapshot, with
  single-flight, monotonic generations, and a last-good snapshot that survives
  a bad input. No timer.
- **`warning.ts`** — the once-per-window warning mark, in-process or shared by
  Redis `SET NX` so a fleet does not repeat the header.
- **`labels.ts`**, **`limits-index.ts`** — the display labels and the
  per-target limit index.

The package owns no transport and no SQL. The signed gateway config bundle is
the transport: it authenticates the envelope, so the `budget` section arrives
already verified and the composition root hands it to `installVerified()`.
`@aifudogs/gateway-first-party-plugins` consumes the types and the window
arithmetic.
