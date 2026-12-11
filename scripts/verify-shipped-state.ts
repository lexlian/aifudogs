// SPDX-License-Identifier: Apache-2.0
/**
 * Shipped-state manifest gate.
 *
 * The docs are the roadmap and the code is the product, so a statement that
 * something "ships" is the one modality of a document claim that is falsifiable
 * against code. This gate holds a small manifest of those claims -> code/doc
 * anchors. Each anchor is a literal substring that must still exist; each
 * `stale` entry is a string that must have disappeared. If a capability is
 * removed (or a corrected sentence is reverted) without updating the docs, the
 * gate names the exact claim and anchor that broke.
 *
 * Dependency-free: node:fs / node:path / node:url only, read-only, no writes.
 * Run from anywhere; paths are resolved against the repository root.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

interface Anchor {
  /** repo-relative path */
  file: string
  /** literal substring that must still be present */
  needle: string
  /** code anchor or the corrected doc sentence that records the claim */
  kind: 'code' | 'doc'
}

interface Stale {
  /** repo-relative path */
  file: string
  /** literal substring that must be absent */
  needle: string
  /** what reintroducing this string would mean */
  note: string
}

interface Claim {
  id: string
  anchors: Anchor[]
  stale?: Stale[]
}

const manifest: Claim[] = [
  {
    id: 'checkpoint-publisher-shipped',
    anchors: [
      {
        file: 'packages/audit/src/publisher.ts',
        needle: 'export class AuditPublisher',
        kind: 'code',
      },
      {
        // A library that is never wired is not shipped (AGENTS.md lesson).
        file: 'packages/cli/src/serve.ts',
        needle: 'new AuditPublisher(',
        kind: 'code',
      },
      // The prose claim lived in a design document that is not part of the
      // published tree; the two code anchors still prove the publisher ships.
    ],
  },
  {
    id: 'audit-verify-route-shipped',
    anchors: [
      {
        file: 'packages/control/src/api.ts',
        needle: "route('POST', '/admin/audit/verify')",
        kind: 'code',
      },
      {
        file: 'packages/control/src/api.ts',
        needle: "action: 'audit:verify'",
        kind: 'code',
      },
    ],
  },
  {
    id: 'test-count-baseline-dated',
    anchors: [
      {
        file: 'docs/architecture.md',
        needle:
          'As of 2026-12-11, `bun run test` runs 7,251 cases across 608 spec files',
        kind: 'doc',
      },
    ],
    stale: [
      {
        file: 'docs/architecture.md',
        needle: '`pnpm test` runs 354 tests',
        note: 'the 354-test count resurfaced without a measurement date',
      },
    ],
  },
  {
    id: 'verify-bun-setup-wired',
    anchors: [
      {
        // This string appears in package.json only inside the verify:all chain.
        file: 'package.json',
        needle: 'bun run verify:bun-setup',
        kind: 'code',
      },
      {
        file: 'package.json',
        needle: '"verify:bun-setup": "node scripts/verify-bun-setup.ts"',
        kind: 'code',
      },
    ],
  },
  {
    id: 'no-unpublished-container-image-advertised',
    anchors: [
      {
        // The Dockerfile builds an image locally; nothing pushes one to a
        // registry. The docs must therefore not advertise a pull-able tag.
        file: 'docs/architecture.md',
        needle: '**No image is\npublished to a registry**',
        kind: 'doc',
      },
      {
        file: 'docs/architecture.zh.md',
        needle: '**没有任何镜像被发布到镜像仓库**',
        kind: 'doc',
      },
      {
        // The supported-versions table had the same claim in another file:
        // "container images still carry this tag". No registry serves one —
        // Docker Hub's namespace search returns 0 repositories and an
        // anonymous GHCR pull is refused. SECURITY.md now says so in prose,
        // which survives a version bump.
        file: 'SECURITY.md',
        needle: '**No image is published to a registry.**',
        kind: 'doc',
      },
    ],
    stale: [
      {
        file: 'docs/architecture.md',
        needle: '| Container | `docker run -p 8080:8080 aifudogs/gateway:0.0.2` |',
        note: 'the deployment table advertised a pull-able image that no registry serves',
      },
      {
        file: 'docs/architecture.zh.md',
        needle: '| 容器 | `docker run -p 8080:8080 aifudogs/gateway:0.0.2` |',
        note: 'the deployment table advertised a pull-able image that no registry serves',
      },
      {
        file: 'SECURITY.md',
        needle: 'container images still carry this tag',
        note: 'the supported-versions table advertised container images that no registry serves',
      },
    ],
  },
  {
    id: 'npm-one-liner-boots',
    anchors: [
      {
        // The CLI finds the deployment the package carries, relative to the
        // installed bundle — the same trick `../console/` uses.
        file: 'packages/cli/src/config.ts',
        needle: 'export function packagedConfigCandidates()',
        kind: 'code',
      },
      {
        // The tarball carries it: the seed list is one home, shared by the npm
        // tree and the release asset.
        file: 'scripts/staged-config.mjs',
        needle: "export const SEED_CONFIG_FILES = ['gateway.config.yaml', 'registry.yaml']",
        kind: 'code',
      },
      {
        file: 'scripts/stage-npm-package.mjs',
        needle: "import { SEED_CONFIG_FILES } from './staged-config.mjs'",
        kind: 'code',
      },
      {
        // The README promises the one-liner; the promise is only true when
        // the deployment travels with the package.
        file: 'README.md',
        needle: 'That one-liner works because the published package carries its own',
        kind: 'doc',
      },
      {
        file: 'README.zh.md',
        needle: '这一行能跑起来，是因为发布出去的包**自带部署**',
        kind: 'doc',
      },
    ],
  },
]

const cache = new Map<string, string | null>()
function read(file: string): string | null {
  if (!cache.has(file)) {
    const abs = join(root, file)
    cache.set(file, existsSync(abs) ? readFileSync(abs, 'utf8') : null)
  }
  return cache.get(file) ?? null
}

const failures: string[] = []
let anchorCount = 0
let staleCount = 0

for (const claim of manifest) {
  let claimOk = true
  for (const anchor of claim.anchors) {
    anchorCount += 1
    const text = read(anchor.file)
    if (text === null) {
      failures.push(
        `claim "${claim.id}": ${anchor.kind} anchor file is missing: ${anchor.file}`,
      )
      claimOk = false
    } else if (!text.includes(anchor.needle)) {
      failures.push(
        `claim "${claim.id}": ${anchor.kind} anchor no longer exists in ${anchor.file}\n` +
          `  expected: ${anchor.needle}`,
      )
      claimOk = false
    }
  }
  for (const stale of claim.stale ?? []) {
    staleCount += 1
    const text = read(stale.file)
    if (text === null) {
      failures.push(`claim "${claim.id}": stale-check file is missing: ${stale.file}`)
      claimOk = false
    } else if (text.includes(stale.needle)) {
      failures.push(
        `claim "${claim.id}": stale wording is back in ${stale.file}\n` +
          `  must not contain: ${stale.needle}\n  note: ${stale.note}`,
      )
      claimOk = false
    }
  }
  if (claimOk) console.log(`✓ ${claim.id}`)
}

if (failures.length > 0) {
  console.error(`\n✗ shipped-state manifest: ${failures.length} problem(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log(
  `✓ shipped-state manifest: ${manifest.length} claims, ${anchorCount} anchors, ${staleCount} stale checks`,
)
