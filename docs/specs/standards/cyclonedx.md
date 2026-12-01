# CycloneDX Software Bill of Materials

**Status:** implemented
**Version:** 1.7 (the version emitted by the installed `@cyclonedx/cyclonedx-npm`)
**Canonical URL:** <https://cyclonedx.org/specification/overview/>
**Licence:** Apache-2.0; this page is our summary.

## What it defines

CycloneDX is a JSON (or XML) SBOM format. A 1.7 document has:

| Member | Meaning |
|---|---|
| `bomFormat` | `"CycloneDX"`. |
| `specVersion` | `"1.7"`. |
| `serialNumber` | A URN UUID for this BOM instance. |
| `version` | The BOM revision (starts at 1). |
| `metadata` | Tool, timestamp, component (the root project). |
| `components[]` | The dependency inventory. |
| `dependencies[]` | The directed graph (`ref` → `dependsOn`). |

A component carries `type` (`library`, `application`, …), `name`, `version`,
`purl` (Package URL), and `licenses`. The **purl** is the stable identity an
enterprise consumer uses to correlate the SBOM with its own inventory.

## How aifudogs uses it

| Concern | File |
|---|---|
| SBOM generation and validation | `scripts/gen-sbom.ts` |
| Generated SBOM | `dist/sbom.cdx.json` (gitignored build artefact) |
| CI gate | `pnpm run verify:sbom` (part of `verify:all`) |
| Generator | `@cyclonedx/cyclonedx-npm` |

The gate does not just check that a file exists: it verifies `bomFormat` is
`CycloneDX`, that a `specVersion` is present, and that the component count
matches the workspace closure. A truncated SBOM fails the gate.

## Conformance notes

- The SBOM is a **release artifact**, not a hand-maintained document. It is
  regenerated from the installed workspace and the lockfile.
- The full component closure includes transitive production dependencies; the
  licence gate reads the same closure.
- The SBOM is not a substitute for the NOTICE file: the NOTICE carries the
  licence texts, the SBOM carries the inventory and the dependency graph.
- A component with no licence is a failure in the licence gate, not a silent
  omission in the SBOM.

## References

- CycloneDX specification: <https://cyclonedx.org/specification/overview/>
- CycloneDX 1.7 JSON reference: <https://cyclonedx.org/docs/1.7/json/>
- Package URL (purl): <https://github.com/package-url/purl-spec>
- Local: `scripts/gen-sbom.ts`, `dist/sbom.cdx.json`
