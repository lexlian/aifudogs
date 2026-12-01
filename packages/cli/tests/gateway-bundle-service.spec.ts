// SPDX-License-Identifier: Apache-2.0
/**
 * The composition-root bundle service: artifact re-resolution, price-write
 * freeze and two-approver activation (design §3.4 gaps 7/8, §10.4/§10.5).
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Ed25519Signer, generateEd25519KeyPair } from '@aifudogs/gateway-audit'
import type { GatewayConfigBundle } from '@aifudogs/gateway-audit'
import {
  ApiBundleError,
  ControlPlaneStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ArtifactDependency, GatewayBundleActivationInput, TenantScope } from '@aifudogs/gateway-control'
import {
  GatewayBundleService,
  priceRelevantDigests,
} from '../src/gateway-bundle-service.ts'
import type { BundleActivationInputWithApprover, GatewayBundleServiceOptions } from '../src/gateway-bundle-service.ts'

const KID = 'gateway-config-service-test'
const KEY = generateEd25519KeyPair()
const NOW = '2026-11-24T10:00:00.000Z'

const CATALOG = {
  rateCard: {
    version: 'card-1',
    validFrom: '2026-11-01T00:00:00Z',
    skus: { 'openai/gpt-5': { input: 1 } },
  },
  catalog: { source: 'feed', fetchedAt: '2026-11-23T09:30:00Z' },
}

const PRICED_MODEL = {
  id: 'gpt-5',
  capabilities: ['chat'],
  targets: [{ provider: 'openai' }],
  pricing: { inputPer1k: 1, outputPer1k: 2 },
}
const REPRICED_MODEL = { ...PRICED_MODEL, pricing: { inputPer1k: 9, outputPer1k: 2 } }

interface Harness {
  readonly service: GatewayBundleService
  readonly store: ControlPlaneStore
  readonly scope: TenantScope
  readonly published: readonly GatewayConfigBundle[]
  /** Mutable so a freeze can be raised after validation but before activation. */
  setFrozen(frozen: boolean): void
  /** Replace the registry source between drafts to publish a new generation. */
  setRegistry(models: readonly Record<string, unknown>[]): void
  /** Replace the access-policy config between drafts. */
  setAccessPolicy(config: Record<string, unknown>): void
  /** Replace the reported catalog between drafts. */
  setCatalog(version: string): void
  setResolver(
    resolver: (dependency: ArtifactDependency) => { resolved: boolean; digest?: string; reason?: string },
  ): void
}

async function harness(overrides: Partial<GatewayBundleServiceOptions> = {}): Promise<Harness> {
  const database = new SqliteDatabase()
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const org = await store.createOrganization('acme')
  const scope = { orgId: org.id }

  let frozen = false
  let accessPolicy: Record<string, unknown> = { version: 7, config: { rbac: {} } }
  let registry = { generation: 128, providers: [], models: [PRICED_MODEL] }
  let catalog: Record<string, unknown> = CATALOG
  let resolve: (dependency: ArtifactDependency) => { resolved: boolean; digest?: string; reason?: string } =
    dependency => ({ resolved: true, digest: dependency.digest })
  const published: GatewayConfigBundle[] = []

  const service = new GatewayBundleService({
    store,
    scope,
    audit: new SqliteAdminAudit(database),
    signer: new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: KID }),
    kid: KID,
    approvals: 'single',
    sources: {
      deploymentConfig: { guardrail: { mode: 'enforce' } },
      accessPolicy: () => accessPolicy,
      budget: () => ({ generation: 19, limits: [] }),
      modelRegistry: () => registry as unknown as Record<string, unknown>,
      priceCatalog: () => catalog,
    },
    resolveArtifact: dependency => resolve(dependency),
    priceFrozen: () => frozen,
    publish: async bundle => { published.push(bundle) },
    notify: () => undefined,
    now: () => new Date(NOW),
    ...overrides,
  })

  databases.push(database)
  return {
    service,
    store,
    scope,
    published,
    setFrozen(value: boolean): void { frozen = value },
    setRegistry(models: readonly Record<string, unknown>[]): void {
      registry = { generation: registry.generation, providers: [], models: [...models] }
    },
    setAccessPolicy(config: Record<string, unknown>): void { accessPolicy = config },
    setCatalog(version: string): void {
      catalog = { ...CATALOG, rateCard: { ...CATALOG.rateCard, version } }
    },
    setResolver(value: typeof resolve): void { resolve = value },
  }
}

