// SPDX-License-Identifier: Apache-2.0
/**
 * The composition-root implementation of the `GatewayBundleApiPort`.
 *
 * It is deliberately in `cli`, not in `control`: the control package must
 * not import the config/compiler seam. The service owns the single
 * `onBundleChanged` producer — activation and rollback both publish through
 * `publish()` and then `notify()`, never through the generic `admin.changed`
 * hook (the SCIM write's missing refresh is the failure mode designed out).
 */

import {
  GATEWAY_BUNDLE_FORMAT,
  GATEWAY_BUNDLE_SECTION_KEYS,
  canonicalHash,
  compileGatewayBundle,
} from '@aifudogs/gateway-audit'
import type {
  ArtifactDependency,
  BundleSection,
  GatewayBundleSigner,
  GatewayConfigBundle,
} from '@aifudogs/gateway-audit'
import {
  ApiBundleError,
  compileGatewayConfigBundle,
  validateBundleDocument,
} from '@aifudogs/gateway-control'
import type {
  AdminAudit,
  BundleApproval,
  BundleErrorCode,
  BundleInstanceRow,
  GatewayBundleAckInput,
  GatewayBundleActivationInput,
  GatewayBundleApiPort,
  GatewayBundleApproval,
  GatewayBundleDraftInput,
  GatewayBundleInstance,
  GatewayBundleValidationResult,
  GatewayBundleVersionSummary,
  ManagedDeploymentConfig,
  PriceFrozenCheck,
  StoredBundleVersion,
  TenantScope,
} from '@aifudogs/gateway-control'
import type { ControlPlaneStore } from '@aifudogs/gateway-control'
import type { ArtifactResolution, BundleCompileContext } from '@aifudogs/gateway-control'
import { resolveUnchangedSection } from '@aifudogs/gateway-distribution'

/** A source callback may be async; the compiler itself is synchronous. */
type Source<T> = () => T | undefined | Promise<T | undefined>

/**
 * Activation input with the optional second approver supplied by
 * `aifudogs config activate --approver NAME`. Kept as a named alias so callers
 * can pass `--approver` even when their upstream type predates the field;
 * `control/src/api.ts` now also declares `approver?: string` directly.
 */
export type BundleActivationInputWithApprover = GatewayBundleActivationInput & {
  readonly approver?: string
}

/** The two digests that decide whether an activation moves prices. */
export interface PriceRelevantDigests {
  /** The `priceCatalog` section digest. */
  readonly priceCatalog: string | undefined
  /** A content digest of the registry's price-carrying model/provider fields. */
  readonly modelRegistry: string | undefined
}

/** Keys on a registry model/provider that carry price authority. */
const PRICE_FIELD_KEY = /^(?:price|pricing|priceSource|rate|rates|rateCard|cost|costs)$/i

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Hash only the price-carrying fields, keyed by model/provider id. */
function modelRegistryPriceDigest(document: unknown): string | undefined {
  if (!isPlainObject(document)) return undefined
  const priceFieldsOf = (entry: unknown): Record<string, unknown> | undefined => {
    if (!isPlainObject(entry)) return undefined
    const fields: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(entry)) {
      if (PRICE_FIELD_KEY.test(key)) fields[key] = value
    }
    return Object.keys(fields).length === 0 ? undefined : fields
  }
  const project = (entries: unknown): readonly Record<string, unknown>[] => {
    if (!Array.isArray(entries)) return []
    return entries.map(entry => {
      const price = priceFieldsOf(entry)
      return {
        id: isPlainObject(entry) ? entry['id'] : undefined,
        ...(price === undefined ? {} : { price }),
      }
    })
  }
  return `sha256:${canonicalHash({ models: project(document['models']), providers: project(document['providers']) })}`
}

/**
 * Price-relevant digests of one bundle — the price catalog digest plus a
 * content digest of the registry's price fields. The composition root and the
 * activation guard both use this helper so a registry-published repricing
 * cannot bypass a price-write freeze. A section without a
 * document (`absent`/`unchanged`) contributes its own section digest, so
 * appearing prices are treated conservatively.
 */
