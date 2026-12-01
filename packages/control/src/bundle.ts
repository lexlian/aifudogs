// SPDX-License-Identifier: Apache-2.0
/**
 * Compile and validate `GatewayConfigBundle` documents.
 *
 * This module is the control plane's shared producer/validator seam. It takes
 * already-resolved artifacts through a context — it never imports the CLI,
 * reads `gateway.config.yaml`, or reaches into a store — so the file/CI path,
 * the console path and dev auto-sign all converge on one compiler and one
 * validator.
 *
 * Hard cut (decision 17): inner HMAC/Ed25519 signatures are stripped from
 * section documents, and `guardrail` has exactly one home — the
 * `deploymentConfig` section. The outer envelope signature is the only one a
 * data plane verifies.
 */

import { canonicalHash } from '@aifudogs/gateway-audit'
import {
  BUNDLE_SECTION_APPLY_CLASS,
  GATEWAY_BUNDLE_FORMAT,
  GATEWAY_BUNDLE_SECTION_KEYS,
  compileGatewayBundle,
  gatewayBundleGeneration,
  sectionDigest,
} from '@aifudogs/gateway-audit'
import { digestOfRules, normalizeGuardrailPolicy } from '@aifudogs/gateway-guardrail'
import type { GuardrailRule } from '@aifudogs/gateway-guardrail'
import type {
  ApplyClass,
  ArtifactDependency,
  BundleSection,
  BundleSectionKey,
  BundleSectionStatus,
  GatewayBundleSigner,
  GatewayConfigBundle,
  UnsignedGatewayConfigBundle,
} from '@aifudogs/gateway-audit'

// ── Managed deployment config ─────────────────────────────────

/** The bootstrap-file keys that are managed once an active version exists. */
export const MANAGED_DEPLOYMENT_KEYS = [
  'maxAttempts',
  'guardrail',
  'cache',
  'compression',
  'retry',
  'egress',
  'audit',
  'auditCheckpoint',
  'observability',
  'console',
  'pricing',
  'usageShip',
  'server',
  'trustedProxies',
  'policy',
] as const

/** The whitelisted `deploymentConfig` document. Anything else is dropped. */
export type ManagedDeploymentConfig = Partial<Record<(typeof MANAGED_DEPLOYMENT_KEYS)[number], unknown>>

/** The effective rate card a data plane reported into `catalog_snapshot`. */
export interface CatalogRateCard {
  readonly version: string
  readonly validFrom: string
  readonly validTo?: string
  readonly skus: Readonly<Record<string, unknown>>
}

/** The shape of a `catalog_snapshot` payload needed by the compiler. */
export interface CatalogSnapshotLike {
  readonly generatedAt?: string
  readonly rateCard?: CatalogRateCard | null
  readonly catalog?: {
    readonly source?: string
    readonly id?: string
    readonly kind?: string
    readonly state?: string
    readonly digest?: string
    readonly sha256?: string
    readonly website?: string
    readonly revision?: string
    readonly selected?: boolean
    readonly stale?: boolean
    readonly fetchedAt?: string
    readonly ageSeconds?: number
    readonly skipped?: number
    readonly lastError?: string
  } | null
  readonly source?: string
  readonly fetchedAt?: string
}

/** Everything the five compilers need, already resolved by the caller. */
export interface BundleCompileContext {
  /** The monotonic envelope version, owned by the store. */
  readonly version: number
  /** Compilation instant; defaults to now. */
  readonly compiledAt?: string
  /** The signing key identity on the envelope. */
  readonly kid: string
  /** The managed whitelist, seeded from the bootstrap file once. */
  readonly deploymentConfig: ManagedDeploymentConfig
  /** A compiled `ConfigBundle` or its `config` map; `undefined` publishes an `absent` section. */
  readonly accessPolicy?: Readonly<Record<string, unknown>> | undefined
  /** A `BudgetSnapshot` or its `{snapshot, signature}` wrapper. */
  readonly budget?: Readonly<Record<string, unknown>> | undefined
  /** A `RegistryBundle` document (inner Ed25519 signature is stripped). */
  readonly modelRegistry?: Readonly<Record<string, unknown>> | undefined
  /** The reported catalog snapshot; missing or empty rate card publishes `absent`. */
  readonly priceCatalog?: CatalogSnapshotLike | undefined
  /**
   * The previously accepted bundle. A compiler whose content digest equals the
   * matching previous section emits `unchanged` (no document) instead of
   * `present`, so the data plane resolves it from its LKG.
   */
  readonly previous?: GatewayConfigBundle | undefined
  /**
   * Artifact interlock references recorded on the envelope. When omitted,
   * stable references are derived from the guardrail and registry inputs.
   */
  readonly artifactDependencies?: readonly ArtifactDependency[] | undefined
}

