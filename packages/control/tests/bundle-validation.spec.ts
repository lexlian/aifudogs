// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  CheckpointKeyring,
  Ed25519Signer,
  GATEWAY_BUNDLE_FORMAT,
  GATEWAY_BUNDLE_SECTION_KEYS,
  gatewayBundleGeneration,
  generateEd25519KeyPair,
  sectionDigest,
  verifyGatewayBundle,
} from '@aifudogs/gateway-audit'
import {
  BUNDLE_DIAGNOSTIC_CODES,
  compileAccessPolicySection,
  compileBudgetSection,
  compileDeploymentConfigSection,
  compileGatewayConfigBundle,
  compileModelRegistrySection,
  compilePriceCatalogSection,
  deriveArtifactDependencies,
  guardrailPackDependency,
  priceRelevantDigests,
  registryGenerationDependency,
  validateBundleDocument,
} from '../src/bundle.ts'
import type {
  BundleCompileContext,
  BundleSection,
} from '../src/bundle.ts'
import type { GatewayConfigBundle, UnsignedGatewayConfigBundle } from '@aifudogs/gateway-audit'

const KEY = generateEd25519KeyPair()
const KID = 'gateway-config-test'

function signer(): Ed25519Signer {
  return new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: KID })
}

function verifier(): CheckpointKeyring {
  return new CheckpointKeyring({ keys: [{ kid: KID, publicKey: KEY.publicKeyPem }] })
}

const CATALOG = {
  generatedAt: '2026-11-23T09:00:00Z',
  rateCard: {
    version: 'card-1',
    validFrom: '2026-11-01T00:00:00Z',
    skus: { 'openai/gpt-5': { input: 1 } },
  },
  catalog: { source: 'feed', fetchedAt: '2026-11-23T09:30:00Z' },
}

function context(overrides: Partial<BundleCompileContext> = {}): BundleCompileContext {
  return {
    version: 1,
    compiledAt: '2026-11-23T10:00:00Z',
    kid: KID,
    deploymentConfig: {
      guardrail: { mode: 'enforce' },
      cache: { l1: true },
      notManaged: 'dropped',
    },
    accessPolicy: {
      version: 7,
      signature: 'inner-hmac',
      config: {
        'policy.v3': { rbac: { roles: {} } },
        guardrail: { mode: 'live' },
      },
    },
    budget: {
      signature: 'inner-hmac',
      snapshot: { generation: 19, timezones: {}, limits: [], exceptions: [] },
    },
    modelRegistry: {
      generation: 128,
      format: 3,
      alg: 'Ed25519',
      kid: 'inner-kid',
      signature: 'inner-ed25519',
      providers: [],
      models: [],
    },
    priceCatalog: CATALOG,
    artifactDependencies: [{ kind: 'guardrail-pack', id: 'pii-v2', digest: 'sha256:abc' }],
    ...overrides,
  }
}

function compiled(overrides: Partial<BundleCompileContext> = {}): GatewayConfigBundle {
  return compileGatewayConfigBundle(context(overrides), signer())
}

