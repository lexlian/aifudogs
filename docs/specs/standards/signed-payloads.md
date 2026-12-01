# Signed payloads — normative byte contract

**Status:** normative. This page describes bytes that are already shipped; it does
not propose a change. A producer change that moves any of these bytes invalidates
historical evidence, so the bytes are pinned by golden vectors in
`packages/cache/tests/canonical-conformance.spec.ts`.

**Authority:** the recorded decision to extend the golden-vector corpus rather
than consolidate code. The duplicated canonical-JSON serializers are
deliberate: the copies are gated, not merged.

**Scope:** every payload that is hashed or signed by the audit/evidence, config
bundle and SIEM paths, plus the standalone verifiers that reproduce them.

---

## 1. The two families

There are exactly two byte grammars. They have **opposite** newline and array
rules and must not be harmonised without a wire-contract rewrite.

| | JSON family | Line family |
|---|---|---|
| Serialization | compact canonical JSON (§2) | UTF-8 text lines |
| Object keys | sorted by UTF-16 code unit | n/a |
| Array order | **preserved** as given | **sorted** before serialization |
| Trailing newline | **none** — the payload ends with `}` or `]` | **every line ends with `\n`, including the last** |
| Signed with | Ed25519 (base64), or HMAC-SHA256 (hex) for the retired budget snapshot (§2.5) | Ed25519 (base64) |
| Members | record hash, checkpoint, control map, policy/budget/registry bundles | evidence-pack manifest, SIEM batch |

The trailing-newline rule is the most common source of silent invalidation:
adding a newline to a JSON-family payload, or omitting the final newline in a
line-family payload, changes the signed bytes.

---

## 2. Canonical JSON (JSON family)

All JSON-family payloads use one byte rule, implemented independently in five
production modules and three standalone-script copies (§5):

1. Serialize to UTF-8 with no whitespace.
2. Sort object keys by **UTF-16 code unit** (`Array.prototype.sort()` default
   comparator). `JSON.stringify` performs the string escaping. Numbers use
   ECMAScript `Number::toString`; only finite numbers and safe integers are
   reproducible across languages.
3. Arrays keep their **insertion order** — sorting applies to object keys only.
   `["b","a"]` and `["a","b"]` are different signed payloads.
4. `null`, strings, booleans, arrays and plain objects are representable.
   Non-finite numbers, `undefined`, functions, symbols, bigint, cyclic
   references and (in the strict copies) non-plain objects are rejected rather
   than silently dropped (AP8).
5. No trailing newline. The payload is the exact text passed to the signer or
   hasher.

The production copies are:
`packages/audit/src/canonical.ts`, `plugin/src/bundle.ts`,
`budget/src/snapshot.ts:151`, `registry/src/bundle.ts:293` and the plugin copy
used by the policy compiler. They differ in strictness (§4); the golden-vector
suite pins each divergence.

### 2.1 Record hash

**Producer:** `audit/src/chain.ts:141-157` (`recordPayload`, `recordHash`).

```
payload = canonicalJson({ seq, at, mode, event })
hash    = sha256( prevHex || payload )        // lowercase hex, 64 chars
genesis = "0000000000000000000000000000000000000000000000000000000000000000"
```

The fields are exactly `seq`, `at`, `mode`, `event` — no `hash`, no `prevHash`.
`prevHex` is the ASCII hex string of the preceding record's hash (not raw
bytes), concatenated with no separator. `seq` is gap-free from 1. The `mode` is
one of `metadata_only` / `full_payload` (lowercase, underscore). Hash output is
lowercase hex; it is never base64.

### 2.2 Checkpoint signature

**Producer:** `audit/src/checkpoint.ts:167-183` (`checkpointPayload`).

```
payload = canonicalJson({
  version, chainId, ledgerId, genesis, seq, hash, at, records,
  ...(alg   === undefined ? {} : { alg }),
  ...(kid   === undefined ? {} : { kid }),
  ...(prev  === undefined ? {} : { prev: { seq, hash } }),
})
signature = Ed25519(payload)                  // base64
```

`records` must equal `seq`. The `signature` field itself is **never** part of the
payload, so adding it to a parsed checkpoint does not change the bytes. `alg` is
the exact string `Ed25519` (capital E, lowercase "d25519"). A `prev` covers both
`seq` and `hash`, with its keys sorted (`hash` before `seq`) by the canonical
rule. The standalone reproduction is `scripts/verify-audit-chain.mjs`
(`checkpointPayload`).