/** One resolved artifact reference, used by validation and re-checked at activation. */
export interface ArtifactResolution {
  /** The artifact kind, matching the dependency. */
  readonly kind: string
  /** The artifact id, matching the dependency. */
  readonly id: string
  /** Whether the reference still resolves. */
  readonly resolved: boolean
  /** The digest that resolved, when available. */
  readonly digest?: string
  /** A named reason when it does not resolve. */
  readonly reason?: string
}

/** Why a document would be refused or degraded. */
export interface BundleDiagnostic {
  /** A stable code; see {@link BUNDLE_DIAGNOSTIC_CODES}. */
  readonly code: string
  /** Errors refuse the document; warnings are shown but do not block. */
  readonly severity: 'error' | 'warning'
  /** A human-readable, named reason. */
  readonly message: string
  /** The section the diagnostic names, when it is section-specific. */
  readonly section?: BundleSectionKey
}

/** The result of the shared validator, stored verbatim on the version row. */
export interface BundleValidationReport {
  /** True when no error-severity diagnostic was produced. */
  readonly ok: boolean
  /** Every diagnostic, in check order. */
  readonly diagnostics: readonly BundleDiagnostic[]
  /** The artifact resolutions attempted during validation. */
  readonly artifactResolutions: readonly ArtifactResolution[]
  /** When validation ran, ISO-8601. */
  readonly validatedAt: string
}

/**
 * A price freeze check, or a boolean when the caller already knows. The
 * candidate envelope is passed to a callback so a freeze can be scoped to the
 * tenant/version being activated. Zero-argument callbacks
 * remain valid — the extra argument is simply ignored.
 */
export type PriceFrozenCheck = boolean | ((candidate?: GatewayConfigBundle) => boolean | Promise<boolean>)

/** The two digests that decide whether a bundle moves prices. */
export interface PriceRelevantDigests {
  /** The `priceCatalog` section digest. */
  readonly priceCatalog: string | undefined
  /** A content digest of the registry's price-carrying model/provider fields. */
  readonly modelRegistry: string | undefined
}

/**
 * Price-relevant digests of one bundle. A section without a document
 * (`absent`/`unchanged`) contributes its own section digest, so a transition
 * from an omitted section to a priced one is treated conservatively.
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

/** Keys on a registry model/provider that carry price authority. */
const PRICE_FIELD_KEY = /^(?:price|pricing|priceSource|rate|rates|rateCard|cost|costs)$/i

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
    return entries.map(entry => ({
      id: isPlainObject(entry) ? entry['id'] : undefined,
      ...(priceFieldsOf(entry) === undefined ? {} : { price: priceFieldsOf(entry) }),
    }))
  }
  return `sha256:${canonicalHash({ models: project(document['models']), providers: project(document['providers']) })}`
}

// ── The restart-stable content digest (dev auto-sign) ───────────────────────

/**
 * The effective-content digest of one section (`sha256:` + canonical hash).
 *
 * Envelope timing moves on every restart — the revocation epoch on the access
 * policy, `compiledAt` on the budget snapshot and `fetchedAt` on the reported
 * rate card — so a raw section digest would mint a new version each restart.
 * Those three stamps are stripped before hashing; any real key, budget, price or
 * registry change still changes the digest. A section without a document
 * (`absent`/`unchanged`) contributes its own digest, so a named degradation is
 * compared as itself rather than as "no content".
 * @param key - the section being compared.
 * @param section - the compiled section.
 * @returns `sha256:<hex>` of the stable content, or the section's own digest.
 */
