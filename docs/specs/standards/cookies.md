# HTTP State Management — RFC 6265 (and 6265bis)

**Status:** implemented
**Version:** RFC 6265, April 2011; `SameSite` is defined in the 6265bis draft, not the original RFC
**Canonical URLs:**
- <https://www.rfc-editor.org/rfc/rfc6265.html>
- <https://datatracker.ietf.org/doc/draft-ietf-httpbis-rfc6265bis/>
**Licence:** IETF Trust; this page is our summary.

## What it defines

RFC 6265 defines the `Set-Cookie` response header and the `Cookie` request
header.

**Response attributes:**

| Attribute | Meaning |
|---|---|
| `Expires` / `Max-Age` | Lifetime. `Max-Age` takes precedence. |
| `Domain` | The host(s) the cookie is sent to. Omitted means host-only. |
| `Path` | The request path prefix. |
| `Secure` | Send only over HTTPS. |
| `HttpOnly` | Not readable from JavaScript (`document.cookie`). |
| `SameSite` | `Strict`, `Lax`, or `None` (6265bis). Controls cross-site sending. |

**Request:** the browser sends `Cookie: name=value; name2=value2`.

The gateway's control-plane session uses:

- an **HttpOnly, `SameSite=Lax`, `Path=/`** session cookie;
- a separate **readable** CSRF cookie (double-submit), because the SPA must
  echo it in `X-CSRF-Token`;
- `Secure` when the listener is HTTPS;
- `Max-Age=0` to clear on sign-out.

## How aifudogs uses it

| Concern | File |
|---|---|
| Session and CSRF cookies, attributes, clearing | `packages/control/src/server.ts` |
| Session store and expiry | `packages/control/src/session.ts` |
| Origin allowlist and double-submit check | `packages/control/src/server.ts` |
| Console live channel authenticating with the cookie | `packages/console-app/src/` |

The cookie is minted by the OIDC callback and by the loopback bootstrap
exchange. The bearer path remains for the CLI and SDK; `EventSource` cannot
send an `Authorization` header, which is why the browser path needs the cookie.

## Conformance notes

- `SameSite` is a 6265bis addition; the gateway uses `Lax`, which sends the
  cookie on top-level navigations but not on cross-site subrequests.
- CSRF protection is **double-submit plus an Origin check**, not a
  `SameSite`-only strategy. `SameSite` is defence in depth, not the whole
  control.
- The session cookie is `HttpOnly`; the CSRF cookie is deliberately readable
  so the SPA can echo it. The CSRF token is not the session token.
- `Secure` is set when the deployment terminates TLS at the gateway; behind a
  trusted TLS terminator the deployment must set it explicitly.

## References

- RFC 6265: <https://www.rfc-editor.org/rfc/rfc6265.html>
- 6265bis (SameSite): <https://datatracker.ietf.org/doc/draft-ietf-httpbis-rfc6265bis/>
- OWASP CSRF prevention: <https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html>
- Local: `packages/control/src/server.ts`