/** Create and validate a draft, so the service may activate it. */
async function validatedDraft(h: Harness): Promise<number> {
  const draft = await h.service.createDraft({ actor: 'author' })
  const report = await h.service.validate(draft.version)
  if (!report.ok) throw new Error(`draft ${draft.version} failed validation: ${JSON.stringify(report.issues)}`)
  return draft.version
}

async function refusalCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ApiBundleError) return error.code
    throw error
  }
  throw new Error('expected a typed bundle refusal')
}

const databases: SqliteDatabase[] = []
afterEach(async () => {
  while (databases.length > 0) await databases.pop()?.close()
})

describe('GatewayBundleService artifact interlock (design §3.4 gap 7)', () => {
  it('derives, validates and re-resolves stable artifact dependencies at activation', async () => {
    const h = await harness()
    const version = await validatedDraft(h)
    const bundle = await h.service.version(version) as GatewayConfigBundle
    expect(bundle.artifactDependencies.map(dependency => dependency.kind)).toEqual([
      'guardrail-pack', 'registry-generation',
    ])
    const resolved: string[] = []
    h.setResolver(dependency => {
      resolved.push(`${dependency.kind}:${dependency.id}`)
      return { resolved: true, digest: dependency.digest }
    })
    await h.service.activate(version, { reason: 'first activation', actor: 'operator' })
    expect(resolved).toHaveLength(2)
    expect(h.published).toHaveLength(1)
  })

  it('refuses activation when a dependency no longer resolves', async () => {
    const h = await harness()
    const version = await validatedDraft(h)
    h.setResolver(dependency => ({ resolved: false, reason: 'pack deleted', ...(dependency.kind === 'guardrail-pack' ? {} : { digest: dependency.digest }) }))
    expect(await refusalCode(h.service.activate(version, { reason: 'nope', actor: 'operator' }))).toBe('artifact_unresolved')
    expect(h.published).toHaveLength(0)
  })

  it('refuses activation when the resolved digest differs', async () => {
    const h = await harness()
    const version = await validatedDraft(h)
    h.setResolver(dependency => ({ resolved: true, digest: 'sha256:different' }))
    let caught: ApiBundleError | undefined
    try {
      await h.service.activate(version, { reason: 'nope', actor: 'operator' })
    } catch (error) {
      caught = error as ApiBundleError
    }
    expect(caught?.code).toBe('artifact_unresolved')
    expect(caught?.details).toMatchObject({ expected: expect.any(String), received: 'sha256:different' })
    expect(h.published).toHaveLength(0)
  })

  it('passes the previous accepted bundle to the compiler so unchanged sections are produced', async () => {
    const h = await harness()
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'first', actor: 'operator' })
    const second = await validatedDraft(h)
    const candidate = await h.service.version(second) as GatewayConfigBundle
    for (const section of Object.values(candidate.sections)) expect(section.status).toBe('unchanged')
  })
})

describe('GatewayBundleService price-write freeze (design §3.4 gap 8)', () => {
  it('priceRelevantDigests ignores non-price registry changes', async () => {
    const h = await harness()
    const original = await h.service.version(await validatedDraft(h)) as GatewayConfigBundle
    h.setRegistry([{ ...PRICED_MODEL, latencyMs: 42 }])
    const republished = await h.service.version(await validatedDraft(h)) as GatewayConfigBundle
    expect(priceRelevantDigests(republished)).toEqual(priceRelevantDigests(original))
  })

  async function frozenActivation(h: Harness): Promise<string> {
    const version = await validatedDraft(h)
    h.setFrozen(true)
    return await refusalCode(h.service.activate(version, { reason: 'during freeze', actor: 'operator' }))
  }

  it('refuses a catalog-only price move while frozen', async () => {
    const h = await harness()
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'baseline', actor: 'operator' })
    h.setCatalog('card-2')
    expect(await frozenActivation(h)).toBe('price_write_frozen')
    expect(h.published).toHaveLength(1)
  })

  it('refuses a registry-only price move while frozen', async () => {
    const h = await harness()
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'baseline', actor: 'operator' })
    h.setRegistry([REPRICED_MODEL])
    expect(await frozenActivation(h)).toBe('price_write_frozen')
    expect(h.published).toHaveLength(1)
  })

  it('refuses when both price sections move while frozen', async () => {
    const h = await harness()
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'baseline', actor: 'operator' })
    h.setRegistry([REPRICED_MODEL])
    h.setCatalog('card-2')
    expect(await frozenActivation(h)).toBe('price_write_frozen')
  })

  it('allows price moves when unfrozen, including a non-price registry change', async () => {
    const h = await harness()
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'baseline', actor: 'operator' })
    h.setRegistry([REPRICED_MODEL])
    h.setCatalog('card-2')
    const second = await validatedDraft(h)
    await h.service.activate(second, { reason: 'after unfreeze', actor: 'operator' })
    expect(h.published).toHaveLength(2)

    h.setRegistry([{ ...REPRICED_MODEL, latencyMs: 42 }])
    const third = await validatedDraft(h)
    h.setFrozen(true)
    await h.service.activate(third, { reason: 'latency only', actor: 'operator' })
    expect(h.published).toHaveLength(3)
  })

  it('passes the candidate bundle to the injected freeze check', async () => {
    const seen: number[] = []
    const h = await harness({ priceFrozen: bundle => { seen.push(bundle?.version ?? -1); return false } })
    const version = await validatedDraft(h)
    await h.service.activate(version, { reason: 'scoped', actor: 'operator' })
    expect(seen).toContain(version)
  })
})

