# @aifudogs/gateway-audit

The tamper-evident audit ledger for the gateway: canonical JSON, an
append-only SHA-256 hash chain, head checkpoints, the logging modes, the SIEM
export seam, and the rebuildable query index.

| Concern | Module |
|---|---|
| Canonical JSON and the SHA-256 primitive | [`src/canonical.ts`](src/canonical.ts) |
| The append-only hash chain and `verify()` | [`src/chain.ts`](src/chain.ts) |
| Head checkpoints and expected-head verification | [`src/checkpoint.ts`](src/checkpoint.ts) |
| `metadata_only` / `full_payload` | [`src/mode.ts`](src/mode.ts) |
| The SIEM sink seam and the NDJSON/HTTP sink | [`src/export.ts`](src/export.ts) |
| Splunk HEC, Elasticsearch `_bulk`, Loki push, Kafka | [`src/siem.ts`](src/siem.ts) |
| Checkpoint publication policy (D58) | [`src/publisher.ts`](src/publisher.ts) |
| Incremental export with a lossless cursor | [`src/exporter.ts`](src/exporter.ts) |
| The rebuildable index and the v1 store | [`src/query.ts`](src/query.ts) |

Part of the [aifudogs](../../README.md) workspace. The contract is `src/`:
the hash chain, the checkpoints and the verification route.

## Decision D21 — in-house, not `@pametan/audit-log`

 named `@pametan/audit-log` as the chain primitive. **It is not
published**: `npm view @pametan/audit-log` returns 404 (verified 2026-11-11).
The owner chose an in-house implementation, consistent with the same pattern
already recorded for the SCIM directory (D12), the RBAC engine (D17), and the
`scimgateway` reversal (D20): where a named dependency is unavailable or has a
licence problem, the gateway builds the small, auditable piece itself instead
of taking a replacement of unknown quality.

**This is decision D21.** It keeps
the package at **zero runtime dependencies** (`node:crypto` only), which the
audit path wants anyway: the fewer moving parts between an event and its hash,
the stronger the evidence.

## The chain format

```
genesis (H₀) = 64 zero hex characters, or a caller-supplied seed
payloadₙ     = canonical_json({ seq, at, mode, event })
Hₙ           = SHA-256( UTF-8(Hₙ₋₁ ‖ payloadₙ) )  as lowercase hex
```

`prevHash` is always 64 lowercase hex characters, so the concatenation is
unambiguous without a separator. Each record carries `seq`, `at`, `mode`,
`event`, `prevHash`, and `hash`; the hash covers the first four (through the
canonical payload) and is chained to the previous `hash`.

Canonical JSON is sorted keys, `JSON.stringify` string escaping, ECMAScript
number formatting, `Date` → ISO-8601, and **rejection** of `undefined`,
functions, symbols, bigints, non-finite numbers, and cycles. Rejection is
deliberate: a field silently dropped between writer and verifier would be a
chain that lies. A verifier in another language needs a sorted-key JSON
encoder with the same escaping rules and nothing else.

**The truncation trap.** A chain detects modification, reordering, and middle
deletion — not tail truncation. `verifyChain(records, { expectedHead })` and
`chain.verifyTo(head)` detect it, and the expected head must come from the
checkpoint store, never from the ledger. `verifyChain(records)` without an
expected head reports the shortened chain as valid by design; that is the
control's whole point.

