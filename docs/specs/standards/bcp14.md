# BCP 14 — RFC 2119 and RFC 8174

**Status:** cited
**Versions:** RFC 2119 (March 1997), RFC 8174 (May 2017)
**Canonical URLs:**
- <https://www.rfc-editor.org/rfc/rfc2119.html>
- <https://www.rfc-editor.org/rfc/rfc8174.html>
**Licence:** IETF Trust; this page is our summary.

## What it defines

BCP 14 defines the normative keywords used in specifications:

| Keyword | Meaning |
|---|---|
| **MUST** / **REQUIRED** / **SHALL** | An absolute requirement. |
| **MUST NOT** / **SHALL NOT** | An absolute prohibition. |
| **SHOULD** / **RECOMMENDED** | A strong recommendation; a valid reason is needed to deviate. |
| **SHOULD NOT** / **NOT RECOMMENDED** | A strong discouragement; a valid reason is needed to do it. |
| **MAY** / **OPTIONAL** | Truly optional. |

RFC 8174 clarifies that only the **uppercase** forms are normative. The
lowercase words are ordinary English.

## How aifudogs uses it

- The vendored FOCUS v1.4 text uses BCP 14 keywords, and its
  [`upstream-README.md`](../focus/v1.4/upstream-README.md) states the
  interpretation rule.
- Our own design and spec documents use **MUST** / **SHOULD** / **MAY** in the
  BCP 14 sense when they describe a conformance requirement.
- The gateway's own API specs (`docs/specs/api/`) use the status vocabulary
  **Built**, **Passthrough**, **Dropped**, and **Unsupported** rather than
  BCP 14 keywords, because they describe what the code does, not what a
  conforming implementation must do.

## Conformance notes

- Do not use uppercase BCP 14 keywords for emphasis; they are reserved for
  normative requirements.
- A requirement in a design document is not automatically a test; the code and
  the gates are the enforcement.

## References

- RFC 2119: <https://www.rfc-editor.org/rfc/rfc2119.html>
- RFC 8174: <https://www.rfc-editor.org/rfc/rfc8174.html>
- BCP 14 index: <https://www.rfc-editor.org/info/bcp14>