export function priceRelevantDigests(bundle: GatewayConfigBundle | undefined): PriceRelevantDigests {
  const priceSection = bundle?.sections['priceCatalog']
  const registrySection = bundle?.sections['modelRegistry']
  return {
    priceCatalog: priceSection?.digest,
    modelRegistry: registrySection?.status === 'present'
      ? modelRegistryPriceDigest(registrySection.document)
      : registrySection?.digest,
  }
}

/**
 * One credential an effective `accessPolicy` section carries.
 *
 * Only the facts a rollback refusal prints: the key id and its human name.
 * The record's secrets never leave the signed bundle.
 */
interface AccessPolicyKey {
  readonly id: string
  readonly name: string
  readonly disabled: boolean
}

/** The `keys` array of one accessPolicy document, defensively read. */
function accessPolicyKeysOf(document: unknown): AccessPolicyKey[] {
  if (!isPlainObject(document)) return []
  const keys = document['keys']
  if (!Array.isArray(keys)) return []
  return keys.flatMap(entry => {
    if (!isPlainObject(entry) || typeof entry['id'] !== 'string') return []
    return [{
      id: entry['id'],
      name: typeof entry['name'] === 'string' ? entry['name'] : entry['id'],
      disabled: entry['disabled'] === true,
    }]
  })
}

/** Everything needed to compile all five sections from current state. */
export interface BundleSources {
  readonly deploymentConfig: ManagedDeploymentConfig
  readonly accessPolicy?: Source<Record<string, unknown>>
  readonly budget?: Source<Record<string, unknown>>
  readonly modelRegistry?: Source<Record<string, unknown>>
  readonly priceCatalog?: Source<Record<string, unknown>>
}

/** Options for {@link GatewayBundleService}. */
export interface GatewayBundleServiceOptions {
  readonly store: ControlPlaneStore
  readonly scope: TenantScope
  readonly audit: AdminAudit
  readonly signer: GatewayBundleSigner
  readonly kid: string
  readonly approvals: 'single' | 'two'
  readonly sources: BundleSources
  /** Resolve artifact-interlock references against current control-plane state. */
  readonly resolveArtifact?: (
    dependency: ArtifactDependency,
  ) => ArtifactResolution | undefined | Promise<ArtifactResolution | undefined>
  /** Whether price writes are frozen for this tenant; the candidate is passed for scoping. */
  readonly priceFrozen?: PriceFrozenCheck
  /** Deliver the signed bundle to data planes. */
  readonly publish: (bundle: GatewayConfigBundle) => Promise<void>
  /** Notify SSE subscribers after publish. */
  readonly notify: (bundle: GatewayConfigBundle) => void
  readonly now?: () => Date
}

function summary(row: StoredBundleVersion): GatewayBundleVersionSummary {
  return {
    version: row.version,
    state: row.state,
    ...(row.generation === undefined ? {} : { generation: row.generation }),
    ...(row.reason === undefined ? {} : { reason: row.reason }),
    ...(row.authoredBy === undefined ? {} : { authoredBy: row.authoredBy }),
    ...(row.confirmedBy === undefined ? {} : { confirmedBy: row.confirmedBy }),
    ...(row.derivedFrom === undefined ? {} : { derivedFrom: row.derivedFrom }),
    createdAt: row.createdAt,
    ...(row.activatedAt === undefined ? {} : { activatedAt: row.activatedAt }),
  }
}

function refusal(code: BundleErrorCode, message: string, details: Record<string, unknown> = {}): never {
  throw new ApiBundleError(code, message, details)
}

/**
 * One publisher for the whole bundle. All admin writes and feed refreshes call
 * this service; `activate()` and `rollback()` share the same CAS transaction
 * and publish path.
 */
