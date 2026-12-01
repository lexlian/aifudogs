// SPDX-License-Identifier: Apache-2.0
/**
 * One `unchanged` rule for the control and data planes.
 *
 * The console projects the control plane's effective sections; the data plane
 * installs the same bundle through its own walk-back. The rule now lives in
 * `@aifudogs/gateway-distribution`, and this corpus proves both readers reach
 * the same verdict for every accepted status history — including the cold
 * start where the whole history says `unchanged`.
 */

import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { Ed25519Signer, generateEd25519KeyPair } from '@aifudogs/gateway-audit'
import type { GatewayConfigBundle } from '@aifudogs/gateway-audit'
import { ControlPlaneStore, SqliteAdminAudit, SqliteDatabase } from '@aifudogs/gateway-control'
import type { TenantScope } from '@aifudogs/gateway-control'
import {
  GatewayBundleInstaller,
  gatewayBundleGeneration,
  gatewayBundlePayload,
  sectionDigest,
} from '@aifudogs/gateway-distribution'
import type {
  BundleSection,
  BundleSectionName,
  GatewayBundleVerifier,
  InstallGatewayBundleOptions,
} from '@aifudogs/gateway-distribution'
import { GatewayBundleService } from '../src/gateway-bundle-service.ts'

const KID = 'unchanged-parity-test'
const SECRET = 'unchanged-parity-secret'
const KEY = generateEd25519KeyPair()

const verifier: GatewayBundleVerifier = {
  verify: (canonical, signatureValue, kid) =>
    createHmac('sha256', SECRET).update(kid ?? KID).update('\u0000').update(canonical).digest('hex')
      === signatureValue,
}

/** The section under test; `priceCatalog` may be absent without refusing. */
const SECTION: BundleSectionName = 'priceCatalog'

const databases: SqliteDatabase[] = []
afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.close()
})

type SectionStatus = 'present' | 'unchanged' | 'absent'

/** One version of the corpus, newest first. `undefined` omits the section. */
interface Version {
  readonly status?: SectionStatus
  readonly document?: unknown
}

function sectionOf(version: Version): BundleSection | undefined {
  if (version.status === undefined) return undefined
  const base = {
    status: version.status,
    applyClass: 'refresh' as const,
    ...(version.document === undefined ? {} : { document: version.document }),
    ...(version.status === 'absent' ? { reason: 'no catalog reported' } : {}),
  }
  return { ...base, digest: sectionDigest(base) } as BundleSection
}

/** A signed bundle whose `priceCatalog` carries `version`, everything else present. */
function bundleOf(number: number, version: Version): GatewayConfigBundle {
  const sections: Partial<Record<BundleSectionName, BundleSection>> = {}
  for (const name of ['deploymentConfig', 'accessPolicy', 'budget', 'modelRegistry'] as const) {
    const base = {
      status: 'present' as const,
      applyClass: name === 'deploymentConfig' ? 'restart' as const : 'live' as const,
      document: { marker: `${name}-${number}` },
    }
    sections[name] = { ...base, digest: sectionDigest(base) }
  }
  const catalog = sectionOf(version)
  if (catalog !== undefined) sections[SECTION] = catalog
  const base = {
    formatVersion: 1 as const,
    version: number,
    compiledAt: new Date(Date.UTC(2026, 10, 24, 0, 0, number)).toISOString(),
    sections,
    artifactDependencies: [],
    kid: KID,
  }
  const generation = gatewayBundleGeneration(base as GatewayConfigBundle)
  const unsigned = { ...base, generation }
  const signature = createHmac('sha256', SECRET).update(KID).update('\u0000')
    .update(gatewayBundlePayload(unsigned as GatewayConfigBundle)).digest('hex')
  return { ...unsigned, signature } as GatewayConfigBundle
}

/** The verdict both readers must agree on. */
type Verdict =
  | { readonly kind: 'document'; readonly document: unknown }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused' }