describe('section compilers (design §10.5 hard cut)', () => {
  it('compiles one coherent envelope whose digests and signature verify', () => {
    const bundle = compiled()
    expect(bundle.formatVersion).toBe(GATEWAY_BUNDLE_FORMAT)
    expect(verifyGatewayBundle(bundle, verifier())).toEqual({ ok: true, bundle })
    for (const section of Object.values(bundle.sections)) {
      expect(sectionDigest(section)).toBe(section.digest)
    }
  })

  it('keeps deployment config on the managed whitelist, with guardrail only here', () => {
    const section = compileDeploymentConfigSection(context().deploymentConfig)
    const document = section.document as Record<string, unknown>
    expect(section.applyClass).toBe('restart')
    expect(section.status).toBe('present')
    expect(document['guardrail']).toEqual({ mode: 'enforce' })
    expect(document['cache']).toEqual({ l1: true })
    expect(document['notManaged']).toBeUndefined()
  })

  it('strips the inner HMAC and the guardrail copy from accessPolicy', () => {
    const section = compileAccessPolicySection(context().accessPolicy)
    expect(section.applyClass).toBe('live')
    expect(section.legacyVersion).toBe(7)
    const document = section.document as Record<string, unknown>
    expect(Object.keys(document)).toEqual(['policy.v3'])
    expect(document['guardrail']).toBeUndefined()
    expect(JSON.stringify(document)).not.toContain('inner-hmac')
  })

  it('strips the inner HMAC wrapper from budget and the Ed25519 signature from registry', () => {
    const budget = compileBudgetSection(context().budget)
    expect(budget.applyClass).toBe('live')
    expect(budget.legacyVersion).toBe(19)
    expect(JSON.stringify(budget.document)).not.toContain('inner-hmac')
    expect((budget.document as Record<string, unknown>)['generation']).toBe(19)

    const registry = compileModelRegistrySection(context().modelRegistry)
    expect(registry.applyClass).toBe('live')
    expect(registry.legacyVersion).toBe(128)
    expect(JSON.stringify(registry.document)).not.toContain('inner-ed25519')
    expect((registry.document as Record<string, unknown>)['kid']).toBe('inner-kid')
  })

  it('compiles priceCatalog from the injected rate card', () => {
    const section = compilePriceCatalogSection(CATALOG)
    expect(section.applyClass).toBe('refresh')
    const document = section.document as Record<string, unknown>
    expect(document).toEqual({
      source: 'feed',
      version: 'card-1',
      validFrom: '2026-11-01T00:00:00Z',
      skus: { 'openai/gpt-5': { input: 1 } },
      fetchedAt: '2026-11-23T09:30:00Z',
    })
    // The optional validTo is omitted rather than written as undefined, so the
    // envelope stays canonically serializable.
    expect(Object.hasOwn(document, 'validTo')).toBe(false)
  })

  it('carries source provenance and a stale health flag through the section (§8.4)', () => {
    const section = compilePriceCatalogSection({
      ...CATALOG,
      catalog: {
        source: 'catalog_snapshot',
        id: 'upstream',
        kind: 'website',
        state: 'stale',
        digest: 'sha256:last-good',
        sha256: 'sha256:last-good',
        website: 'https://example.invalid/data.json',
        revision: '"v7"',
        selected: true,
        stale: true,
        ageSeconds: 7200,
        skipped: 297,
        lastError: 'sha256 pin mismatch',
        fetchedAt: '2026-11-23T09:30:00Z',
      },
    })
    expect(section.document).toMatchObject({
      source: 'catalog_snapshot',
      id: 'upstream',
      kind: 'website',
      state: 'stale',
      digest: 'sha256:last-good',
      sha256: 'sha256:last-good',
      revision: '"v7"',
      selected: true,
      stale: true,
      ageSeconds: 7200,
      skipped: 297,
      lastError: 'sha256 pin mismatch',
    })
    // The ETag stays a transport revision; it is never passed off as a digest.
    expect((section.document as Record<string, unknown>)['revision']).not.toBe(
      (section.document as Record<string, unknown>)['digest'],
    )
  })

  it('publishes an absent section with a named reason when a source is missing', () => {
    expect(compilePriceCatalogSection(undefined)).toMatchObject({
      status: 'absent', applyClass: 'refresh', reason: 'no-catalog-report',
    })
    expect(compilePriceCatalogSection({ rateCard: null })).toMatchObject({
      status: 'absent', reason: 'no-catalog-report',
    })
    expect(compileAccessPolicySection(undefined).reason).toBe('access-policy-unavailable')
    expect(compileBudgetSection(undefined).reason).toBe('budget-snapshot-unavailable')
    expect(compileModelRegistrySection(undefined).reason).toBe('registry-unavailable')

    const bundle = compiled({ priceCatalog: undefined })
    expect(bundle.sections['priceCatalog']?.status).toBe('absent')
    expect(verifyGatewayBundle(bundle, verifier())).toMatchObject({ ok: true })
  })
})