export function stableSectionDigest(key: BundleSectionKey, section: BundleSection | undefined): string {
  if (section?.status !== 'present' || section.document === undefined) return section?.digest ?? ''
  const document = JSON.parse(JSON.stringify(section.document)) as Record<string, unknown>
  if (key === 'accessPolicy' && typeof document['revocations'] === 'object' && document['revocations'] !== null) {
    delete (document['revocations'] as Record<string, unknown>)['epoch']
  }
  if (key === 'budget') delete document['compiledAt']
  if (key === 'priceCatalog') delete document['fetchedAt']
  return `sha256:${canonicalHash(document)}`
}

/**
 * Whether two envelopes carry the same effective content.
 *
 * A dev restart compares the active version with the freshly compiled candidate
 * section by section; an unchanged bundle reuses the active version instead of
 * filling `config history` with identical rows. No active version always means
 * "changed". This is the one `has the bundle changed?` rule.
 * @param active - the active envelope, when one exists.
 * @param candidate - the freshly compiled envelope.
 * @returns true when every section's {@link stableSectionDigest} matches.
 */
export function bundleContentUnchanged(
  active: GatewayConfigBundle | undefined,
  candidate: GatewayConfigBundle,
): boolean {
  if (active === undefined) return false
  return GATEWAY_BUNDLE_SECTION_KEYS.every(
    key => stableSectionDigest(key, active.sections[key]) === stableSectionDigest(key, candidate.sections[key]),
  )
}

/** Inputs to {@link validateBundleDocument} that cannot come from the document itself. */
export interface BundleValidationContext {
  /** Resolve an artifact reference against current control-plane state. */
  readonly resolveArtifact?: (
    dependency: ArtifactDependency,
  ) => ArtifactResolution | undefined | Promise<ArtifactResolution | undefined>
  /** Whether price writes are frozen; hard error when the bundle would move prices. */
  readonly priceFrozen?: PriceFrozenCheck
  /** The active bundle, used to decide whether a price section would move a rate card. */
  readonly active?: GatewayConfigBundle
  /** Clock for freshness warnings; defaults to the wall clock. */
  readonly now?: () => Date
  /** Maximum acceptable catalog age in ms; defaults to 24 hours. */
  readonly maxCatalogAgeMs?: number
  /** Override the required sections; defaults to all except `priceCatalog`. */
  readonly requiredSections?: readonly BundleSectionKey[]
}

/** Stable diagnostic codes, so API responses and tests do not string-match prose. */
export const BUNDLE_DIAGNOSTIC_CODES = {
  INVALID_SHAPE: 'invalid_shape',
  UNSUPPORTED_FORMAT: 'unsupported_format',
  SECTION_KEYS: 'section_keys',
  INVALID_SECTION: 'invalid_section',
  ABSENT_WITHOUT_REASON: 'absent_without_reason',
  ABSENT_REQUIRED_SECTION: 'absent_required_section',
  SECTION_DIGEST_MISMATCH: 'section_digest_mismatch',
  GENERATION_MISMATCH: 'generation_mismatch',
  SECRET_LITERAL: 'secret_literal',
  ARTIFACT_UNRESOLVED: 'artifact_unresolved',
  PRICE_WRITE_FROZEN: 'price_write_frozen',
  PRICE_CATALOG_STALE: 'price_catalog_stale',
} as const

/** Default freshness bound for a reported rate card (24 hours). */
export const DEFAULT_MAX_CATALOG_AGE_MS = 24 * 60 * 60 * 1000

// ── Shared helpers ──────────────────────────────────────────────────────────

/** Whether a value is a plain object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Signature metadata keys that never belong in a section document (hard cut). */
const INNER_SIGNATURE_KEYS = new Set(['signature', 'signatures', 'sig', 'hmac', 'hmacSignature'])

/** Strip an inner signature recursively, leaving every other field intact. */
function stripInnerSignatures(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(entry => stripInnerSignatures(entry))
  if (!isPlainObject(value)) return value
  const clean: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (INNER_SIGNATURE_KEYS.has(key)) continue
    clean[key] = stripInnerSignatures(child)
  }
  return clean
}

/** Build a section with a digest that covers every field except the digest. */
function sectionOf(
  status: BundleSectionStatus,
  applyClass: ApplyClass,
  fields: { readonly document?: unknown; readonly reason?: string; readonly legacyVersion?: number } = {},
): BundleSection {
  const rest = { status, applyClass, ...fields }
  return { ...rest, digest: sectionDigest(rest) }
}

