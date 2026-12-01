# SPDX licence identifiers and expressions

**Status:** implemented
**Version:** SPDX 3.x specification; the gateway uses the 2.x-style licence
identifiers and expressions that the ecosystem and the allowlist gate consume
**Canonical URL:** <https://spdx.github.io/spdx-spec/>
**Licence:** CC0-1.0 (SPDX specification); this page is our summary.

## What it defines

SPDX defines:

- **Licence identifiers** — short, stable names such as `Apache-2.0`, `MIT`,
  `BSD-3-Clause`, `AGPL-3.0-only`.
- **Licence expressions** — `AND`, `OR`, `WITH`, and parentheses, e.g.
  `Apache-2.0 OR MIT`, `GPL-2.0-only WITH Classpath-exception-2.0`.
- **File headers** — `SPDX-License-Identifier: Apache-2.0` on the first
  comment line of a source file.
- **Document metadata** — `SPDX-FileCopyrightText`, `SPDX-FileType`, and the
  package/document fields used by a full SPDX document.

The `-only` / `-or-later` suffix matters: `AGPL-3.0-only` is not
`AGPL-3.0-or-later`, and the allowlist treats them separately.

## How aifudogs uses it

| Concern | File |
|---|---|
| Every first-party source file carries `SPDX-License-Identifier: Apache-2.0` | `scripts/verify-headers.ts` |
| Licence allowlist over the production closure | `scripts/verify-gateway-licence-allowlist.ts` |
| Vendored tree licence audit | `scripts/verify-vendor-tree.ts` |
| Third-party notices | `scripts/gen-notice.ts` |
| Package manifests | `license: "Apache-2.0"` in every workspace `package.json` |

The allowlist is the **AP5** boundary: Apache-2.0-compatible licences are
allowed; AGPL, SSPL, Unlicense, and BSL are denied, transitively as well as
directly. The check parses SPDX expressions rather than string-matching a
single identifier.

## Conformance notes

- A file without the SPDX header fails `verify:headers`; the header is
  required on first-party `.ts`, `.tsx`, `.mjs`, and script sources.
- The licence gate reads the **production** dependency closure, not the dev
  closure; a dev-only tool with a denied licence is a separate decision.
- The SBOM carries `licenses` per component; the NOTICE carries the texts.
  SPDX identifiers are the join key between the two.
- The vendored Cordis tree retains its upstream licence and README; the
  manifest records the patch log and the licence.

## References

- SPDX specification: <https://spdx.github.io/spdx-spec/>
- SPDX licence list: <https://spdx.org/licenses/>
- REUSE (file-header convention): <https://reuse.software/spec/>
- Local: `scripts/verify-headers.ts`,
  `scripts/verify-gateway-licence-allowlist.ts`