describe('validateBundleDocument (design §10.5)', () => {
  // The fixture rate card is dated 2026-11-23T09:30:00Z; evaluating it against
  // the wall clock would turn this "freshly compiled" case into a stale-catalog
  // warning a day later. Pin the freshness clock with the fixture.
  const clock = { now: () => new Date('2026-11-23T10:00:00Z') }

  it('accepts a freshly compiled document, including an absent price section', async () => {
    const report = await validateBundleDocument(compiled(), clock)
    expect(report.ok).toBe(true)
    expect(report.diagnostics).toEqual([])
    const absent = await validateBundleDocument(compiled({ priceCatalog: undefined }), clock)
    expect(absent.ok).toBe(true)
  })

  it('reports shape and format failures first', async () => {
    expect((await validateBundleDocument(null)).diagnostics[0]?.code).toBe(BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE)
    expect((await validateBundleDocument({ version: 1 })).diagnostics[0]?.code)
      .toBe(BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE)
    const wrongFormat = await validateBundleDocument({ ...compiled(), formatVersion: 99 })
    expect(wrongFormat.ok).toBe(false)
    expect(wrongFormat.diagnostics.map(d => d.code)).toEqual([BUNDLE_DIAGNOSTIC_CODES.UNSUPPORTED_FORMAT])
  })

  it('requires exactly the five sections and valid status/applyClass', async () => {
    const bundle = compiled()
    const extra = await validateBundleDocument({
      ...bundle,
      sections: { ...bundle.sections, stray: { ...bundle.sections['budget'] } },
    })
    expect(extra.diagnostics.map(d => d.code)).toContain(BUNDLE_DIAGNOSTIC_CODES.SECTION_KEYS)

    const badClass = await validateBundleDocument({
      ...bundle,
      sections: {
        ...bundle.sections,
        budget: { ...bundle.sections['budget'], applyClass: 'restart' },
      },
    })
    expect(badClass.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: BUNDLE_DIAGNOSTIC_CODES.INVALID_SECTION, section: 'budget' }),
    ]))

    const missingReason = await validateBundleDocument({
      ...bundle,
      sections: {
        ...bundle.sections,
        priceCatalog: {
          status: 'absent', applyClass: 'refresh',
          digest: sectionDigest({ status: 'absent', applyClass: 'refresh' }),
        },
      },
    })
    expect(missingReason.diagnostics.map(d => d.code))
      .toContain(BUNDLE_DIAGNOSTIC_CODES.ABSENT_WITHOUT_REASON)
  })

  it('refuses an absent required section and recomputes section digests and generation', async () => {
    const absent = await validateBundleDocument(compiled({ modelRegistry: undefined }))
    expect(absent.diagnostics.map(d => d.code)).toContain(BUNDLE_DIAGNOSTIC_CODES.ABSENT_REQUIRED_SECTION)

    const bundle = compiled()
    const staleDigest = await validateBundleDocument({
      ...bundle,
      sections: {
        ...bundle.sections,
        budget: { ...bundle.sections['budget'], digest: 'sha256:stale' },
      },
    })
    expect(staleDigest.diagnostics.map(d => d.code)).toContain(BUNDLE_DIAGNOSTIC_CODES.SECTION_DIGEST_MISMATCH)

    const staleGeneration = await validateBundleDocument({ ...bundle, generation: 'sha256:wrong' })
    expect(staleGeneration.diagnostics.map(d => d.code)).toContain(BUNDLE_DIAGNOSTIC_CODES.GENERATION_MISMATCH)
  })

  it('accepts an unchanged section (content omitted, digest retained)', async () => {
    const bundle = compiled()
    const existing = bundle.sections['budget']
    if (existing === undefined) throw new Error('missing budget section')
    const rest = { status: 'unchanged' as const, applyClass: 'live' as const, legacyVersion: existing.legacyVersion }
    const unchanged: BundleSection = { ...rest, digest: sectionDigest(rest) }
    const report = await validateBundleDocument({
      ...bundle,
      sections: { ...bundle.sections, budget: unchanged },
      generation: gatewayBundleGeneration({
        ...bundle,
        sections: { ...bundle.sections, budget: unchanged },
      } as UnsignedGatewayConfigBundle),
    })
    expect(report.ok).toBe(true)
  })

  it('scans for literal credentials but allows env/file references', async () => {
    const secret = await validateBundleDocument(compiled({
      accessPolicy: { config: { apiKey: 'sk-gw-abcdefgh1234' } },
    }))
    expect(secret.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: BUNDLE_DIAGNOSTIC_CODES.SECRET_LITERAL, section: 'accessPolicy' }),
    ]))

    const referenced = await validateBundleDocument(compiled({
      // A PEM block is a literal secret; an `env:` reference is not.
      accessPolicy: { config: { apiKey: 'env:OPENAI_API_KEY' } },
    }))
    expect(referenced.ok).toBe(true)
  })

  it('resolves artifact interlocks through the injected callback', async () => {
    const bundle = compiled()
    const good = await validateBundleDocument(bundle, {
      resolveArtifact: dependency => ({
        kind: dependency.kind, id: dependency.id, digest: dependency.digest, resolved: true,
      }),
    })
    expect(good.ok).toBe(true)
    expect(good.artifactResolutions).toHaveLength(1)

    const bad = await validateBundleDocument(bundle, {
      resolveArtifact: dependency => ({
        kind: dependency.kind, id: dependency.id, resolved: false, reason: 'pack deleted',
      }),
    })
    expect(bad.diagnostics.map(d => d.code)).toContain(BUNDLE_DIAGNOSTIC_CODES.ARTIFACT_UNRESOLVED)
    expect(bad.diagnostics[0]?.message).toContain('pack deleted')
  })

  it('holds price writes when frozen unless the rate card is unchanged', async () => {
    const bundle = compiled()
    const frozen = await validateBundleDocument(bundle, { priceFrozen: true })
    expect(frozen.diagnostics.map(d => d.code)).toContain(BUNDLE_DIAGNOSTIC_CODES.PRICE_WRITE_FROZEN)

    const sameCard = await validateBundleDocument(bundle, {
      priceFrozen: true,
      active: bundle,
    })
    expect(sameCard.diagnostics.map(d => d.code)).not.toContain(BUNDLE_DIAGNOSTIC_CODES.PRICE_WRITE_FROZEN)
  })

  it('warns, without refusing, on a stale rate card', async () => {
    const report = await validateBundleDocument(compiled(), {
      now: () => new Date('2026-11-30T10:00:00Z'),
    })
    expect(report.ok).toBe(true)
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: BUNDLE_DIAGNOSTIC_CODES.PRICE_CATALOG_STALE, severity: 'warning' }),
    ]))
  })
})