/** An explicit, named degradation — never a silent fallback. */
function absentSection(reason: string, applyClass: ApplyClass): BundleSection {
  return sectionOf('absent', applyClass, { reason })
}

/**
 * Replace a freshly compiled `present` section with an `unchanged` marker when
 * its content digest equals the last accepted section's digest. The marker
 * keeps `applyClass` and `legacyVersion` but drops the document; the data plane
 * resolves the document from its prior accepted version. `absent` is never
 * converted — it is a named degradation, not a reuse.
 */
function reuseIfUnchanged(
  candidate: BundleSection,
  previous: BundleSection | undefined,
  applyClass: ApplyClass,
  fields: { readonly legacyVersion?: number } = {},
): BundleSection {
  if (previous?.status !== 'present' || previous.digest !== candidate.digest) return candidate
  return sectionOf('unchanged', applyClass, fields)
}

/** A source may be a signed wrapper (`{snapshot, signature}` / `ConfigBundle`); unwrap it. */
function unwrapSigned(source: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if ('config' in source && isPlainObject(source['config'])) return source['config']
  if ('snapshot' in source && isPlainObject(source['snapshot'])) return source['snapshot']
  return source
}

/** A numeric legacy counter from a source, when it carries one. */
function legacyOf(source: Readonly<Record<string, unknown>>): number | undefined {
  for (const key of ['version', 'generation']) {
    const value = source[key]
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  }
  return undefined
}

// ── The five section compilers ───────────────────────────────

/**
 * Compile the managed deployment whitelist. `guardrail` lives here and only
 * here; the legacy `config['guardrail']` reader is gone.
 */
export function compileDeploymentConfigSection(
  config: ManagedDeploymentConfig,
  previous?: BundleSection | undefined,
): BundleSection {
  const document: Record<string, unknown> = {}
  for (const key of MANAGED_DEPLOYMENT_KEYS) {
    const value: unknown = config[key]
    if (value !== undefined) document[key] = value
  }
  const applyClass = BUNDLE_SECTION_APPLY_CLASS['deploymentConfig']
  return reuseIfUnchanged(sectionOf('present', applyClass, { document }), previous, applyClass)
}

/** Compile the access-policy config map; strip its inner HMAC and its guardrail copy. */
export function compileAccessPolicySection(
  source: Readonly<Record<string, unknown>> | undefined,
  previous?: BundleSection | undefined,
): BundleSection {
  const applyClass = BUNDLE_SECTION_APPLY_CLASS['accessPolicy']
  if (source === undefined) return absentSection('access-policy-unavailable', applyClass)
  const config = stripInnerSignatures(unwrapSigned(source))
  const clean: Record<string, unknown> = {}
  if (isPlainObject(config)) {
    for (const [key, value] of Object.entries(config)) {
      if (key === 'guardrail') continue
      clean[key] = value
    }
  }
  const legacyVersion = legacyOf(source)
  const fields = { ...(legacyVersion === undefined ? {} : { legacyVersion }) }
  return reuseIfUnchanged(sectionOf('present', applyClass, { document: clean, ...fields }), previous, applyClass, fields)
}

/** Compile the budget snapshot; strip its inner HMAC wrapper and signature. */
export function compileBudgetSection(
  source: Readonly<Record<string, unknown>> | undefined,
  previous?: BundleSection | undefined,
): BundleSection {
  const applyClass = BUNDLE_SECTION_APPLY_CLASS['budget']
  if (source === undefined) return absentSection('budget-snapshot-unavailable', applyClass)
  const snapshot = stripInnerSignatures(unwrapSigned(source))
  const legacyVersion = legacyOf(unwrapSigned(source))
  const fields = { ...(legacyVersion === undefined ? {} : { legacyVersion }) }
  return reuseIfUnchanged(sectionOf('present', applyClass, { document: snapshot, ...fields }), previous, applyClass, fields)
}

/** Compile the registry document; strip its inner Ed25519 signature. */
export function compileModelRegistrySection(
  source: Readonly<Record<string, unknown>> | undefined,
  previous?: BundleSection | undefined,
): BundleSection {
  const applyClass = BUNDLE_SECTION_APPLY_CLASS['modelRegistry']
  if (source === undefined) return absentSection('registry-unavailable', applyClass)
  const document = stripInnerSignatures(source)
  const legacyVersion = legacyOf(source)
  const fields = { ...(legacyVersion === undefined ? {} : { legacyVersion }) }
  return reuseIfUnchanged(sectionOf('present', applyClass, { document, ...fields }), previous, applyClass, fields)
}

