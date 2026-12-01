# JOSE and JWT — RFC 7515 (JWS), RFC 7517 (JWK), RFC 7519 (JWT)

**Status:** library-mediated
**Version:** May 2015
**Canonical URLs:**
- <https://www.rfc-editor.org/rfc/rfc7515.html>
- <https://www.rfc-editor.org/rfc/rfc7517.html>
- <https://www.rfc-editor.org/rfc/rfc7519.html>
**Licence:** IETF Trust; this page is our summary.

## What it defines

**JWT (RFC 7519).** A compact, URL-safe representation of claims:

```
BASE64URL(header) . BASE64URL(payload) . BASE64URL(signature)
```

- Registered claims: `iss` (issuer), `sub` (subject), `aud` (audience),
  `exp` (expiration), `nbf` (not before), `iat` (issued at), `jti` (JWT ID).
- `exp`, `nbf`, and `iat` are NumericDate values (seconds since the Unix
  epoch).
- A JWT is a JWS or JWE; the gateway consumes **signed** JWTs only.

**JWS (RFC 7515).** The signature covers the ASCII string
`BASE64URL(header) . BASE64URL(payload)`. The header names the algorithm
(`alg`) and, for key selection, `kid`. Compact serialization is the form the
gateway sees on the wire. `alg: none` is not an acceptable signature and must
be rejected.

**JWK (RFC 7517).** The JSON representation of a public key. A **JWKS** is
`{ "keys": [ ... ] }` served at the IdP's `jwks_uri`. Relevant members:
`kty` (key type, e.g. `RSA`, `EC`, `OKP`), `kid`, `use` (`sig`), `alg`, and
the key material (`n`/`e` for RSA, `crv`/`x`/`y` for EC, `crv`/`x` for OKP).
The `kid` in the JWS header selects the key; an unknown `kid` is a validation
failure, not "try every key".

## How aifudogs uses it

| Concern | File |
|---|---|
| Federated bearer verification (OIDC / service-account JWTs) | `packages/identity/src/federated.ts` |
| Service-account token shape | `packages/identity/src/service-account.ts` |
| Control-plane ID Token validation | `packages/control/src/oidc.ts` (through `openid-client`, which uses `jose`) |
| JOSE dependency | `jose` 6.2.17 in `packages/identity/package.json` |

The gateway verifies:

- the signature against the IdP's JWKS;
- `iss` equals the configured issuer;
- `aud` contains the configured client/audience;
- `exp`/`nbf` are valid at the current time;
- the `kid` exists in the JWKS.

It does **not** trust a JWT's claims before verification, and it does not
accept a token whose `alg` is `none` or whose key type is not in the configured
set.

## Conformance notes

- The data plane's **virtual keys** are not JWTs; they are `sk-gw-…` secrets
  verified against an Argon2id digest. A bearer that is not `sk-gw-` is treated
  as federated (OIDC or service account).
- The service-account family is declared with
  `x-aifudogs-credential-family: service_account`.
- `jose` is the only JOSE implementation in the closure; the gateway does not
  hand-roll base64url, signature verification, or JWKS parsing.

## References

- JWS: <https://www.rfc-editor.org/rfc/rfc7515.html>
- JWK: <https://www.rfc-editor.org/rfc/rfc7517.html>
- JWT: <https://www.rfc-editor.org/rfc/rfc7519.html>
- JWA (algorithms): <https://www.rfc-editor.org/rfc/rfc7518.html>
- Local: `packages/identity/src/federated.ts`,
  `packages/identity/src/service-account.ts`