Checkpoints are the versioned record D58 defines:
`{ version, chainId, ledgerId, genesis, seq, hash, at, records, alg?, kid?,
prev?, signature? }`. The signature covers every field except `signature`.
Signing is a seam (`CheckpointSigner`); `Ed25519Signer` / `Ed25519Verifier` are
the dependency-free implementation, and `CheckpointKeyring` pins trusted
public-key fingerprints — an unknown `kid` is a failure, never "trust the new
key". `prev` chains the anchors, so `verifyCheckpointLog()` detects a deleted or
rolled-back anchor (the truncation trap's shadow). A signed checkpoint verified
without a verifier **throws** rather than reporting a pass.

`JsonlAnchorStore` is the append-only anchor log, kept separate from the ledger;
`FileHighWaterMark` remembers the highest head a verifier accepted, so a
truncation that also deletes the newest anchor is still a rollback. Both are
per-chain maps; a database table or an object store is the same interface later
(D43).

## Publication and export

`AuditPublisher` is the policy around `publishCheckpoint`: publish on the record
count or the interval, on drain, on chain close and before an export — and never
the same head twice. The decision runs inside one queue, because two appends in
flight must not both see "enough records" and write two anchors for one head.
Anchors are appended with `JsonlAnchorStore` (or any `AnchorStore`).

`AuditExporter` is the cursor that decides which records have not been shipped:
the cursor advances **only after the sink accepted the batch**, so a failed
export retries exactly those records instead of losing them. It is
single-flight, flushes when `batchSize` accumulates, and optionally on a timer.

Both are wired in `aifudogs serve` from `audit.checkpoint` and `audit.export`;
the drain and close paths drive them, which is what makes `truncation: unknown`
a state a deployment has to choose rather than the only state it can reach.

## Modes

| Mode | Captured |
|---|---|
| `metadata_only` (default, Q3) | metadata plus `inputHash` / `outputHash`; no text |
| `full_payload` | the text, plus the same hashes |

The mode is part of the hashed payload, so it is read from the record, never
inferred from which fields happen to be present. Both modes produce a complete
chain, and the payload hashes are present in both — an investigator can join a
`full_payload` capture to a `metadata_only` window by hash.

## SIEM export

`AuditSink` is the seam: `write(records)` receives batches in ascending `seq`
and resolves when the destination accepted them. `NdjsonHttpSink` is the
vendor-neutral one — `POST` with `content-type: application/x-ndjson`, one
canonical-JSON record per line, byte-identical on retry.

Four named drivers ship behind the same interface (D62):

| Driver | What it sends | Dependency |
|---|---|---|
| `SplunkHecSink` | `POST /services/collector/event`, one HEC event per record (`event`, `time`, `source`, `sourcetype`, optional `index`/`host`) | none |
| `ElasticBulkSink` | `POST /_bulk`, `{index:{_index,_id}}` + the record, `_id` = the record hash so a retry upserts | none |
| `LokiSink` | `POST /loki/api/v1/push`, one labelled stream per batch, nanosecond timestamps | none |
| `KafkaSink` | one message per record on one topic, keyed to one partition so `seq` order survives | `kafkajs`, injected or installed by the deployment |

Three of the four speak the vendor's wire protocol over `fetch`, so nothing
enters the dependency closure. Kafka's protocol is not something to hand-roll:
the sink takes an injected `KafkaProducerLike` (any client whose producer has
`connect`/`send`/`disconnect`), and when none is supplied it lazily imports
`kafkajs` — which the deployment installs itself. `KafkaSink.close()`
disconnects only a producer it created.

**A 2xx is not acceptance.** Splunk answers `200` with a non-zero `code`, and
Elasticsearch's `_bulk` answers `200` with `"errors": true` while individual
documents failed. Both drivers read the body and fail the batch, so a partial
export cannot be mistaken for a delivered one (AP8). `exportToSink` does not
call `close()`; the composition root owns the sink's lifecycle.

## Use

```ts
import {
  AuditChain,
  NdjsonHttpSink,
  exportToSink,
  publishCheckpoint,
  rebuild,
  verifyChain,
} from '@aifudogs/gateway-audit'

const chain = new AuditChain({ mode: 'metadata_only' })
chain.append({
  type: 'administration.delegation.create',
  actor: 'admin:alice',
  action: 'delegation.create',
  target: 'acme/eng',
  outcome: 'allow',
  input: 'grant eng-viewer to bob',
})

const checkpoint = publishCheckpoint({
  chainId: 'ledger-a',
  ledgerId: 'dp-1',
  head: chain.head()!,
  at: new Date(),
})
const result = verifyChain(chain.records(), { expectedHead: checkpoint })
const index = rebuild(chain.records())
const denied = index.query({ actor: 'admin:alice', since: '2026-11-01T00:00:00.000Z' })
```

## Tests

```bash
pnpm test packages/audit
```

The suite is deterministic: the clock is injected, and the export test runs a
local HTTP receiver in-process. No network, no sleeps, no wall-clock reads.

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