/** Compile the effective rate card already reported into `catalog_snapshot`. */
export function compilePriceCatalogSection(
  source: CatalogSnapshotLike | undefined,
  previous?: BundleSection | undefined,
): BundleSection {
  const applyClass = BUNDLE_SECTION_APPLY_CLASS['priceCatalog']
  const card = source?.rateCard
  if (source === undefined || card === undefined || card === null) {
    return absentSection('no-catalog-report', applyClass)
  }
  const catalog = source.catalog
  const fetchedAt = catalog?.fetchedAt ?? source.fetchedAt
  // Provenance is carried, not invented: a source that did not report a field
  // leaves it absent rather than claiming a digest or a healthy state.
  const document: Record<string, unknown> = {
    source: catalog?.source ?? source.source ?? 'catalog_snapshot',
    version: card.version,
    validFrom: card.validFrom,
    skus: card.skus,
    ...(card.validTo === undefined ? {} : { validTo: card.validTo }),
    ...(fetchedAt === undefined ? {} : { fetchedAt }),
    ...(catalog?.id === undefined ? {} : { id: catalog.id }),
    ...(catalog?.kind === undefined ? {} : { kind: catalog.kind }),
    ...(catalog?.state === undefined ? {} : { state: catalog.state }),
    ...(catalog?.digest === undefined ? {} : { digest: catalog.digest }),
    ...(catalog?.sha256 === undefined ? {} : { sha256: catalog.sha256 }),
    ...(catalog?.website === undefined ? {} : { website: catalog.website }),
    ...(catalog?.revision === undefined ? {} : { revision: catalog.revision }),
    ...(catalog?.selected === undefined ? {} : { selected: catalog.selected }),
    ...(catalog?.stale === undefined ? {} : { stale: catalog.stale }),
    ...(catalog?.ageSeconds === undefined ? {} : { ageSeconds: catalog.ageSeconds }),
    ...(catalog?.skipped === undefined ? {} : { skipped: catalog.skipped }),
    ...(catalog?.lastError === undefined ? {} : { lastError: catalog.lastError }),
  }
  return reuseIfUnchanged(sectionOf('present', applyClass, { document }), previous, applyClass)
}

// ── Artifact interlock derivation ───────────────────────────────────────────

/**
 * A stable reference to the guardrail policy/rules that produced this bundle.
 * The guardrail package owns `digestOfRules`; a policy-only document is hashed
 * from its normalized form so key order cannot change the dependency.
 */
export function guardrailPackDependency(guardrail: unknown): ArtifactDependency | undefined {
  if (guardrail === undefined || guardrail === null) return undefined
  const source = isPlainObject(guardrail) ? guardrail : { value: guardrail }
  let normalized: unknown
  try {
    normalized = normalizeGuardrailPolicy(source)
  } catch {
    // A hand-authored draft may carry a mode this build does not recognize;
    // hashing the raw document keeps the reference stable (and the shared
    // validator reports the fault) rather than dropping the interlock.
    normalized = source
  }
  const rules = source['rules']
  let rulesDigest: string | undefined
  if (Array.isArray(rules)) {
    try {
      rulesDigest = digestOfRules(rules as readonly GuardrailRule[])
    } catch {
      rulesDigest = undefined
    }
  }
  return {
    kind: 'guardrail-pack',
    id: 'managed-guardrail',
    digest: `sha256:${canonicalHash({ policy: normalized, ...(rulesDigest === undefined ? {} : { rulesDigest }) })}`,
  }
}

/** A stable reference to the registry generation and its content. */
export function registryGenerationDependency(
  source: Readonly<Record<string, unknown>> | undefined,
): ArtifactDependency | undefined {
  if (source === undefined) return undefined
  const generation = legacyOf(source)
  // Generation 0 is the composition root's "no published registry bundle"
  // sentinel. There is no registry artifact to interlock in that case, and the
  // resolver cannot resolve it — so do not emit an unresolvable reference.
  if (generation === undefined || generation <= 0) return undefined
  return {
    kind: 'registry-generation',
    id: `generation:${String(generation)}`,
    digest: `sha256:${canonicalHash(stripInnerSignatures(source))}`,
  }
}