describe('unchanged sections (design §4.2)', () => {
  it('omits the document for every section that matches the previous accepted digest', () => {
    const baseline = compiled()
    const next = compiled({
      version: 2,
      compiledAt: '2026-11-23T11:00:00Z',
      previous: baseline,
    })
    for (const key of GATEWAY_BUNDLE_SECTION_KEYS) {
      expect(next.sections[key]?.status).toBe('unchanged')
      expect(next.sections[key]?.document).toBeUndefined()
      expect(next.sections[key]?.digest).toBe(sectionDigest(next.sections[key]!))
    }
    expect(verifyGatewayBundle(next, verifier())).toMatchObject({ ok: true })
  })

  it('keeps a section present when its content changed, without touching the others', () => {
    const baseline = compiled()
    const next = compiled({
      version: 2,
      previous: baseline,
      priceCatalog: {
        ...CATALOG,
        rateCard: { ...CATALOG.rateCard, version: 'card-2' },
      },
    })
    expect(next.sections['priceCatalog']?.status).toBe('present')
    expect(next.sections['priceCatalog']?.document).toBeDefined()
    expect(next.sections['deploymentConfig']?.status).toBe('unchanged')
    expect(next.sections['accessPolicy']?.status).toBe('unchanged')
    expect(next.sections['budget']?.status).toBe('unchanged')
    expect(next.sections['modelRegistry']?.status).toBe('unchanged')
  })

  it('preserves absent semantics and reasons even with a previous accepted section', () => {
    const baseline = compiled()
    const next = compiled({ version: 2, previous: baseline, priceCatalog: undefined })
    expect(next.sections['priceCatalog']).toMatchObject({
      status: 'absent', reason: 'no-catalog-report',
    })
    expect(next.sections['priceCatalog']?.document).toBeUndefined()
    expect(verifyGatewayBundle(next, verifier())).toMatchObject({ ok: true })
  })

  it('does not reuse a document from an absent or unchanged previous section', () => {
    const baseline = compiled({ modelRegistry: undefined })
    expect(compiled({ version: 2, previous: baseline }).sections['modelRegistry']?.status).toBe('present')

    const unchanged = compiled({ previous: baseline })
    const again = compiled({ version: 3, previous: unchanged })
    expect(again.sections['deploymentConfig']?.status).toBe('present')
  })

  it('exposes the same reuse on each individual compiler', () => {
    const ctx = context()
    const baseline = {
      deploymentConfig: compileDeploymentConfigSection(ctx.deploymentConfig),
      accessPolicy: compileAccessPolicySection(ctx.accessPolicy),
      budget: compileBudgetSection(ctx.budget),
      modelRegistry: compileModelRegistrySection(ctx.modelRegistry),
      priceCatalog: compilePriceCatalogSection(ctx.priceCatalog),
    }
    expect(compileDeploymentConfigSection(ctx.deploymentConfig, baseline.deploymentConfig).status).toBe('unchanged')
    expect(compileAccessPolicySection(ctx.accessPolicy, baseline.accessPolicy).status).toBe('unchanged')
    expect(compileBudgetSection(ctx.budget, baseline.budget).status).toBe('unchanged')
    expect(compileModelRegistrySection(ctx.modelRegistry, baseline.modelRegistry).status).toBe('unchanged')
    expect(compilePriceCatalogSection(ctx.priceCatalog, baseline.priceCatalog).status).toBe('unchanged')
    expect(compileAccessPolicySection(ctx.accessPolicy, baseline.accessPolicy).legacyVersion).toBe(7)
  })
})

