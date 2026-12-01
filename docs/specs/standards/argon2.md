# Argon2 — RFC 9106

**Status:** library-mediated
**Version:** RFC 9106, September 2021
**Canonical URL:** <https://www.rfc-editor.org/rfc/rfc9106.html>
**Licence:** IETF Trust; this page is our summary.

## What it defines

Argon2 is a memory-hard password-hashing function. It has three variants:

| Variant | Indexing | Use |
|---|---|---|
| **Argon2d** | data-dependent | Maximum GPU/ASIC resistance; side-channel sensitive. |
| **Argon2i** | data-independent | Side-channel resistant; weaker against time-memory trade-offs. |
| **Argon2id** | hybrid | **The recommended default** for password and secret hashing. |

Parameters:

| Parameter | Meaning | Gateway value |
|---|---|---|
| `m` | memory cost, in KiB | **19 456** (19 MiB) |
| `t` | time cost (iterations) | **2** |
| `p` | parallelism (lanes) | **1** |
| `salt` | per-secret random salt | 16 bytes, hex-encoded |
| `tag` | output length | **32 bytes** (256 bits) |

The RFC's PHC-style encoded form is:

```
$argon2id$v=19$m=19456,t=2,p=1$<salt>$<tag>
```

The gateway stores the salt and the derived tag separately (hex-encoded); the
plaintext secret is never stored.

The gateway's values are the **OWASP Password Storage Cheat Sheet** baseline
for Argon2id (`m=19456 KiB, t=2, p=1`), not an invented configuration.

## How aifudogs uses it

| Concern | File |
|---|---|
| Argon2id hasher and parameter defaults | `packages/identity/src/keys.ts` (`DEFAULT_ARGON2ID`, `Argon2idHasher`) |
| Virtual-key minting, rotation, revocation | `packages/identity/src/keys.ts` |
| Constant-time digest comparison | `packages/first-party-plugins/src/identity.ts` (`timingSafeEqual`) |
| Dependency | `hash-wasm` ^4.13.0 |

A virtual key is `sk-gw-<env>-<keyId>.<secret>`. Only the Argon2id digest of
the secret is stored. Verification derives the digest with the stored salt and
parameters, then compares in constant time.

## Conformance notes

- Argon2id is chosen for the hybrid indexing: the default recommendation of
  RFC 9106 §4 and the OWASP baseline.
- The stored record is `{ hash, salt, createdAt, expiresAt? }`; the parameters
  are the configured defaults. A future parameter change needs a rehash or
  rotation path, because the record does not carry a PHC parameter string.
- The hasher is a seam (`KeyHasher`) so tests can use cheap parameters; the
  production default is the OWASP baseline.
- The key id and environment are not secret; the secret is the only sensitive
  part.

## References

- RFC 9106: <https://www.rfc-editor.org/rfc/rfc9106.html>
- RFC 9106 §4 (parameter choice): <https://www.rfc-editor.org/rfc/rfc9106.html#section-4>
- OWASP Password Storage Cheat Sheet: <https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html>
- Local: `packages/identity/src/keys.ts`