export class GatewayBundleService implements GatewayBundleApiPort {
  private readonly options: GatewayBundleServiceOptions
  private currentBundle: GatewayConfigBundle | undefined
  /** Effective (unchanged-resolved) sections at the active version. */
  private effective: Partial<Record<(typeof GATEWAY_BUNDLE_SECTION_KEYS)[number], BundleSection>> | undefined
  private readonly listeners = new Set<(bundle: GatewayConfigBundle) => void>()
  /**
   * Serialises version allocation with the insert.
   *
   * `nextBundleVersion()` and `createBundleVersion()` are two reads of the
   * append-only counter; two concurrent drafts could otherwise both sign the
   * same version while the store assigned a different one. The control plane is
   * the only writer, so one in-process queue makes allocate→sign→persist
   * atomic without holding a database transaction across signing.
   */
  private writes: Promise<unknown> = Promise.resolve()

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = this.writes.then(run, run)
    this.writes = result.then(() => undefined, () => undefined)
    return result
  }

  constructor(options: GatewayBundleServiceOptions) {
    this.options = options
  }

  private get scope(): TenantScope { return this.options.scope }
  private get now(): Date { return this.options.now?.() ?? new Date() }

  /** Subscribe to published bundles; returns the unsubscribe function. */
  subscribe(listener: (bundle: GatewayConfigBundle) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** The current signed bundle (the SSE stream sends this immediately). */
  bundle(): GatewayConfigBundle | undefined {
    return this.currentBundle
  }

  async current(): Promise<GatewayConfigBundle | undefined> {
    if (this.currentBundle !== undefined) return this.currentBundle
    const active = await this.options.store.activeBundleVersion(this.scope)
    if (active === 0) return undefined
    const row = await this.options.store.getBundleVersion<GatewayConfigBundle>(this.scope, active)
    if (row === undefined) return undefined
    this.currentBundle = row.document
    this.effective = await this.loadEffectiveSections()
    return this.currentBundle
  }

  /**
   * The active sections with `unchanged` markers resolved.
   *
   * The bundle compiler drops the document when a section repeats the prior
   * accepted one, so a projection that reads `bundle.sections[key]` directly
   * would fall back to an old store whenever a section is unchanged. This map
   * is computed when the active version loads and refreshed on activation; it
   * is synchronous so read routes can use it without awaiting the store.
   * @returns one entry per section that has an effective `present`/`absent`
   * section, or `undefined` before the active version has been loaded.
   */
  effectiveSections(): Readonly<Partial<Record<(typeof GATEWAY_BUNDLE_SECTION_KEYS)[number], BundleSection>>> | undefined {
    return this.effective
  }

  private async loadEffectiveSections(): Promise<Partial<Record<(typeof GATEWAY_BUNDLE_SECTION_KEYS)[number], BundleSection>> | undefined> {
    const active = await this.options.store.activeBundleVersion(this.scope)
    if (active === 0) return undefined
    const resolved: Partial<Record<(typeof GATEWAY_BUNDLE_SECTION_KEYS)[number], BundleSection>> = {}
    for (const key of GATEWAY_BUNDLE_SECTION_KEYS) {
      const resolution = await resolveUnchangedSection(key, this.sectionHistory(key, active))
      if (resolution.ok) resolved[key] = resolution.step
    }
    return resolved
  }

  /**
   * The stored section at each version, newest first.
   *
   * The one history both the projection and the credential comparison walk:
   * `unchanged` is resolved by the format's rule in `distribution`, so the
   * console cannot project a section the data plane would refuse.
   */
  private sectionHistory(
    key: (typeof GATEWAY_BUNDLE_SECTION_KEYS)[number],
    from: number,
  ): AsyncGenerator<BundleSection | undefined> {
    const { store } = this.options
    const { scope } = this
    return (async function* sectionHistory() {
      for (let version = from; version >= 1; version--) {
        const row = await store.getBundleVersion<GatewayConfigBundle>(scope, version)
        yield row?.document.sections[key]
      }
    })()
  }

  async versions(): Promise<readonly GatewayBundleVersionSummary[]> {
    return (await this.options.store.listBundleVersions(this.scope)).map(summary)
  }

  async version(version: number): Promise<unknown | undefined> {
    return (await this.options.store.getBundleVersion(this.scope, version))?.document
  }

  /**
   * The effective content of one section at the active version.
   *
   * The compiler marks a section `unchanged` and drops its document when the
   * content repeats the previous accepted section; the data plane resolves it
   * from its last accepted version. A reader that compares a live artifact with
   * what is deployed must apply the same rule, so this walks back through the
   * stored versions until a `present` or `absent` section is found.
   * @param key - the section to resolve.
   * @returns the effective section, or `undefined` when no version is active.
   */
  async effectiveSection(key: (typeof GATEWAY_BUNDLE_SECTION_KEYS)[number]): Promise<BundleSection | undefined> {
    const cached = this.effective?.[key]
    if (cached !== undefined) return cached
    const active = await this.options.store.activeBundleVersion(this.scope)
    const resolution = await resolveUnchangedSection(key, this.sectionHistory(key, active))
    return resolution.ok ? resolution.step : undefined
  }

  /**
   * The credentials the effective `accessPolicy` at `version` carries.
   *
   * `unchanged` is resolved by the same rule the data plane applies, so the
   * key set compared by a rollback is the one that would serve.
   */
  private async accessPolicyKeysAt(version: number): Promise<readonly AccessPolicyKey[]> {
    const resolution = await resolveUnchangedSection('accessPolicy', this.sectionHistory('accessPolicy', version))
    if (!resolution.ok || resolution.step.status === 'absent') return []
    return accessPolicyKeysOf(resolution.step.document)
  }

  private async requireVersion(version: number): Promise<StoredBundleVersion> {
    const row = await this.options.store.getBundleVersion(this.scope, version)
    if (row === undefined) refusal('not_validated', `bundle version ${version} does not exist`, { version })
    return row
  }

  private async compileContext(version: number, document?: Record<string, unknown>): Promise<BundleCompileContext> {
    const s = this.options.sources
    const managed = document ?? s.deploymentConfig
    return {
      version,
      compiledAt: this.now.toISOString(),
      kid: this.options.kid,
      deploymentConfig: managed,
      accessPolicy: await s.accessPolicy?.(),
      budget: await s.budget?.(),
      modelRegistry: await s.modelRegistry?.(),
      priceCatalog: await s.priceCatalog?.() as BundleCompileContext['priceCatalog'],
      previous: await this.current(),
      // Omitted on purpose: the compiler derives stable interlock references
      // from the guardrail and registry inputs.
    }
  }

  /** Persist a compiled, signed envelope as a new append-only version. */
  private async persist(input: {
    readonly bundle: GatewayConfigBundle
    readonly state: 'draft' | 'validated'
    readonly authoredBy: string
    readonly derivedFrom?: number
    readonly reason?: string
    readonly validation?: unknown
  }): Promise<StoredBundleVersion> {
    const sectionDigests = Object.fromEntries(
      GATEWAY_BUNDLE_SECTION_KEYS.map(key => [key, input.bundle.sections[key].digest]),
    )
    return await this.options.store.createBundleVersion(this.scope, {
      version: input.bundle.version,
      formatVersion: GATEWAY_BUNDLE_FORMAT,
      generation: input.bundle.generation,
      document: input.bundle,
      sectionDigests,
      state: input.state,
      ...(input.derivedFrom === undefined ? {} : { derivedFrom: input.derivedFrom }),
      authoredBy: input.authoredBy,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.validation === undefined ? {} : { validation: input.validation }),
      artifactDependencies: input.bundle.artifactDependencies,
      signature: input.bundle.signature,
      kid: input.bundle.kid,
    })
  }

  createDraft(input: GatewayBundleDraftInput): Promise<GatewayBundleVersionSummary> {
    return this.serialized(async () => {
      const version = await this.options.store.nextBundleVersion(this.scope)
      let document = input.document as Record<string, unknown> | undefined
      let derivedFrom: number | undefined
      if (input.from !== undefined) {
        const source = await this.requireVersion(input.from)
        document = (source.document as GatewayConfigBundle).sections.deploymentConfig.document as Record<string, unknown>
        derivedFrom = input.from
      }
      const ctx = await this.compileContext(version, document)
      const bundle = compileGatewayConfigBundle(ctx, this.options.signer)
      const row = await this.persist({
        bundle,
        state: 'draft',
        authoredBy: input.actor ?? 'operator',
        ...(derivedFrom === undefined ? {} : { derivedFrom }),
      })
      return summary(row)
    })
  }

  async validate(version: number): Promise<GatewayBundleValidationResult> {
    const row = await this.requireVersion(version)
    const active = await this.current()
    const report = await validateBundleDocument(row.document, {
      ...(this.options.resolveArtifact === undefined ? {} : { resolveArtifact: this.options.resolveArtifact }),
      ...(this.options.priceFrozen === undefined ? {} : { priceFrozen: this.options.priceFrozen }),
      ...(active === undefined ? {} : { active }),
      now: () => this.now,
    })
    await this.options.store.setBundleValidation(this.scope, version, report)
    return {
      ok: report.ok,
      issues: report.diagnostics.map(diagnostic => ({
        code: diagnostic.code,
        message: diagnostic.message,
        ...(diagnostic.section === undefined ? {} : { section: diagnostic.section }),
      })),
    }
  }

  async approve(
    version: number,
    input: { readonly actor: string; readonly role?: string; readonly reason?: string },
  ): Promise<unknown> {
    const row = await this.requireVersion(version)
    if (this.options.approvals === 'two' && row.authoredBy === input.actor) {
      refusal('approval_required', 'the author may not approve their own bundle version', { version })
    }
    const approvals = await this.options.store.listBundleApprovals(this.scope, version)
    if (approvals.some(approval => approval.principalId === input.actor)) {
      refusal('approval_required', 'this principal already approved the version', { version })
    }
    await this.options.store.addBundleApproval(this.scope, version, {
      principalId: input.actor,
      role: input.role ?? 'approver',
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      at: this.now.toISOString(),
    })
    return { version, principalId: input.actor, accepted: true }
  }

  async approvals(version: number): Promise<readonly GatewayBundleApproval[]> {
    return (await this.options.store.listBundleApprovals(this.scope, version)).map((approval: BundleApproval) => ({
      version: approval.version,
      principalId: approval.principalId,
      ...(approval.role === undefined ? {} : { role: approval.role }),
      ...(approval.reason === undefined ? {} : { reason: approval.reason }),
      at: approval.at,
    }))
  }

  private async checkActivation(row: StoredBundleVersion, input: BundleActivationInputWithApprover): Promise<void> {
    if (input.reason.trim().length === 0) refusal('not_validated', 'activation needs a typed reason', { version: row.version })
    if (row.state !== 'validated') {
      refusal('not_validated', `bundle version ${row.version} is ${row.state}, not validated`, { version: row.version, state: row.state })
    }
    if (this.options.approvals === 'two') {
      const approvals = await this.options.store.listBundleApprovals(this.scope, row.version)
      const approver = input.approver?.trim()
      if (approver !== undefined && approver.length === 0) {
        refusal('approval_required', 'an approver must be a non-empty principal id', { version: row.version })
      }
      if (approver !== undefined) {
        if (approver === row.authoredBy) {
          refusal('approval_required', 'the author may not approve their own bundle version', { version: row.version })
        }
        // Insert before the CAS: the approval belongs to this activation flow,
        // and the PK makes a repeated --approver idempotent.
        if (!approvals.some(approval => approval.principalId === approver)) {
          await this.options.store.addBundleApproval(this.scope, row.version, {
            principalId: approver,
            role: 'approver',
            at: this.now.toISOString(),
          })
        }
      } else if (!approvals.some(approval => approval.principalId !== row.authoredBy)) {
        refusal('approval_required', 'two-approver deployments need a distinct approver', { version: row.version })
      }
    }
    const candidate = row.document as GatewayConfigBundle
    for (const dependency of row.artifactDependencies as ArtifactDependency[]) {
      const resolution = this.options.resolveArtifact?.(dependency)
      const resolved = resolution instanceof Promise ? await resolution : resolution
      const digestMismatch = resolved?.digest !== undefined && resolved.digest !== dependency.digest
      if (resolved === undefined || !resolved.resolved || digestMismatch) {
        refusal('artifact_unresolved', `artifact ${dependency.kind}:${dependency.id} no longer resolves${digestMismatch ? `: resolved digest does not match ${dependency.digest}` : ''}`, {
          version: row.version,
          kind: dependency.kind,
          id: dependency.id,
          ...(digestMismatch ? { expected: dependency.digest, received: resolved?.digest } : {}),
        })
      }
    }
    const frozen = typeof this.options.priceFrozen === 'function'
      ? await this.options.priceFrozen(candidate)
      : this.options.priceFrozen === true
    if (frozen) {
      const before = priceRelevantDigests(await this.current())
      const after = priceRelevantDigests(candidate)
      const priceMoved = candidate.sections['priceCatalog']?.status === 'present'
        && before.priceCatalog !== after.priceCatalog
      const registryMoved = candidate.sections['modelRegistry']?.status === 'present'
        && before.modelRegistry !== after.modelRegistry
      if (priceMoved || registryMoved) {
        refusal('price_write_frozen', registryMoved && !priceMoved
          ? 'the bundle would move registry prices while writes are frozen'
          : 'the bundle would move prices while writes are frozen', { version: row.version })
      }
    }
  }

  private async activateRow(row: StoredBundleVersion, input: BundleActivationInputWithApprover): Promise<GatewayConfigBundle> {
    await this.checkActivation(row, input)
    const expectedActive = input.expectedActive ?? await this.options.store.activeBundleVersion(this.scope)
    const at = this.now.toISOString()
    const ok = await this.options.store.activateBundle(this.scope, row.version, expectedActive, at)
    if (!ok) {
      refusal('version_conflict', 'another activation moved the active version', {
        version: row.version,
        expectedActive,
      })
    }
    await this.options.store.setBundleConfirmation(this.scope, row.version, input.actor)
    await this.options.audit.append({
      orgId: this.scope.orgId,
      requestId: `bundle-${row.version}`,
      actor: input.actor,
      action: 'config.activate',
      target: `bundle@${row.version}`,
      scope: this.scope.orgId,
      outcome: 'allow',
      at,
      payload: JSON.stringify({
        from: expectedActive,
        to: row.version,
        reason: input.reason,
        digest: row.generation,
        kid: row.kid,
        mode: this.options.approvals,
      }),
    })
    const bundle = row.document as GatewayConfigBundle
    this.currentBundle = bundle
    this.effective = await this.loadEffectiveSections()
    // Publish before notify, as PolicyDistributor does.
    await this.options.publish(bundle)
    this.options.notify(bundle)
    for (const listener of this.listeners) listener(bundle)
    return bundle
  }

  async activate(version: number, input: BundleActivationInputWithApprover): Promise<unknown> {
    // A data plane installs bundles monotonically: a target at or below the
    // active version is refused as stale. Refuse it here before any
    // approval/CAS/audit work, so the control plane cannot claim an activation
    // the fleet will never apply. 0 means nothing has been activated yet, so
    // the first activation has no floor. Rollback republishes under a fresh
    // version and goes through activateRow directly, so it is unaffected.
    const active = await this.options.store.activeBundleVersion(this.scope)
    if (active !== 0 && version <= active) {
      refusal('version_conflict', `bundle version ${version} is not newer than the active version ${active}`, {
        version,
        active,
      })
    }
    const row = await this.requireVersion(version)
    const bundle = await this.activateRow(row, input)
    return { ok: true, activeVersion: bundle.version, generation: bundle.generation, kid: bundle.kid }
  }

  rollback(version: number, input: BundleActivationInputWithApprover): Promise<unknown> {
    return this.serialized(async () => {
      const target = await this.requireVersion(version)
      // A rollback republishes the target's sections. A key issued after the
      // target was published is absent from that release, so it would stop
      // admitting — silently, until a client 401s. Name the loss before the
      // forward version is written; `--force` is the operator accepting it.
      if (input.force !== true) {
        const active = await this.options.store.activeBundleVersion(this.scope)
        const targetIds = new Set((await this.accessPolicyKeysAt(version)).map(key => key.id))
        const missing = (await this.accessPolicyKeysAt(active))
          .filter(key => !key.disabled && !targetIds.has(key.id))
          .map(key => ({ id: key.id, name: key.name }))
        if (missing.length > 0) {
          refusal(
            'keys_would_be_revoked',
            `rollback to version ${version} would revoke ${missing.length} active key(s) the target bundle does not carry`,
            { version, keys: missing },
          )
        }
      }
      const signed = target.document as GatewayConfigBundle
      const next = await this.options.store.nextBundleVersion(this.scope)
      const bundle = compileGatewayBundle({
        formatVersion: signed.formatVersion,
        version: next,
        compiledAt: this.now.toISOString(),
        sections: signed.sections,
        artifactDependencies: signed.artifactDependencies,
        kid: this.options.kid,
      }, this.options.signer)
      const row = await this.persist({
        bundle,
        state: 'validated',
        authoredBy: input.actor,
        derivedFrom: version,
        reason: input.reason,
      })
      const applied = await this.activateRow(await this.requireVersion(row.version), input)
      return { ok: true, activeVersion: applied.version, derivedFrom: version, generation: applied.generation }
    })
  }

  /**
   * Dev auto-sign path: persist an already-compiled signed envelope as a
   * validated version and activate it through the same CAS/publish pipeline.
   */
  activateSigned(input: {
    readonly bundle: GatewayConfigBundle
    readonly authoredBy: string
    readonly reason: string
  }): Promise<GatewayConfigBundle> {
    return this.serialized(async () => {
      const active = await this.current()
      const report = await validateBundleDocument(input.bundle, {
        ...(this.options.resolveArtifact === undefined ? {} : { resolveArtifact: this.options.resolveArtifact }),
        ...(active === undefined ? {} : { active }),
        now: () => this.now,
      })
      if (!report.ok) {
        const first = report.diagnostics[0]
        refusal('not_validated', `the auto-signed bundle failed shared validation: ${first?.message ?? 'unknown diagnostic'}`, {
          diagnostics: report.diagnostics,
        })
      }
      const row = await this.persist({
        bundle: input.bundle,
        state: 'validated',
        authoredBy: input.authoredBy,
        reason: input.reason,
        validation: report,
      })
      return await this.activateRow(await this.requireVersion(row.version), {
        reason: input.reason,
        actor: input.authoredBy,
        expectedActive: await this.options.store.activeBundleVersion(this.scope),
      })
    })
  }

  /**
   * Compile, validate and activate in one request (`strictVersionMode: off`).
   *
   * Unlike {@link createDraft}, a validation failure writes no version row: the
   * editor's store change is already saved, the active bundle does not move and
   * the caller receives the diagnostics. A successful call persists a
   * `validated` row and activates it under the same compare-and-swap guard as
   * the reviewed path, so the data plane still sees one monotonic envelope.
   * @param input - optional managed document, the acting principal and reason.
   * @returns the newly active version and its generation.
   */
  publishNow(input: {
    readonly document?: Record<string, unknown>
    readonly actor: string
    readonly reason?: string
  }): Promise<{ readonly ok: true; readonly activeVersion: number; readonly generation: string }> {
    return this.serialized(async () => {
      const active = await this.current()
      const activeVersion = await this.options.store.activeBundleVersion(this.scope)
      const version = await this.options.store.nextBundleVersion(this.scope)
      const ctx = await this.compileContext(version, input.document)
      const bundle = compileGatewayConfigBundle(ctx, this.options.signer)
      const report = await validateBundleDocument(bundle, {
        ...(this.options.resolveArtifact === undefined ? {} : { resolveArtifact: this.options.resolveArtifact }),
        ...(this.options.priceFrozen === undefined ? {} : { priceFrozen: this.options.priceFrozen }),
        ...(active === undefined ? {} : { active }),
        now: () => this.now,
      })
      if (!report.ok) {
        const first = report.diagnostics[0]
        refusal('not_validated', `the auto-published bundle failed validation: ${first?.message ?? 'unknown diagnostic'}`, {
          diagnostics: report.diagnostics,
        })
      }
      const reason = input.reason ?? 'strictVersionMode=off auto-publish'
      const row = await this.persist({
        bundle,
        state: 'validated',
        authoredBy: input.actor,
        reason,
        validation: report,
      })
      const applied = await this.activateRow(await this.requireVersion(row.version), {
        reason,
        actor: input.actor,
        expectedActive: activeVersion,
      })
      return { ok: true, activeVersion: applied.version, generation: applied.generation }
    })
  }

  async instances(): Promise<readonly GatewayBundleInstance[]> {
    return (await this.options.store.listBundleInstances(this.scope)).map((row: BundleInstanceRow) => ({
      instanceId: row.instanceId,
      ...(row.appliedVersion === undefined ? {} : { appliedVersion: row.appliedVersion }),
      ...(row.pendingSections === undefined ? {} : { pendingSections: row.pendingSections }),
      ...(row.lastError === undefined ? {} : { lastError: row.lastError }),
      ...(row.restartedAt === undefined ? {} : { restartedAt: row.restartedAt }),
      reportedAt: row.reportedAt,
    }))
  }

  async ack(input: GatewayBundleAckInput): Promise<unknown> {
    await this.options.store.recordBundleInstance(this.scope, {
      ...input,
      pendingSections: input.pendingSections ?? [],
    })
    return { accepted: true }
  }
}