describe('GatewayBundleService two-approver activation (CLI --approver)', () => {
  it('refuses with approval_required when no approver is supplied', async () => {
    const h = await harness({ approvals: 'two' })
    const version = await validatedDraft(h)
    expect(await refusalCode(h.service.activate(version, { reason: 'activate', actor: 'operator' })))
      .toBe('approval_required')
    expect(await h.store.listBundleApprovals(h.scope, version)).toHaveLength(0)
  })

  it('refuses when the supplied approver authored the version', async () => {
    const h = await harness({ approvals: 'two' })
    const version = await validatedDraft(h)
    const input: BundleActivationInputWithApprover = { reason: 'activate', actor: 'operator', approver: 'author' }
    expect(await refusalCode(h.service.activate(version, input))).toBe('approval_required')
  })

  it('records a distinct supplied approver before the CAS and activates', async () => {
    const h = await harness({ approvals: 'two' })
    const version = await validatedDraft(h)
    const input: BundleActivationInputWithApprover = { reason: 'activate', actor: 'operator', approver: 'reviewer' }
    await h.service.activate(version, input)
    const approvals = await h.store.listBundleApprovals(h.scope, version)
    expect(approvals.map(approval => approval.principalId)).toEqual(['reviewer'])
    expect(h.published).toHaveLength(1)
  })

  it('accepts a prior approval without --approver, and deduplicates a repeated one', async () => {
    const h = await harness({ approvals: 'two' })
    const version = await validatedDraft(h)
    await h.service.approve(version, { actor: 'reviewer' })
    await h.service.activate(version, { reason: 'activate', actor: 'operator' })
    expect((await h.store.listBundleApprovals(h.scope, version)).map(a => a.principalId)).toEqual(['reviewer'])

    const second = await validatedDraft(h)
    const input: BundleActivationInputWithApprover = { reason: 'next', actor: 'operator', approver: 'reviewer' }
    await h.service.activate(second, input)
    expect((await h.store.listBundleApprovals(h.scope, second)).map(a => a.principalId)).toEqual(['reviewer'])
  })

  it('keeps single-approver mode unchanged', async () => {
    const h = await harness()
    const version = await validatedDraft(h)
    const input: BundleActivationInputWithApprover = {
      reason: 'activate', actor: 'operator', approver: 'ignored-in-single-mode',
    }
    await h.service.activate(version, input)
    expect(await h.store.listBundleApprovals(h.scope, version)).toHaveLength(0)
  })

  it('the upstream activation input still type-checks existing callers', async () => {
    const input: GatewayBundleActivationInput = { reason: 'activate', actor: 'operator' }
    const h = await harness()
    const version = await validatedDraft(h)
    await h.service.activate(version, input)
    expect(h.published).toHaveLength(1)
  })
})