/** Derive interlock references from compiler inputs when the caller supplies none. */
export function deriveArtifactDependencies(ctx: BundleCompileContext): readonly ArtifactDependency[] {
  const dependencies: ArtifactDependency[] = []
  const guardrail = ctx.deploymentConfig['guardrail']
  const guardrailDependency = guardrailPackDependency(guardrail)
  if (guardrailDependency !== undefined) dependencies.push(guardrailDependency)
  const registryDependency = registryGenerationDependency(ctx.modelRegistry)
  if (registryDependency !== undefined) dependencies.push(registryDependency)
  return dependencies
}

/**
 * Compile and sign one coherent envelope from already-resolved inputs.
 * @param ctx - the five section sources and envelope metadata.
 * @param signer - the control-plane Ed25519 signer (owns the private key).
 * @returns the signed `GatewayConfigBundle`.
 */
export function compileGatewayConfigBundle(
  ctx: BundleCompileContext,
  signer: GatewayBundleSigner,
): GatewayConfigBundle {
  const previous = ctx.previous?.sections
  const sections: Record<BundleSectionKey, BundleSection> = {
    deploymentConfig: compileDeploymentConfigSection(ctx.deploymentConfig, previous?.['deploymentConfig']),
    accessPolicy: compileAccessPolicySection(ctx.accessPolicy, previous?.['accessPolicy']),
    budget: compileBudgetSection(ctx.budget, previous?.['budget']),
    modelRegistry: compileModelRegistrySection(ctx.modelRegistry, previous?.['modelRegistry']),
    priceCatalog: compilePriceCatalogSection(ctx.priceCatalog, previous?.['priceCatalog']),
  }
  const input: UnsignedGatewayConfigBundle = {
    formatVersion: GATEWAY_BUNDLE_FORMAT,
    version: ctx.version,
    compiledAt: ctx.compiledAt ?? new Date().toISOString(),
    sections,
    artifactDependencies: ctx.artifactDependencies ?? deriveArtifactDependencies(ctx),
    kid: ctx.kid,
  }
  return compileGatewayBundle(input, signer)
}

// ── The shared validator ─────────────────────────────────────