### 2.3 Control map

**Producer:** `audit/src/control-map.ts:231-234` (`controlMapPayload`).

```
payload = canonicalJson(document)             // { version, rules }
hash    = sha256(payload)                      // lowercase hex
signature = Ed25519(payload)                   // base64, field alg = "Ed25519"
```

`rules` is an **array, in declared order** — its order is part of the signed
document and its hash. Object keys inside each rule (`clause`, `dataClass`,
`reason`, `requires`, `rule`, `verdict`) are sorted; array order is not.

### 2.4 Policy bundle

**Producer:** `policy/src/compile.ts:365-387` (`compilePolicyBundle`), using the
plugin `canonicalJson`.

```
generationDigest = sha256(canonicalJson({ version, config, compiledAt }))
generation       = `gen_${version}_${generationDigest.slice(0, 16)}`
payload          = canonicalJson(unsigned)     // formatVersion, version,
                                              // generation, config, compiledAt
signature        = Ed25519(payload)             // base64
```

The generation id is derived from the *inner* payload (before `generation`
exists); the signature covers the *unsigned bundle*, which is a different
payload. `formatVersion = 3`. `config` is a plain object whose keys are sorted
recursively; any nested arrays preserve order.

### 2.5 Budget snapshot — retired

**Retired.** The six-key schema cut (`99ae97d`, 2026-11-24) removed
`budgets.signerSecret`, so the HMAC-SHA256 budget payload no longer exists:
`budget/src/snapshot.ts` no longer produces it, and no shipped code signs or
verifies it. The budget snapshot now travels as the `budget` section of the
one signed `GatewayConfigBundle` (§2.4), whose Ed25519 signature is the trust
root. The only remaining digest over a snapshot is the control plane's
`content id` (`control/src/api.ts`), which is an identifier and never a
verification result.

The bytes are recorded here because historical evidence may quote them:

```
payload = canonicalJson({
  generation, compiledAt, timezones,
  tags: tags ?? [],
  limits,
  ...(rateLimits === undefined ? {} : { rateLimits }),
  exceptions,
})
signature = HMAC-SHA256(sharedSecret, payload)  // lowercase hex, NOT base64
```

`rateLimits` was included only when the producer declared it, so a snapshot
signed before the field existed still verified. `tags` defaulted to `[]`. This
was the only family that used a symmetric HMAC and a **hex** signature — it was
not an Ed25519/base64 signature and must not be verified with one.

### 2.6 Registry bundle

**Producer:** `registry/src/bundle.ts:312-324` (`registryBundlePayload`).

```
payload = canonicalJson({
  format, alg, generation, issuedAt,
  ...(expiresAt === undefined ? {} : { expiresAt }),
  kid, providers, models, virtualModels,
})
signature = Ed25519(payload)                   // base64
```

`format = 3`; `alg = "Ed25519"` (exact casing). Every field except `signature`
is included, including `kid` and `alg`, so substituting a key identity breaks
the signature instead of selecting another verifier for the same bytes.
`providers`, `models` and `virtualModels` are arrays in declared order.
`undefined` members are omitted by this serializer.

---

## 3. The line family

Both line-family payloads are UTF-8 text built by mapping entries to lines and
joining with `''`. Every line carries its own `\n`, so the last byte of the
payload is always `0x0a`. Sorting is by the whole line's key (path or hash),
using UTF-16 code-unit order for paths. There is no JSON quoting or escaping.

### 3.1 Evidence-pack manifest

**Producer:** `audit/src/pack.ts:111-127` (`evidencePackSigningPayload`).
**Standalone copies:** `scripts/verify-audit-pack.mjs:205-210` (`signingPayload`)
and `scripts/verify-audit-chain.mjs:139-144` (`signingPayload`).

```
payload = [...members]
  .sort(byPath)                         // UTF-16 code-unit order
  .map(m => `${m.path}:${m.sha256}\n`)
  .join('')
signature = Ed25519(payload)             // base64, alg = "Ed25519"
```

One line per member, sorted by `path`. Each `sha256` is **lowercase hex**, 64
characters. Metadata (`chainId`, `ledgerId`, `createdAt`) is outside the
signature by contract. The manifest must not list itself as a member. A missing
final newline is a different payload and fails verification.

### 3.2 SIEM batch

**Producer:** `audit/src/siem.ts:131-140` (`batchSignaturePayload`).

