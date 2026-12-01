# OSV — Open Source Vulnerabilities schema

**Status:** implemented (CI scan)
**Version:** current OSV schema
**Canonical URL:** <https://ossf.github.io/osv-schema/>
**Licence:** Apache-2.0 (OSV schema); this page is our summary.

## What it defines

OSV is a machine-readable vulnerability format that maps a vulnerability to
the package versions it affects, across ecosystems.

A record has:

| Member | Meaning |
|---|---|
| `id` | The OSV id (e.g. `GHSA-…` or `CVE-…`). |
| `summary` / `details` | Human-readable description. |
| `affected[]` | The packages and ranges affected. |
| `affected[].package.ecosystem` | `npm`, `PyPI`, `Go`, `Maven`, … |
| `affected[].package.name` | The package name in that ecosystem. |
| `affected[].ranges[]` | `type: ECOSYSTEM` or `GIT`, with `events` (`introduced`, `fixed`, `last_affected`). |
| `affected[].versions[]` | Explicit affected versions, when ranges are not enough. |
| `references[]` | Advisories, fixes, and reports. |
| `severity[]` | CVSS vectors and scores. |
| `database_specific` | Ecosystem-specific metadata. |

OSV's important property is that it is **version-range aware**: a record says
which versions are affected, not just "this package has a CVE".

## How aifudogs uses it

| Concern | File |
|---|---|
| OSV scan of the lockfile | `scripts/verify-osv.ts` |
| CI step that downloads `osv-scanner` and runs it | `.github/workflows/ci.yml` |
| Local behaviour | `verify-osv.ts` warns and skips when the binary is absent; CI requires it |

The scanner runs against the pnpm lockfile, so the scan covers the same
production closure the licence gate and the SBOM see. A vulnerability with a
fix in range fails the gate; an accepted risk needs an explicit, recorded
decision, not a silent ignore.

## Conformance notes

- The scanner is `osv-scanner` from Google's OSV project; the gateway does not
  hand-roll version-range matching.
- OSV ids are not CVEs: an OSV record may have a `CVE-` alias, but the id
  namespace is OSV's.
- The scan is a CI gate, not a runtime check; a deployed image is expected to
  have passed it at build time.

## References

- OSV schema: <https://ossf.github.io/osv-schema/>
- OSV service: <https://osv.dev/>
- `osv-scanner`: <https://github.com/google/osv-scanner>
- Local: `scripts/verify-osv.ts`, `.github/workflows/ci.yml`