/** Literal credential patterns that must never appear in a bundle document. */
const SECRET_LITERAL_PATTERNS: readonly RegExp[] = [
  /\bsk-gw-[A-Za-z0-9._-]{8,}/,
  /\bsk-[A-Za-z0-9._-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

/** Keys whose literal string values are secrets; env/file references are allowed. */
const SENSITIVE_KEY = /(?:^|[_-])(?:secret|password|privatekey|apikey|token|credential)$/i
const SAFE_REFERENCE = /^(?:env:|file:|[A-Z][A-Z0-9_]*$)/

/** Collect literal-secret diagnostics from a section document. */
function scanSecrets(section: BundleSectionKey, value: unknown, into: BundleDiagnostic[]): void {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (!isPlainObject(node)) {
      if (typeof node === 'string') {
        for (const pattern of SECRET_LITERAL_PATTERNS) {
          if (pattern.test(node)) {
            into.push({
              code: BUNDLE_DIAGNOSTIC_CODES.SECRET_LITERAL,
              severity: 'error',
              message: `section "${section}" carries a literal credential`,
              section,
            })
            return
          }
        }
      }
      return
    }
    for (const [key, child] of Object.entries(node)) {
      if (SENSITIVE_KEY.test(key) && typeof child === 'string'
        && child.length >= 8 && !SAFE_REFERENCE.test(child)) {
        into.push({
          code: BUNDLE_DIAGNOSTIC_CODES.SECRET_LITERAL,
          severity: 'error',
          message: `section "${section}" carries a literal value for "${key}"`,
          section,
        })
      }
      visit(child)
    }
  }
  visit(value)
}

/**
 * Validate a candidate bundle document against the shared contract.
 *
 * Checks run in the design's order: shape → format → exactly five keys →
 * status/applyClass → recomputed digests → secret scan → artifact resolution
 * → price freeze. Shape and format failures return immediately because later
 * checks cannot be read safely; the rest accumulate so one round trip reports
 * every problem.
 *
 * @param document - the untrusted candidate (compiled, not yet installed).
 * @param context - resolver, freeze state and clock seams.
 * @returns the report to store on the version row.
 */
export async function validateBundleDocument(
  document: unknown,
  context: BundleValidationContext = {},
): Promise<BundleValidationReport> {
  const diagnostics: BundleDiagnostic[] = []
  const artifactResolutions: ArtifactResolution[] = []
  const now = context.now?.() ?? new Date()
  const error = (code: string, message: string, section?: BundleSectionKey): void => {
    diagnostics.push({ code, severity: 'error', message, ...(section === undefined ? {} : { section }) })
  }
  const warning = (code: string, message: string, section?: BundleSectionKey): void => {
    diagnostics.push({ code, severity: 'warning', message, ...(section === undefined ? {} : { section }) })
  }

  if (!isPlainObject(document)) {
    error(BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE, 'the bundle must be a plain object')
    return { ok: false, diagnostics, artifactResolutions, validatedAt: now.toISOString() }
  }
  if (typeof document['formatVersion'] !== 'number'
    || !Number.isSafeInteger(document['version'])
    || typeof document['generation'] !== 'string'
    || typeof document['compiledAt'] !== 'string'
    || typeof document['kid'] !== 'string'
    || typeof document['signature'] !== 'string'
    || !isPlainObject(document['sections'])
    || !Array.isArray(document['artifactDependencies'])) {
    error(BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE, 'the bundle is missing a required field or has the wrong type')
    return { ok: false, diagnostics, artifactResolutions, validatedAt: now.toISOString() }
  }
  if (document['formatVersion'] !== GATEWAY_BUNDLE_FORMAT) {
    error(
      BUNDLE_DIAGNOSTIC_CODES.UNSUPPORTED_FORMAT,
      `the bundle is format ${String(document['formatVersion'])}; this binary reads format ${GATEWAY_BUNDLE_FORMAT}`,
    )
    return { ok: false, diagnostics, artifactResolutions, validatedAt: now.toISOString() }
  }

  const sections = document['sections'] as Record<string, unknown>
  const actualKeys = Object.keys(sections).sort()
  const expectedKeys = [...GATEWAY_BUNDLE_SECTION_KEYS].sort()
  if (actualKeys.length !== expectedKeys.length
    || expectedKeys.some(key => !actualKeys.includes(key))) {
    error(
      BUNDLE_DIAGNOSTIC_CODES.SECTION_KEYS,
      `the bundle must carry exactly five sections: ${expectedKeys.join(', ')}; got ${actualKeys.join(', ')}`,
    )
  }

  const required = context.requiredSections ?? GATEWAY_BUNDLE_SECTION_KEYS.filter(key => key !== 'priceCatalog')
  for (const key of GATEWAY_BUNDLE_SECTION_KEYS) {
    const raw = sections[key]
    if (!isPlainObject(raw)) {
      error(BUNDLE_DIAGNOSTIC_CODES.INVALID_SECTION, `section "${key}" must be an object`, key)
      continue
    }
    const section = raw as unknown as BundleSection
    if (section.status !== 'present' && section.status !== 'absent' && section.status !== 'unchanged') {
      error(BUNDLE_DIAGNOSTIC_CODES.INVALID_SECTION, `section "${key}" has an unknown status`, key)
    }
    if (section.applyClass !== BUNDLE_SECTION_APPLY_CLASS[key]) {
      error(
        BUNDLE_DIAGNOSTIC_CODES.INVALID_SECTION,
        `section "${key}" must have applyClass "${BUNDLE_SECTION_APPLY_CLASS[key]}"`,
        key,
      )
    }
    if (section.status === 'absent' && (typeof section.reason !== 'string' || section.reason.length === 0)) {
      error(BUNDLE_DIAGNOSTIC_CODES.ABSENT_WITHOUT_REASON, `absent section "${key}" needs a reason`, key)
    }
    if (section.status === 'absent' && required.includes(key) && key !== 'priceCatalog') {
      error(BUNDLE_DIAGNOSTIC_CODES.ABSENT_REQUIRED_SECTION, `required section "${key}" may not be absent`, key)
    }
    if (typeof section.digest !== 'string' || section.digest !== sectionDigest(section)) {
      error(BUNDLE_DIAGNOSTIC_CODES.SECTION_DIGEST_MISMATCH, `section "${key}" digest does not match its content`, key)
    }
    if (section.status === 'present' && section.document !== undefined) {
      scanSecrets(key, section.document, diagnostics)
    }
  }

  let generation = ''
  try {
    generation = gatewayBundleGeneration(document as unknown as GatewayConfigBundle)
  } catch (errorValue) {
    error(
      BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE,
      `the bundle cannot be serialized canonically: ${errorValue instanceof Error ? errorValue.message : String(errorValue)}`,
    )
  }
  if (generation !== '' && generation !== document['generation']) {
    error(BUNDLE_DIAGNOSTIC_CODES.GENERATION_MISMATCH, 'the envelope generation does not match its payload')
  }

  const deps = document['artifactDependencies'] as unknown[]
  for (const [index, raw] of deps.entries()) {
    if (!isPlainObject(raw)
      || typeof raw['kind'] !== 'string'
      || typeof raw['id'] !== 'string'
      || typeof raw['digest'] !== 'string') {
      error(BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE, `artifactDependencies[${index}] must carry kind, id and digest`)
      continue
    }
    if (context.resolveArtifact === undefined) continue
    const dependency = raw as unknown as ArtifactDependency
    const resolution = await context.resolveArtifact(dependency)
    if (resolution === undefined || !resolution.resolved) {
      error(
        BUNDLE_DIAGNOSTIC_CODES.ARTIFACT_UNRESOLVED,
        `artifact reference ${dependency.kind}:${dependency.id} no longer resolves${resolution?.reason === undefined ? '' : `: ${resolution.reason}`}`,
      )
    }
    if (resolution !== undefined) artifactResolutions.push(resolution)
  }

  const priceSection = sections['priceCatalog']
  const registrySection = sections['modelRegistry']
  const frozen = typeof context.priceFrozen === 'function'
    ? await context.priceFrozen(document as unknown as GatewayConfigBundle)
    : context.priceFrozen === true
  if (frozen) {
    let before: Partial<PriceRelevantDigests> = {}
    let after: Partial<PriceRelevantDigests> = {}
    try {
      before = priceRelevantDigests(context.active)
      after = priceRelevantDigests(document as unknown as GatewayConfigBundle)
    } catch (errorValue) {
      error(
        BUNDLE_DIAGNOSTIC_CODES.INVALID_SHAPE,
        `price-relevant content cannot be hashed: ${errorValue instanceof Error ? errorValue.message : String(errorValue)}`,
      )
    }
    const priceMoved = isPlainObject(priceSection) && priceSection['status'] === 'present'
      && before.priceCatalog !== after.priceCatalog
    const registryMoved = isPlainObject(registrySection) && registrySection['status'] === 'present'
      && before.modelRegistry !== after.modelRegistry
    if (priceMoved || registryMoved) {
      error(
        BUNDLE_DIAGNOSTIC_CODES.PRICE_WRITE_FROZEN,
        registryMoved && !priceMoved
          ? 'price writes are frozen for this organization; the registry would move model prices'
          : 'price writes are frozen for this organization; the bundle would move the rate card',
        registryMoved && !priceMoved ? 'modelRegistry' : 'priceCatalog',
      )
    }
  }
  if (isPlainObject(priceSection) && priceSection['status'] === 'present') {
    const rawDocument = priceSection['document']
    const fetchedAt = isPlainObject(rawDocument) ? rawDocument['fetchedAt'] : undefined
    if (typeof fetchedAt === 'string') {
      const age = now.getTime() - Date.parse(fetchedAt)
      const maxAge = context.maxCatalogAgeMs ?? DEFAULT_MAX_CATALOG_AGE_MS
      if (Number.isFinite(age) && age > maxAge) {
        warning(
          BUNDLE_DIAGNOSTIC_CODES.PRICE_CATALOG_STALE,
          `the reported rate card is ${Math.round(age / 1000)}s old`,
          'priceCatalog',
        )
      }
    }
  }

  return {
    ok: diagnostics.every(diagnostic => diagnostic.severity !== 'error'),
    diagnostics,
    artifactResolutions,
    validatedAt: now.toISOString(),
  }
}