describe('GatewayBundleService.activate monotonic guard', () => {
  /** Activate `from`, then build and validate the next draft as a newer target. */
  async function activeWithNewerDraft(h: Harness): Promise<{ readonly active: number; readonly newer: number }> {
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'baseline', actor: 'operator' })
    const newer = await validatedDraft(h)
    return { active: first, newer }
  }

  it('refuses an older target with a named diagnostic and leaves active state unchanged', async () => {
    const h = await harness()
    const { active, newer } = await activeWithNewerDraft(h)
    const publishedBefore = h.published.length

    let caught: ApiBundleError | undefined
    try {
      await h.service.activate(active, { reason: 'replay old', actor: 'operator' })
    } catch (error) {
      caught = error as ApiBundleError
    }
    expect(caught).toBeInstanceOf(ApiBundleError)
    expect(caught?.code).toBe('version_conflict')
    expect(caught?.status).toBe(409)
    expect(caught?.message).toMatch(/not newer than the active version/)
    expect(caught?.details).toMatchObject({ version: active, active })

    expect(await h.store.activeBundleVersion(h.scope)).toBe(active)
    expect((await h.store.getBundleVersion<GatewayConfigBundle>(h.scope, active))?.state).toBe('active')
    expect((await h.store.getBundleVersion<GatewayConfigBundle>(h.scope, newer))?.state).toBe('validated')
    expect(h.published).toHaveLength(publishedBefore)
  })

  it('refuses the already-active version with the same named diagnostic', async () => {
    const h = await harness()
    const { active } = await activeWithNewerDraft(h)
    const publishedBefore = h.published.length

    expect(await refusalCode(h.service.activate(active, { reason: 'repeat', actor: 'operator' })))
      .toBe('version_conflict')
    expect(await h.store.activeBundleVersion(h.scope)).toBe(active)
    expect(h.published).toHaveLength(publishedBefore)
  })

  it('still activates a newer version', async () => {
    const h = await harness()
    const { newer } = await activeWithNewerDraft(h)
    const result = await h.service.activate(newer, { reason: 'forward', actor: 'operator' })
    expect(result).toMatchObject({ ok: true, activeVersion: newer })
    expect(await h.store.activeBundleVersion(h.scope)).toBe(newer)
    expect(h.published).toHaveLength(2)
  })

  it('allows the first activation when no version is active', async () => {
    const h = await harness()
    expect(await h.store.activeBundleVersion(h.scope)).toBe(0)
    const version = await validatedDraft(h)
    await expect(h.service.activate(version, { reason: 'first', actor: 'operator' }))
      .resolves.toMatchObject({ ok: true, activeVersion: version })
  })

  it('keeps rollback republishing an older document under a fresh version', async () => {
    const h = await harness()
    const { active, newer } = await activeWithNewerDraft(h)
    const result = await h.service.rollback(active, { reason: 'revert', actor: 'operator' })
    expect(result).toMatchObject({ ok: true, derivedFrom: active })
    expect((result as { activeVersion: number }).activeVersion).toBeGreaterThan(newer)
    expect(await h.store.activeBundleVersion(h.scope)).toBe((result as { activeVersion: number }).activeVersion)
  })
})

describe('GatewayBundleService rollback credential guard', () => {
  /** Publish `keys` as the active bundle and return its version. */
  async function activateKeys(h: Harness, keys: readonly Record<string, unknown>[], reason: string): Promise<number> {
    h.setAccessPolicy({ version: 7, config: { rbac: {}, keys } })
    const version = await validatedDraft(h)
    await h.service.activate(version, { reason, actor: 'operator' })
    return version
  }

  it('refuses a rollback that would drop active credentials, naming each one', async () => {
    const h = await harness()
    const target = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'baseline')
    const newer = await activateKeys(h, [
      { id: 'k1', name: 'one' },
      { id: 'k2', name: 'two' },
    ], 'issue k2')
    const publishedBefore = h.published.length

    let caught: ApiBundleError | undefined
    try {
      await h.service.rollback(target, { reason: 'revert', actor: 'operator' })
    } catch (error) {
      caught = error as ApiBundleError
    }
    expect(caught).toBeInstanceOf(ApiBundleError)
    expect(caught?.code).toBe('keys_would_be_revoked')
    expect(caught?.status).toBe(400)
    expect(caught?.message).toMatch(/would revoke 1 active key/)
    // Ids and names only: a refusal never carries a secret.
    expect(caught?.details).toEqual({ version: target, keys: [{ id: 'k2', name: 'two' }] })
    expect(await h.store.activeBundleVersion(h.scope)).toBe(newer)
    expect(h.published).toHaveLength(publishedBefore)
  })

  it('republishes the target when --force accepts the loss', async () => {
    const h = await harness()
    const target = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'baseline')
    const newer = await activateKeys(h, [
      { id: 'k1', name: 'one' },
      { id: 'k2', name: 'two' },
    ], 'issue k2')

    const result = await h.service.rollback(target, { reason: 'revert', actor: 'operator', force: true })
    expect(result).toMatchObject({ ok: true, derivedFrom: target })
    const active = (result as { activeVersion: number }).activeVersion
    expect(active).toBeGreaterThan(newer)
    expect(await h.store.activeBundleVersion(h.scope)).toBe(active)
    const republished = h.published.at(-1)?.sections.accessPolicy.document as {
      readonly keys: readonly { readonly id: string }[]
    }
    expect(republished.keys.map(key => key.id)).toEqual(['k1'])
  })

  it('allows the rollback when the target still carries every active key', async () => {
    const h = await harness()
    const target = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'baseline')
    const newer = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'unchanged keys')

    const result = await h.service.rollback(target, { reason: 'no loss', actor: 'operator' })
    expect(result).toMatchObject({ ok: true, derivedFrom: target })
    expect((result as { activeVersion: number }).activeVersion).toBeGreaterThan(newer)
  })

  it('does not count a revoked key as one a rollback would drop', async () => {
    const h = await harness()
    const target = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'baseline')
    await activateKeys(h, [
      { id: 'k1', name: 'one' },
      { id: 'k2', name: 'two', disabled: true },
    ], 'k2 revoked')

    await expect(h.service.rollback(target, { reason: 'only live keys matter', actor: 'operator' }))
      .resolves.toMatchObject({ ok: true, derivedFrom: target })
  })

  it('walks an unchanged accessPolicy back to the section it actually serves', async () => {
    const h = await harness()
    const target = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'baseline')
    // Same source → the compiler repeats the section as `unchanged`.
    const newer = await activateKeys(h, [{ id: 'k1', name: 'one' }], 'same content')

    await expect(h.service.rollback(target, { reason: 'revert', actor: 'operator' }))
      .resolves.toMatchObject({ ok: true, derivedFrom: target })
    expect((await h.store.getBundleVersion<GatewayConfigBundle>(h.scope, newer))
      ?.document.sections.accessPolicy.status).toBe('unchanged')
  })
})

