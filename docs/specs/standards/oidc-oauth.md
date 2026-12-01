# OpenID Connect and OAuth 2.0

**Status:** library-mediated (control plane); implemented (bearer handling)
**Versions:**
- OpenID Connect Core 1.0 — 2014-11-08
- OpenID Connect Discovery 1.0 — 2014-11-08
- OAuth 2.0 — RFC 6749, October 2012
- PKCE — RFC 7636, September 2015
- Bearer Token Usage — RFC 6750, October 2012

**Canonical URLs:**
- <https://openid.net/specs/openid-connect-core-1_0.html>
- <https://openid.net/specs/openid-connect-discovery-1_0.html>
- <https://www.rfc-editor.org/rfc/rfc6749.html>
- <https://www.rfc-editor.org/rfc/rfc7636.html>
- <https://www.rfc-editor.org/rfc/rfc6750.html>

**Licence:** OpenID Foundation / IETF Trust; this page is our summary.

## What it defines

**OIDC Core 1.0.** An identity layer over OAuth 2.0. The gateway uses the
**authorization code flow** for the control-plane admin SSO:

1. The client sends the browser to the IdP's `authorization_endpoint` with
   `client_id`, `redirect_uri`, `response_type=code`, `scope=openid ...`,
   `state`, `nonce`, and the PKCE `code_challenge`.
2. The IdP returns a `code` and the echoed `state`.
3. The client exchanges the code at the `token_endpoint` with the PKCE
   `code_verifier`.
4. The response carries an **ID Token** (a JWT) and an access token. The ID
   Token is validated: signature against the IdP's JWKS, `iss`, `aud`, `exp`,
   `iat`, and the `nonce` from step 1.

ID Token claims the gateway consumes: `iss`, `sub`, `aud`, `exp`, `iat`,
`auth_time`, `nonce`, `acr`, `amr`, `azp`. The `sub` is the stable subject;
the gateway maps it to a principal through the org tree and the SCIM-provisioned
records.

**OIDC Discovery 1.0.** The `/.well-known/openid-configuration` document
publishes `issuer`, `authorization_endpoint`, `token_endpoint`, `userinfo_endpoint`,
`jwks_uri`, `response_types_supported`, `subject_types_supported`, and
`id_token_signing_alg_values_supported`. The client validates that the
document's `issuer` exactly matches the configured issuer before using any
endpoint.

**OAuth 2.0 (RFC 6749).** The authorization framework underneath. The gateway
uses the authorization-code grant; it does not implement the resource-owner
password grant. `state` is an opaque anti-CSRF value and must be echoed
exactly.

**PKCE (RFC 7636).** `code_verifier` is a high-entropy random string;
`code_challenge = BASE64URL(SHA256(code_verifier))` (`S256`). The verifier is
sent only to the token endpoint. PKCE is mandatory here even for a confidential
client.

**Bearer Token Usage (RFC 6750).** A protected resource accepts
`Authorization: Bearer <token>`; a failure returns `401` with
`WWW-Authenticate: Bearer` and an error such as `invalid_token` or
`insufficient_scope`. The gateway's data plane accepts virtual keys and
federated bearer tokens in this header.

## How aifudogs uses it

| Concern | File |
|---|---|
| OIDC discovery, authorization URL, PKCE, code exchange, ID Token validation | `packages/control/src/oidc.ts` (via `openid-client` 6.8.9) |
| Federated bearer verification and principal mapping | `packages/identity/src/federated.ts` (via `jose`) |
| Admin session cookie minted after the OIDC callback | `packages/control/src/server.ts` |
| Control-plane SSO tests | `packages/control/tests/`, `tests/integration/keycloak.spec.ts` |
| Data-plane bearer handling | `packages/first-party-plugins/src/identity.ts`, `docs/specs/api/openai-chat-completions.md` |

The data plane does **not** run an OIDC flow. It verifies a bearer token
through the identity service, which is where the federated verifier lives. The
control plane runs the browser flow and then mints an HttpOnly session cookie
(see [`cookies.md`](cookies.md)).

## Conformance notes

- `openid-client` is the certified relying-party client; the gateway does not
  hand-roll discovery or token validation.
- The issuer URL is configured explicitly; `http://` issuers are allowed only
  for local IdPs and tests.
- The `state` and PKCE verifier are minted per flow and must be echoed back;
  a callback with an unknown state is rejected.
- The admin API keeps accepting `Authorization: Bearer` for CLI/SDK clients;
  the cookie is the browser path, not a replacement for bearer.

## References

- OIDC Core: <https://openid.net/specs/openid-connect-core-1_0.html>
- OIDC Discovery: <https://openid.net/specs/openid-connect-discovery-1_0.html>
- OAuth 2.0: <https://www.rfc-editor.org/rfc/rfc6749.html>
- PKCE: <https://www.rfc-editor.org/rfc/rfc7636.html>
- Bearer: <https://www.rfc-editor.org/rfc/rfc6750.html>
- Local: `packages/control/src/oidc.ts`,
  `packages/identity/src/federated.ts`