```
payload = records
  .map(record => record.hash)
  .sort()                                // sort the hashes, NOT the records
  .map(hash => `${hash}\n`)
  .join('')
signature = Ed25519(payload)             // base64, carried in a signature header
```

The payload is a **sorted set of record hashes**, so it is independent of ledger
order and of the vendor wire format. This is the intentional opposite of the
control map (§2.3), which signs its `rules` array in declared order, and of the
record chain (§2.1), which is order-sensitive by construction.

---

## 4. Intentional divergences (do not "fix")

| Dimension | Values | Why it stays |
|---|---|---|
| Trailing newline | JSON family: none. Line family: every line incl. last. | Two different wire contracts; a change invalidates every existing signature. |
| Array order | JSON family preserves; line family sorts (by path or hash). | Order is semantic for rules/models/candidates; it is deliberately erased for a set of pack members or batch hashes. |
| Serializer strictness | `audit/src/canonical.ts` rejects `undefined`, non-finite, non-plain objects and renders `Date` as ISO; cache/plugin/budget/registry relax or differ; the three script copies reject `Date` and are strict on `undefined`/non-finite. | Dependency edges (AP6, registry scope) and the standalone boundary; gated by golden vectors, not merged (`00-… §9.4`). |
| Signature encoding | Ed25519 → **base64** (checkpoint, pack, control map, policy, registry, SIEM). The budget snapshot's HMAC-SHA256 → **lowercase hex** family is retired (§2.5); `createHmacSigner` still serves the legacy policy-bundle path. | Symmetric vs asymmetric; the two encodings are not interchangeable. |
| Hash encoding | All record/checkpoint/member/control hashes → **lowercase hex**, 64 chars. | Never base64; the genesis is 64 ASCII `0` characters. |
| Algorithm casing | Wire `alg` field is exactly `Ed25519`. Bundle `format`/`formatVersion` are `3`. | The verifier compares the literal string; a case change is a wire break. |
| `alg` in payload | Registry includes `alg` and `kid` in the signed payload; checkpoint includes them only when signed; pack carries `alg` outside the signed line payload. | Each consumer's trust model differs; all are pinned. |

A sixth serializer or any drift incident reopens the consolidation decision;
until then duplication is the accepted state.

---

## 5. The standalone-verifier boundary — required duplication

The three CLIs `scripts/verify-audit-chain.mjs`, `scripts/verify-audit-pack.mjs`
and `scripts/replay-route-evidence.mjs` deliberately import **no gateway package**
and use only `node:` builtins. The product property is that an auditor can verify
evidence without trusting the producer's code, so these scripts may not import
shared canonicalization: doing so would introduce a dependency edge to the very
code being checked and would break the offline, dependency-free verification
story. That is the explicit decision: keep the gated copies, and pin script
bytes with golden vectors instead of sharing code.

The duplication is therefore **required**, not accidental:

| Script | Script-local helper(s) | Family pinned |
|---|---|---|
| `verify-audit-chain.mjs` | `canonicalJson`, `sha256Hex`, `signingPayload`, `checkpointPayload` | JSON (§2.2) + line (§3.1) + record hash (§2.1) |
| `verify-audit-pack.mjs` | `signingPayload` | line (§3.1) |
| `replay-route-evidence.mjs` | `canonicalJson`, `sha256Hex`, `candidatesDigest` | candidate-set digest of §2 + hex hashing |

Each script runs directly with Node, and the replay CLI also has a root-manifest
alias:

```bash
node scripts/verify-audit-chain.mjs <pack-dir> [--json]
node scripts/verify-audit-pack.mjs <pack-dir> --key <spki-pem-path> [--json]
pnpm run replay:route-evidence -- <pack-dir> [--test-set <path>] [--json]
```

To make drift detectable without importing shared code, these helpers are
exported as ESM named exports **only** for the golden-vector suite. The CLI entry
point is guarded so importing the module has no side effects; when executed
directly the scripts produce byte-identical output and exit codes. The suite:

- pins each helper's current bytes as **accepted copies** (not as a proposal to
  merge them);
- asserts the two `signingPayload` copies agree with each other and with the
  producer's `evidencePackSigningPayload`;
- asserts the script `canonicalJson` copies agree with the shared corpus on all
  values they accept, and pins their stricter divergences;
- scans the three script sources and asserts **zero** `@aifudogs` package
  references, protecting the independence property.

Any change to a script-local helper must be accompanied by an intentional update
of its golden vector. A vector that changes without a corresponding spec change
is a drift incident and reopens the consolidation decision.