/** What the data plane installs for the corpus. */
async function dataPlaneVerdict(history: readonly Version[]): Promise<Verdict> {
  const newest = history[0]
  if (newest === undefined) throw new Error('a corpus case needs at least one version')
  const installer = new GatewayBundleInstaller({ verifier })
  // No prior document means the verifier refuses the cold start; with one, the
  // shared resolution decides. Either way it is one `unchanged-without-baseline`
  // verdict, and the control projection must reach it too.
  const prior = history.slice(1).find(version => version.status === 'present')
  const options: InstallGatewayBundleOptions = prior === undefined
    ? {}
    : { baseline: { [SECTION]: prior.document } }
  const outcome = await installer.install(bundleOf(history.length, newest), options)
  if (!outcome.applied) {
    expect(outcome.rejection?.code, 'the data plane refusal').toBe('unchanged-without-baseline')
    return { kind: 'refused' }
  }
  const installed = installer.status().installedSections
  expect(installed).toBeDefined()
  if (installed!.absent.includes(SECTION)) return { kind: 'absent' }
  return { kind: 'document', document: installed!.documents[SECTION] }
}

/** What the control plane projects for the same corpus. */
async function controlVerdict(history: readonly Version[]): Promise<Verdict> {
  const database = new SqliteDatabase()
  databases.push(database)
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const org = await store.createOrganization('acme')
  const scope: TenantScope = { orgId: org.id }

  const versions = [...history].reverse() // oldest first
  for (const [index, version] of versions.entries()) {
    await store.createBundleVersion(scope, {
      version: index + 1,
      formatVersion: 1,
      generation: `generation-${index + 1}`,
      document: bundleOf(index + 1, version),
      sectionDigests: {},
      artifactDependencies: [],
      signature: 'signature',
      kid: KID,
    })
  }
  const active = await store.activeBundleVersion(scope)
  await store.activateBundle(scope, versions.length, active, '2026-11-24T00:00:00.000Z')

  const service = new GatewayBundleService({
    store,
    scope,
    audit: new SqliteAdminAudit(database),
    signer: new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: KID }),
    kid: KID,
    approvals: 'single',
    sources: {
      deploymentConfig: { guardrail: { mode: 'enforce' } },
      accessPolicy: () => ({}),
      budget: () => ({ generation: 1, limits: [] }),
      modelRegistry: () => ({}),
      priceCatalog: () => undefined,
    },
    publish: async () => undefined,
    notify: () => undefined,
  })
  await service.current()
  const section = service.effectiveSections()?.[SECTION]
  if (section === undefined) return { kind: 'refused' }
  return section.status === 'absent' ? { kind: 'absent' } : { kind: 'document', document: section.document }
}

/** The corpus: newest version first. */
const CASES: ReadonlyArray<{ readonly name: string; readonly history: readonly Version[] }> = [
  { name: 'present', history: [{ status: 'present', document: 'card-a' }] },
  { name: 'absent', history: [{ status: 'absent' }] },
  { name: 'a cold-start unchanged', history: [{ status: 'unchanged' }] },
  { name: 'unchanged with one baseline', history: [{ status: 'unchanged' }, { status: 'present', document: 'card-a' }] },
  {
    name: 'unchanged with two baselines',
    history: [{ status: 'unchanged' }, { status: 'unchanged' }, { status: 'present', document: 'card-a' }],
  },
  { name: 'unchanged after an absence', history: [{ status: 'unchanged' }, { status: 'absent' }] },
  {
    name: 'unchanged across an absence',
    history: [{ status: 'unchanged' }, { status: 'absent' }, { status: 'present', document: 'card-a' }],
  },
  {
    name: 'unchanged across a version without the section',
    history: [{ status: 'unchanged' }, {}, { status: 'present', document: 'card-a' }],
  },
]

describe('the control projection and the data plane resolve one history the same way', () => {
  for (const { name, history } of CASES) {
    it(name, async () => {
      const [control, dataPlane] = await Promise.all([controlVerdict(history), dataPlaneVerdict(history)])
      expect(control).toEqual(dataPlane)
    })
  }

  it('refuses a cold start that is unchanged at every version on both sides', async () => {
    const history: Version[] = [{ status: 'unchanged' }, { status: 'unchanged' }, { status: 'unchanged' }]
    const [control, dataPlane] = await Promise.all([controlVerdict(history), dataPlaneVerdict(history)])
    expect(control).toEqual({ kind: 'refused' })
    expect(dataPlane).toEqual({ kind: 'refused' })
  })
})