describe('GatewayBundleService.publishNow', () => {
  it('publishes and activates one internal version in a single request', async () => {
    const h = await harness()
    const result = await h.service.publishNow({ actor: 'alice', reason: 'strictVersionMode=off' })
    expect(result).toMatchObject({ ok: true, activeVersion: 1 })
    const row = await h.store.getBundleVersion<GatewayConfigBundle>(h.scope, 1)
    expect(row?.state).toBe('active')
    expect(row?.confirmedBy).toBe('alice')
    expect(row?.reason).toBe('strictVersionMode=off')
    expect(h.published).toHaveLength(1)
  })

  it('writes no version when validation refuses the candidate', async () => {
    const h = await harness()
    h.setFrozen(true)
    await expect(h.service.publishNow({ actor: 'alice' }))
      .rejects.toMatchObject({ code: 'not_validated', message: expect.stringMatching(/frozen/) })
    expect(await h.store.listBundleVersions(h.scope)).toHaveLength(0)
    expect(h.published).toHaveLength(0)
  })
})

describe('GatewayBundleService draft allocation', () => {
  it('serialises concurrent drafts so each row matches its signed version', async () => {
    const h = await harness()
    const drafts = await Promise.all(Array.from({ length: 5 }, () => h.service.createDraft({ actor: 'author' })))
    const versions = drafts.map(draft => draft.version).sort((left, right) => left - right)
    expect(new Set(versions).size).toBe(5)
    for (const version of versions) {
      const row = await h.store.getBundleVersion<GatewayConfigBundle>(h.scope, version)
      expect(row?.document.version).toBe(version)
    }
  })
})

describe('GatewayBundleService.effectiveSection', () => {
  it('resolves an unchanged section from the last version that carried it', async () => {
    const h = await harness()
    h.setAccessPolicy({ version: 7, config: { keys: [{ id: 'k1', name: 'one' }] } })
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'first activation', actor: 'operator' })
    const second = await validatedDraft(h)
    const row = await h.store.getBundleVersion<GatewayConfigBundle>(h.scope, second)
    expect(row?.document.sections.accessPolicy.status).toBe('unchanged')

    const effective = await h.service.effectiveSection('accessPolicy')
    expect(effective?.status).toBe('present')
    expect((effective?.document as { readonly keys: readonly unknown[] }).keys).toHaveLength(1)
  })

  it('refreshes the resolved map on activation so projections read the cache', async () => {
    const h = await harness()
    h.setAccessPolicy({ version: 7, config: { keys: [{ id: 'k1', name: 'one' }] } })
    const first = await validatedDraft(h)
    await h.service.activate(first, { reason: 'first', actor: 'operator' })
    expect(h.service.effectiveSections()?.accessPolicy?.status).toBe('present')

    // The next compile repeats the section; its document is omitted.
    const second = await validatedDraft(h)
    await h.service.activate(second, { reason: 'same content', actor: 'operator' })
    const cached = h.service.effectiveSections()?.accessPolicy
    expect(cached?.status).toBe('present')
    expect((cached?.document as { readonly keys: readonly unknown[] }).keys).toHaveLength(1)
  })

  it('answers undefined when no version is active', async () => {
    const h = await harness()
    expect(await h.service.effectiveSection('budget')).toBeUndefined()
  })
})