describe('derived artifact interlock (design §3.4 gap 7)', () => {
  it('derives stable guardrail-pack and registry-generation references from inputs', () => {
    const first = compiled({ artifactDependencies: undefined })
    expect(first.artifactDependencies.map(dependency => dependency.kind)).toEqual([
      'guardrail-pack', 'registry-generation',
    ])
    const second = compiled({
      version: 2,
      compiledAt: '2026-11-23T12:00:00Z',
      artifactDependencies: undefined,
    })
    expect(second.artifactDependencies).toEqual(first.artifactDependencies)
    for (const dependency of first.artifactDependencies) {
      expect(dependency.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(dependency.id.length).toBeGreaterThan(0)
    }
  })

  it('moves each digest only when its source moves', () => {
    const baseline = deriveArtifactDependencies(context({ artifactDependencies: undefined }))
    const guardrailChanged = deriveArtifactDependencies(context({
      artifactDependencies: undefined,
      deploymentConfig: { guardrail: { mode: 'enforce', categories: { pii: 'block' } } },
    }))
    expect(guardrailChanged[0]?.digest).not.toBe(baseline[0]?.digest)
    expect(guardrailChanged[1]).toEqual(baseline[1])

    const registryChanged = deriveArtifactDependencies(context({
      artifactDependencies: undefined,
      modelRegistry: {
        generation: 129,
        providers: [],
        models: [{ id: 'gpt-5', capabilities: ['chat'], targets: [], pricing: { inputPer1k: 2 } }],
      },
    }))
    expect(registryChanged[1]?.digest).not.toBe(baseline[1]?.digest)
    expect(registryChanged[1]?.id).toBe('generation:129')
    expect(registryChanged[0]).toEqual(baseline[0])
  })

  it('omits a dependency only when its source is absent, and honours explicit references', () => {
    expect(guardrailPackDependency(undefined)).toBeUndefined()
    expect(registryGenerationDependency(undefined)).toBeUndefined()
    const explicit = [{ kind: 'external', id: 'pii-v2', digest: 'sha256:abc' }]
    expect(compiled({ artifactDependencies: explicit }).artifactDependencies).toEqual(explicit)
  })
})

const PRICED_MODEL = {
  id: 'gpt-5',
  capabilities: ['chat'],
  targets: [{ provider: 'openai' }],
  pricing: { inputPer1k: 1, outputPer1k: 2 },
}
const REPRICED_MODEL = { ...PRICED_MODEL, pricing: { inputPer1k: 9, outputPer1k: 2 } }
const PRICED_REGISTRY = {
  generation: 128,
  providers: [{ id: 'openai', protocol: 'openai' }],
  models: [PRICED_MODEL],
}

describe('price freeze covers registry prices (design §3.4 gap 8)', () => {
  it('priceRelevantDigests tracks catalog and registry price content only', () => {
    const baseline = compiled({ modelRegistry: PRICED_REGISTRY })
    const republished = compiled({
      version: 2,
      modelRegistry: {
        ...PRICED_REGISTRY,
        models: [{ ...PRICED_MODEL, capabilities: ['tools'] }],
      },
    })
    expect(priceRelevantDigests(republished).priceCatalog).toBe(priceRelevantDigests(baseline).priceCatalog)
    expect(priceRelevantDigests(republished).modelRegistry).toBe(priceRelevantDigests(baseline).modelRegistry)

    const repriced = compiled({
      version: 3,
      modelRegistry: { ...PRICED_REGISTRY, models: [REPRICED_MODEL] },
    })
    expect(priceRelevantDigests(repriced).modelRegistry).not.toBe(priceRelevantDigests(baseline).modelRegistry)
  })

  it('refuses a catalog-only price move while frozen', async () => {
    const active = compiled({ modelRegistry: PRICED_REGISTRY })
    const candidate = compiled({
      version: 2,
      modelRegistry: PRICED_REGISTRY,
      priceCatalog: { ...CATALOG, rateCard: { ...CATALOG.rateCard, version: 'card-2' } },
    })
    const report = await validateBundleDocument(candidate, { priceFrozen: true, active })
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: BUNDLE_DIAGNOSTIC_CODES.PRICE_WRITE_FROZEN, section: 'priceCatalog' }),
    ]))
  })

  it('refuses a registry-only price move while frozen', async () => {
    const active = compiled({ modelRegistry: PRICED_REGISTRY })
    const candidate = compiled({
      version: 2,
      modelRegistry: { ...PRICED_REGISTRY, models: [REPRICED_MODEL] },
    })
    const report = await validateBundleDocument(candidate, { priceFrozen: true, active })
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: BUNDLE_DIAGNOSTIC_CODES.PRICE_WRITE_FROZEN, section: 'modelRegistry' }),
    ]))
  })

  it('refuses a move when both sections change, and allows a non-price registry change', async () => {
    const active = compiled({ modelRegistry: PRICED_REGISTRY })
    const both = compiled({
      version: 2,
      modelRegistry: { ...PRICED_REGISTRY, models: [REPRICED_MODEL] },
      priceCatalog: { ...CATALOG, rateCard: { ...CATALOG.rateCard, version: 'card-2' } },
    })
    expect((await validateBundleDocument(both, { priceFrozen: true, active })).diagnostics.map(d => d.code))
      .toContain(BUNDLE_DIAGNOSTIC_CODES.PRICE_WRITE_FROZEN)

    const nonPrice = compiled({
      version: 3,
      modelRegistry: {
        ...PRICED_REGISTRY,
        models: [{ ...PRICED_MODEL, latencyMs: 42 }],
      },
    })
    expect((await validateBundleDocument(nonPrice, { priceFrozen: true, active })).ok).toBe(true)
  })

  it('allows both kinds of change when prices are not frozen', async () => {
    const active = compiled({ modelRegistry: PRICED_REGISTRY })
    const candidate = compiled({
      version: 2,
      modelRegistry: { ...PRICED_REGISTRY, models: [REPRICED_MODEL] },
      priceCatalog: { ...CATALOG, rateCard: { ...CATALOG.rateCard, version: 'card-2' } },
    })
    expect((await validateBundleDocument(candidate, { active })).ok).toBe(true)
  })

  it('passes the candidate envelope to a freeze callback', async () => {
    const candidate = compiled()
    const seen: number[] = []
    const report = await validateBundleDocument(candidate, {
      priceFrozen: value => { seen.push(value?.version ?? -1); return false },
    })
    expect(report.ok).toBe(true)
    expect(seen).toEqual([candidate.version])
  })
})
