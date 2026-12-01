// SPDX-License-Identifier: Apache-2.0
/**
 * The registry bundle (D71).
 *
 * `ModelRegistry.applyBundle` is the validate-then-commit swap, but until now
 * nothing produced or consumed a generation of model descriptors over the
 * wire. This module is both halves: {@link buildRegistryBundle} validates a
 * snapshot and signs it, and {@link RegistryBundleInstaller} verifies a
 * candidate and installs it through `applyBundle`.
 *
 * **The wire shape.** A registry bundle travels *beside* the policy bundle
 * rather than inside its `config`: the policy bundle is keyed by plugin name
 * and versioned by a policy revision, while the registry is a fleet-wide
 * model catalogue with its own revision and its own signing key. Coupling
 * them would make a model edit bump the policy generation (and vice versa),
 * and would give two artifacts one trust root.
 *
 * ```json
 * {
 *   "format": 2,
 *   "alg": "Ed25519",
 *   "generation": 7,
 *   "issuedAt": "2026-11-12T00:00:00.000Z",
 *   "expiresAt": "2026-11-19T00:00:00.000Z",
 *   "kid": "registry-2026",
 *   "providers": [ … ],
 *   "models": [ … ],
 *   "virtualModels": [ … ],
 *   "signature": "base64…"
 * }
 * ```
 *
 * **Format 3 carries the virtual models.** A v3 producer always writes the
 * `virtualModels` list — empty when the generation has none — and signs it with
 * the rest of the payload, so a VM edit cannot travel unsigned. A reader that
 * understands only format 2 refuses a format-3 bundle whole (D87), which is the
 * property the format bump buys: an old data plane would otherwise install the
 * models and silently drop the VMs every key is entitled through.
 *
 * The signature is Ed25519 over the canonical JSON of every field except
 * `signature` (see {@link registryBundlePayload}). The signer and verifier are
 * seams, structurally compatible with the shipped
 * `Ed25519Signer` / `Ed25519Verifier` from `@aifudogs/gateway-audit`, so a
 * caller that still produces the legacy wire form passes its existing key
 * material and no second crypto path is introduced here. The registry package
 * depends only on `gateway-core` and owns no key.
 *
 * **The signing key is retired.** The gateway config
 * bundle envelope is the only distributed signature, so a persisted generation
 * is authoring data: {@link buildRegistryDocument} validates it and records a
 * {@link registryDocumentDigest}, and {@link checkRegistryDocument} refuses a
 * torn or tampered row at startup. The signed wire form below is kept for a
 * consumer that still reads `/admin/registry/stream` and for one-time migration
 * of a legacy row; no new generation is signed.
 *
 * **Validate before signing, and again before committing.** One invalid
 * target — an unknown provider, a duplicate id, a malformed price — rejects
 * the whole generation at the producer, so no consumer ever sees it. The
 * consumer nevertheless re-validates: a bundle signed by an older or buggy
 * producer must fail at the boundary, and `applyBundle`'s all-or-nothing
 * swap means the generation already serving stays intact (the rejection
 * is recorded and observable, never silent).
 *
 * Canonicalisation is local, deliberately: importing
 * `@aifudogs/gateway-plugin` for `canonicalJson` would take the plugin
 * runtime dependency across the package boundary, and the policy bundle's HMAC
 * signing path is not the registry's. The registry therefore uses its own
 * sorted-key recursion with its own strictness — it is NOT the same algorithm
 * as the audit package's stricter serializer, which rejects undefined values,
 * non-plain objects, cycles and non-finite numbers that the registry (like the
 * plugin, cache and budget copies) silently drops or mangles. The bytes this
 * serializer produces are pinned byte-for-byte in
 * `cache/tests/canonical-conformance.spec.ts` alongside the other four
 * serializers, and every intentional divergence is pinned there too.
 */

import { createHash } from 'node:crypto'
import type {
  ModelCachePolicy,
  ModelDescriptor,
  ModelPricing,
  ModelProvider,
  ModelRegistry,
  VirtualModel,
} from './index.ts'
import { modelNotesProblem, validateVirtualModels } from './index.ts'
import { priceAuthorityOf } from './price-authority.ts'
import { isRegistryCurrency, pricingFormProblem, ratesOf } from './pricing.ts'

/**
 * The registry bundle format this module reads and writes.
 *
 * Bumped from 2 to 3 when the signed payload's `groups` became
 * `virtualModels`. A reader accepts only the format
 * it declares: a format-2 reader cannot tell "no VMs" from "omitted", and a
 * format-3 reader would mis-read the v2 `groups` field as absent and keep
 * serving models whose keys resolve to nothing. Both are refused whole rather
 * than mis-read (D87).
 */
export const REGISTRY_BUNDLE_FORMAT = 3

/** The only signature algorithm a registry bundle may declare. */
export const REGISTRY_BUNDLE_ALG = 'Ed25519'

/** The capabilities a descriptor may declare. */
const CAPABILITIES: readonly string[] = [
  'chat', 'embedding', 'vision', 'tools', 'reasoning',
  'rerank', 'image', 'audio', 'video', 'moderation',
]

/** The health states a target may declare. */
const HEALTH_STATES: readonly string[] = ['healthy', 'degraded', 'unknown', 'unhealthy']

/** The wire families a model's cache block may name. */
const CACHE_STYLES: readonly string[] = ['anthropic', 'openai', 'none']

/**
 * Why a model's `cache` block is invalid, or `undefined`.
 *
 * Kept beside {@link descriptorProblem} rather than in the CLI's registry
 * reader: a signed bundle and a YAML file must reject the same block, or a
 * model that validates on disk fails to install (or the reverse).
 * @param cache - the declared block.
 * @returns the problem, without the model id.
 */
export function cachePolicyProblem(cache: ModelCachePolicy): string | undefined {
  if (typeof cache !== 'object' || cache === null || Array.isArray(cache)) {
    return 'needs a "cache" mapping'
  }
  for (const [key, value] of Object.entries(cache)) {
    if (key === 'minPrefixTokens') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        return 'has an invalid "cache.minPrefixTokens"'
      }
      continue
    }
    if (key === 'increment') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        return 'has an invalid "cache.increment"'
      }
      continue
    }
    if (key === 'style') {
      if (!CACHE_STYLES.includes(String(value))) {
        return `has the unknown "cache.style" "${String(value)}"`
      }
      continue
    }
    return `has the unknown cache field "${key}"`
  }
  return undefined
}

/** The wire protocols a provider may declare. */
const PROTOCOLS: readonly string[] = ['openai']

/**
 * The snapshot a producer signs.
 *
 * A `RegistrySnapshot` names the generation and the models; the producers a
 * target may name are a second list on the registry, so the source spells
 * both out explicitly.
 */
export interface RegistryBundleSource {
  /** The monotonic generation; a bundle must be newer than the installed one. */
  readonly generation: number
  /** The endpoints and credential references the targets may name. */
  readonly providers: readonly ModelProvider[]
  /** The logical models, each with its ordered targets. */
  readonly models: readonly ModelDescriptor[]
  /**
   * The virtual models the generation declares.
   *
   * Optional on input; an omitted list means **no virtual models**, exactly as
   * `ModelRegistry.applyBundle` reads its `options.virtualModels`. The signed
   * payload always carries the field, so a consumer reads one shape and an
   * omitted list is an explicit empty list rather than an ambiguous one.
   */
  readonly virtualModels?: readonly VirtualModel[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly VirtualModel[]
}

/** A bundle before it is signed. */
export interface UnsignedRegistryBundle extends RegistryBundleSource {
  /** The wire format version. */
  readonly format: typeof REGISTRY_BUNDLE_FORMAT
  /** The signature algorithm. */
  readonly alg: typeof REGISTRY_BUNDLE_ALG
  /** When the bundle was issued (ISO 8601). */
  readonly issuedAt: string
  /** When it stops being valid (ISO 8601); absent means no expiry. */
  readonly expiresAt?: string
  /** The key identity the verifier selects. */
  readonly kid: string
  /**
   * The virtual models, signed with the rest of the generation.
   *
   * Always present on a format-3 bundle; the field replaced format 2's
   * `groups`, whose readers are refused. The installer forwards it to
   * `applyBundle` verbatim, so a signed generation can never silently clear
   * the virtual models.
   */
  readonly virtualModels: readonly VirtualModel[]
}

/** A signed registry bundle: the artifact that crosses the boundary. */
export interface RegistryBundle extends UnsignedRegistryBundle {
  /** The base64 Ed25519 signature over {@link registryBundlePayload}. */
  readonly signature: string
}

/**
 * A registry bundle document carried inside a gateway config bundle.
 *
 * The control plane strips the inner Ed25519 signature because the enclosing
 * envelope is already signed; the document keeps the generation, providers,
 * models and virtual models that `ModelRegistry.applyBundle` consumes.
 *
 * The registry signing key is gone: a persisted
 * generation is **unsigned authoring data** and carries a content digest
 * instead. `signature` stays optional so a legacy signed row still parses and
 * can be migrated once by {@link checkRegistryDocument}.
 */
export type RegistryBundleDocument = Omit<RegistryBundle, 'signature'> & {
  /** A legacy inner signature; absent (or empty) on an unsigned generation. */
  readonly signature?: string
  /**
   * The sha-256 of {@link registryBundlePayload}, hex encoded.
   *
   * The only integrity claim an unsigned row can make: a tampered row no
   * longer matches its digest and is refused at startup rather than becoming
   * the bundle's `modelRegistry` section.
   */
  readonly contentDigest?: string
}

/** Something that can sign a canonical payload. */
export interface RegistryBundleSigner {
  /**
   * Sign a canonical payload.
   * @param canonical - the canonical JSON.
   * @returns the signature (base64 for Ed25519).
   */
  sign(canonical: string): string
  /** The key identity, when the signer knows it. */
  readonly kid?: string
}

/** Something that can verify a signature with a trusted key. */
export interface RegistryBundleVerifier {
  /**
   * Verify a signature.
   * @param canonical - the canonical JSON.
   * @param signature - the base64 signature.
   * @param kid - the key identity the bundle names; a mismatch is a refusal.
   * @returns whether the signature holds under that key.
   */
  verify(canonical: string, signature: string, kid?: string): boolean
}

/** Why a candidate bundle was refused at the consumer boundary. */
export type RegistryBundleRejectionCode =
  | 'malformed'
  | 'tampered'
  | 'expired'
  | 'downgrade'
  | 'invalid'

/** A refusal, with the reason a status surface can show. */
export interface RegistryBundleRejection {
  /** The class of refusal. */
  readonly code: RegistryBundleRejectionCode
  /** The human-readable reason. */
  readonly reason: string
}

/** The outcome of installing one candidate. */
export interface RegistryBundleInstallResult {
  /** Whether this candidate became the serving generation. */
  readonly applied: boolean
  /** The generation now serving, when one is. */
  readonly generation?: number
  /** Why the candidate was refused, when it was. */
  readonly rejection?: RegistryBundleRejection
  /** A note for a non-rejecting no-op (a generation already installed). */
  readonly reason?: string
}

/** What a `/readyz` or console surface can render. */
export interface RegistryBundleStatus {
  /** The generation installed from a bundle, when one was. */
  readonly installedGeneration?: number
  /** The registry's own generation id (`gen-N`). */
  readonly registryGeneration: string
  /** The last refusal, when the most recent candidate was refused. */
  readonly lastRejection?: RegistryBundleRejection
  /** The number of providers in the serving generation. */
  readonly providers: number
  /** The number of models in the serving generation. */
  readonly models: number
}

/** Raised by the producer when a snapshot cannot be signed. */
export class RegistryBundleError extends Error {
  /** The class of failure. */
  readonly code: RegistryBundleRejectionCode
  /** Why the snapshot was refused. */
  readonly reason: string

  constructor(code: RegistryBundleRejectionCode, reason: string) {
    super(`the registry bundle was rejected (${code}): ${reason}`)
    this.name = 'RegistryBundleError'
    this.code = code
    this.reason = reason
  }
}

/**
 * Serialize a value deterministically.
 *
 * Object keys are sorted recursively and `undefined` members are omitted, so
 * a producer and a consumer that parsed the same bytes canonicalise to the
 * same payload.
 * @param value - the value.
 * @returns the canonical JSON.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
  return `{${entries.join(',')}}`
}

/**
 * The canonical payload a registry-bundle signature covers.
 *
 * Every field except `signature` is included, including `kid` and `alg`, so a
 * substituted key identity breaks the signature instead of selecting a
 * different verifier for the same bytes.
 * @param bundle - the signed or unsigned bundle.
 * @returns the canonical JSON.
 */
export function registryBundlePayload(bundle: RegistryBundle | UnsignedRegistryBundle): string {
  return canonicalJson({
    format: bundle.format,
    alg: bundle.alg,
    generation: bundle.generation,
    issuedAt: bundle.issuedAt,
    ...(bundle.expiresAt !== undefined ? { expiresAt: bundle.expiresAt } : {}),
    kid: bundle.kid,
    providers: bundle.providers,
    models: bundle.models,
    virtualModels: bundle.virtualModels,
  })
}

/** Whether a value parses as an instant. */
function isInstant(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

/**
 * Whether a wire value has the envelope's shape.
 *
 * Shape only: the signature, the expiry and the generation ordering are the
 * next checks. A malformed envelope never reaches canonicalisation.
 * @param value - the parsed value.
 * @returns whether it is a registry bundle envelope.
 */
export function isRegistryBundle(value: unknown): value is RegistryBundle {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const bundle = value as Record<string, unknown>
  if (bundle['format'] !== REGISTRY_BUNDLE_FORMAT) return false
  if (bundle['alg'] !== REGISTRY_BUNDLE_ALG) return false
  const generation = bundle['generation']
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) return false
  if (!isInstant(bundle['issuedAt'])) return false
  if (bundle['expiresAt'] !== undefined && !isInstant(bundle['expiresAt'])) return false
  if (typeof bundle['kid'] !== 'string' || bundle['kid'].length === 0) return false
  if (!Array.isArray(bundle['providers']) || !Array.isArray(bundle['models'])) return false
  if (!Array.isArray(bundle['virtualModels'])) return false
  if (typeof bundle['signature'] !== 'string' || bundle['signature'].length === 0) return false
  return true
}

/**
 * Whether a wire value has the shape of a registry bundle document whose
 * inner signature was stripped. Unlike {@link isRegistryBundle}, no signature
 * is required — the enclosing gateway config bundle carries the trust root —
 * but the generation and the three lists are still checked before validation.
 * @param value - the parsed section document.
 * @returns whether it is a usable document.
 */
export function isRegistryBundleDocument(value: unknown): value is RegistryBundleDocument {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const document = value as Record<string, unknown>
  if (document['format'] !== undefined && document['format'] !== REGISTRY_BUNDLE_FORMAT) return false
  if (document['alg'] !== undefined && document['alg'] !== REGISTRY_BUNDLE_ALG) return false
  const generation = document['generation']
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) return false
  if (document['issuedAt'] !== undefined && !isInstant(document['issuedAt'])) return false
  if (document['expiresAt'] !== undefined && !isInstant(document['expiresAt'])) return false
  if (document['kid'] !== undefined
    && (typeof document['kid'] !== 'string' || document['kid'].length === 0)) return false
  if (!Array.isArray(document['providers']) || !Array.isArray(document['models'])
    || !Array.isArray(document['virtualModels'])) return false
  if (document['signature'] !== undefined && typeof document['signature'] !== 'string') return false
  if (document['contentDigest'] !== undefined
    && (typeof document['contentDigest'] !== 'string' || document['contentDigest'].length === 0)) return false
  return true
}

/** The options verification is performed with. */
export interface VerifyRegistryBundleOptions {
  /** The clock expiry is evaluated at; defaults to now. */
  readonly now?: () => Date
}

/** The result of verifying a candidate. */
export type RegistryBundleCheck =
  | { readonly ok: true; readonly bundle: RegistryBundle }
  | { readonly ok: false; readonly code: RegistryBundleRejectionCode; readonly reason: string }

/**
 * Verify the envelope, the signature, and the expiry.
 *
 * Downgrade ordering is not a property of the bundle alone — it needs the
 * installed generation — so {@link RegistryBundleInstaller} applies it after
 * this check.
 * @param value - the parsed candidate.
 * @param verifier - the trusted verifier.
 * @param options - the clock.
 * @returns the verified bundle, or the reason it was refused.
 */
export function verifyRegistryBundle(
  value: unknown,
  verifier: RegistryBundleVerifier,
  options: VerifyRegistryBundleOptions = {},
): RegistryBundleCheck {
  if (!isRegistryBundle(value)) {
    return { ok: false, code: 'malformed', reason: 'the candidate is not a registry bundle envelope' }
  }
  let valid = false
  try {
    valid = verifier.verify(registryBundlePayload(value), value.signature, value.kid)
  } catch {
    // A signature that cannot even be decoded is a failed verification.
    valid = false
  }
  if (!valid) {
    return {
      ok: false,
      code: 'tampered',
      reason: `the signature does not verify under the key "${value.kid}"`,
    }
  }
  if (value.expiresAt !== undefined) {
    const at = (options.now ?? (() => new Date()))()
    if (at >= new Date(value.expiresAt)) {
      return { ok: false, code: 'expired', reason: `the bundle expired at ${value.expiresAt}` }
    }
  }
  return { ok: true, bundle: value }
}

/**
 * Sign an already-built envelope without validating it.
 *
 * This is the low-level seal {@link buildRegistryBundle} uses; a producer
 * should call the builder so a malformed generation is refused before it is
 * signed. It is exported for a control plane that compiles the envelope in
 * another process and for tests that must prove the consumer refuses a signed
 * but invalid generation.
 * @param unsigned - the envelope.
 * @param signer - the signer.
 * @returns the signed bundle.
 */
export function signRegistryBundle(
  unsigned: UnsignedRegistryBundle,
  signer: RegistryBundleSigner,
): RegistryBundle {
  return { ...unsigned, signature: signer.sign(registryBundlePayload(unsigned)) }
}

/** Whether a value is a finite, non-negative number. */
function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** The fields a pricing block may carry. */
const PRICE_FIELDS = [
  'cacheReadPer1k',
  'cacheWritePer1k',
  'cacheWrite5mPer1k',
  'cacheWrite30mPer1k',
  'cacheWrite1hPer1k',
  'cacheWrite12hPer1k',
  'reasoningPer1k',
] as const

/** Whether a pricing block is well-formed for the model's price source. */
function pricingProblem(model: ModelDescriptor): string | undefined {
  // A descriptor that carries a manual price but no explicit source keeps the
  // pre-D-BILL behaviour: try the catalog, then that price.
  const source = priceAuthorityOf(model)
  if (source !== 'catalog' && source !== 'registry' && source !== 'auto') {
    return `the model "${model.id}" has the unknown priceSource "${String(source)}"`
  }
  const pricing: ModelPricing | undefined = model.pricing
  if (source === 'registry' && pricing === undefined) {
    return `the model "${model.id}" selects the registry price source but has no pricing block`
  }
  if (source === 'catalog' && pricing !== undefined) {
    return `the model "${model.id}" selects the catalog price source and must not carry a shadow pricing block`
  }
  if (pricing === undefined) return undefined
  // Two forms, never mixed: the diagnostic names both, the way the
  // virtualModels/groups conflict does. Form B's rates are checked here in
  // their own field names before they are normalized for the shared checks.
  const formProblem = pricingFormProblem(pricing, `the model "${model.id}" pricing`)
  if (formProblem !== undefined) return formProblem
  for (const field of ['currency', 'billingCurrency'] as const) {
    const value = pricing[field]
    if (value !== undefined && !isRegistryCurrency(value)) {
      return `the model "${model.id}" has an invalid "pricing.${field}"; expected "USD" or "CNY"`
    }
  }
  const rates = ratesOf(pricing)
  const hasInput = rates.inputPer1k !== undefined
  const hasOutput = rates.outputPer1k !== undefined
  if (hasInput !== hasOutput) {
    return `the model "${model.id}" needs pricing.inputPer1k and pricing.outputPer1k together`
  }
  if (hasInput && hasOutput && (!isRate(rates.inputPer1k) || !isRate(rates.outputPer1k))) {
    return `the model "${model.id}" needs pricing.inputPer1k and pricing.outputPer1k`
  }
  // A currency-only block is a valid, unpriced label: no rate table is built.
  if (!hasInput && pricing.currency === undefined) {
    return `the model "${model.id}" needs pricing.inputPer1k and pricing.outputPer1k, or a currency-only pricing block`
  }
  for (const field of PRICE_FIELDS) {
    const value = rates[field]
    if (value !== undefined && !isRate(value)) {
      return `the model "${model.id}" has an invalid "pricing.${field}"`
    }
  }
  for (const [index, tier] of (rates.tiers ?? []).entries()) {
    if (!isRate(tier.fromInputTokens) || !isRate(tier.inputPer1k) || !isRate(tier.outputPer1k)) {
      return `the model "${model.id}" has an invalid pricing.tiers[${index}] rate`
    }
    for (const field of PRICE_FIELDS) {
      const value = tier[field]
      if (value !== undefined && !isRate(value)) {
        return `the model "${model.id}" has an invalid pricing.tiers[${index}].${field}`
      }
    }
  }
  return undefined
}

/**
 * Validate one descriptor, as `ModelRegistry.applyBundle` will see it.
 *
 * Provider references are checked by {@link validateRegistryBundleSource} and
 * by the registry's own swap, which holds the provider map; this check is
 * descriptor-only.
 * @param model - the descriptor.
 * @returns why it is invalid, or `undefined` when it is valid.
 */
function descriptorProblem(model: ModelDescriptor): string | undefined {
  if (typeof model.id !== 'string' || model.id.length === 0) {
    return 'a model needs a non-empty "id"'
  }
  if (typeof model.canonicalId === 'string' && model.canonicalId.length === 0) {
    return `the model "${model.id}" has an empty "canonicalId"`
  }
  if (!Array.isArray(model.capabilities) || model.capabilities.length === 0) {
    return `the model "${model.id}" needs at least one capability`
  }
  for (const capability of model.capabilities) {
    if (!CAPABILITIES.includes(capability)) {
      return `the model "${model.id}" declares the unknown capability "${String(capability)}"`
    }
  }
  if (!Array.isArray(model.targets) || model.targets.length === 0) {
    return `the model "${model.id}" needs at least one target`
  }
  for (const [index, target] of model.targets.entries()) {
    if (typeof target.provider !== 'string' || target.provider.length === 0) {
      return `the model "${model.id}" needs targets[${index}].provider`
    }
    if (target.weight !== undefined && !isRate(target.weight)) {
      return `the model "${model.id}" has an invalid targets[${index}].weight`
    }
    if (target.health !== undefined && !HEALTH_STATES.includes(target.health.state)) {
      return `the model "${model.id}" has the unknown health state "${String(target.health.state)}"`
    }
  }
  if (model.latencyMs !== undefined && !isRate(model.latencyMs)) {
    return `the model "${model.id}" has an invalid "latencyMs"`
  }
  const notesProblem = modelNotesProblem(model.notes)
  if (notesProblem !== undefined) return `the model "${model.id}" ${notesProblem}`
  if (model.cache !== undefined) {
    const problem = cachePolicyProblem(model.cache)
    if (problem !== undefined) return `the model "${model.id}" ${problem}`
  }
  return pricingProblem(model)
}

/**
 * Validate a snapshot before it is signed.
 *
 * One problem rejects the whole generation: a registry is one artifact, and a
 * half-installed one is a gateway whose `/v1/models` and route disagree. The
 * virtual models are checked through {@link validateVirtualModels}, the same
 * validator `applyBundle` runs before its swap, so a producer and a consumer
 * cannot disagree about what a legal VM is.
 * @param source - the snapshot.
 * @param validate - an extra descriptor validator, run last.
 * @returns why the snapshot is invalid, or `undefined` when it is valid.
 */
export function validateRegistryBundleSource(
  source: RegistryBundleSource,
  validate?: (model: ModelDescriptor) => string | undefined,
): string | undefined {
  if (typeof source.generation !== 'number' || !Number.isInteger(source.generation) || source.generation < 0) {
    return 'the bundle needs a non-negative integer "generation"'
  }
  if (!Array.isArray(source.providers)) return 'the bundle needs a "providers" list'
  if (!Array.isArray(source.models)) return 'the bundle needs a "models" list'

  const providerIds = new Set<string>()
  for (const provider of source.providers) {
    if (typeof provider.id !== 'string' || provider.id.length === 0) {
      return 'a provider needs a non-empty "id"'
    }
    if (providerIds.has(provider.id)) return `the provider "${provider.id}" is declared twice`
    if (!PROTOCOLS.includes(provider.protocol)) {
      return `the provider "${provider.id}" declares the unknown protocol "${String(provider.protocol)}"`
    }
    providerIds.add(provider.id)
  }

  const modelIds = new Set<string>()
  for (const model of source.models) {
    const problem = descriptorProblem(model)
    if (problem !== undefined) return problem
    if (modelIds.has(model.id)) return `the model "${model.id}" is declared twice`
    modelIds.add(model.id)
    for (const target of model.targets) {
      if (!providerIds.has(target.provider)) {
        return `the model "${model.id}" names the unknown provider "${target.provider}"`
      }
    }
    const extra = validate?.(model)
    if (extra !== undefined) return extra
  }
  if (modelIds.size === 0) return 'the bundle needs at least one model'
  const virtualModels = source.virtualModels ?? source.groups ?? []
  if (!Array.isArray(virtualModels)) return 'the bundle\'s "virtualModels" must be a list'
  const virtualModelProblem = validateVirtualModels(virtualModels, source.models, source.providers)
  if (virtualModelProblem !== undefined) {
    return `the virtual model "${virtualModelProblem.virtualModel}" was rejected: ${virtualModelProblem.reason}`
  }
  return undefined
}

/** The options a production build is made with. */
export interface BuildRegistryBundleOptions {
  /** The issue instant; defaults to now. */
  readonly issuedAt?: string
  /** The expiry instant; must be after `issuedAt` when supplied. */
  readonly expiresAt?: string
  /** The key identity; defaults to the signer's `kid`, then `"registry"`. */
  readonly kid?: string
  /** An extra descriptor validator, run before signing. */
  readonly validate?: (model: ModelDescriptor) => string | undefined
}

/**
 * Validate a snapshot and sign it.
 *
 * Validation completes before the signer is called, so an invalid generation
 * has no signature to distribute.
 * @param source - the generation to publish.
 * @param signer - the signer (an `Ed25519Signer` is structurally compatible).
 * @param options - issue time, expiry, key identity, extra validation.
 * @returns the signed bundle.
 * @throws {RegistryBundleError} when the snapshot is invalid.
 */
export function buildRegistryBundle(
  source: RegistryBundleSource,
  signer: RegistryBundleSigner,
  options: BuildRegistryBundleOptions = {},
): RegistryBundle {
  const unsigned = registryEnvelope(source, options, options.kid ?? signer.kid ?? 'registry')
  return signRegistryBundle(unsigned, signer)
}

/**
 * Validate a snapshot and build the envelope every producer shares.
 *
 * Validation completes before any key or digest is applied, so an invalid
 * generation never becomes an artifact a consumer could install.
 * @param source - the generation to publish.
 * @param options - issue time, expiry, extra validation.
 * @param kid - the key identity the envelope carries.
 * @returns the unsigned envelope.
 */
function registryEnvelope(
  source: RegistryBundleSource,
  options: BuildRegistryBundleOptions,
  kid: string,
): UnsignedRegistryBundle {
  const problem = validateRegistryBundleSource(source, options.validate)
  if (problem !== undefined) throw new RegistryBundleError('invalid', problem)

  const issuedAt = options.issuedAt ?? new Date().toISOString()
  if (!isInstant(issuedAt)) throw new RegistryBundleError('invalid', `the issuedAt "${issuedAt}" is not an instant`)
  if (options.expiresAt !== undefined) {
    if (!isInstant(options.expiresAt)) {
      throw new RegistryBundleError('invalid', `the expiresAt "${options.expiresAt}" is not an instant`)
    }
    if (Date.parse(options.expiresAt) <= Date.parse(issuedAt)) {
      throw new RegistryBundleError('invalid', 'the expiresAt must be after the issuedAt')
    }
  }
  if (kid.length === 0) throw new RegistryBundleError('invalid', 'the bundle needs a non-empty "kid"')

  return {
    format: REGISTRY_BUNDLE_FORMAT,
    alg: REGISTRY_BUNDLE_ALG,
    generation: source.generation,
    issuedAt,
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
    kid,
    providers: [...source.providers],
    models: [...source.models],
    virtualModels: [...(source.virtualModels ?? source.groups ?? [])],
  }
}

/**
 * Build an **unsigned** registry document.
 *
 * The bundle envelope is the only distributed signature, so the control plane
 * persists authoring data with no inner key: validation happens here, the
 * document carries an empty signature and a content digest, and the digest is
 * what startup checks before the generation can become a bundle section.
 * @param source - the generation to persist.
 * @param options - issue time, expiry, key identity, extra validation.
 * @returns the unsigned document, digest included.
 * @throws {RegistryBundleError} when the snapshot is invalid.
 */
export function buildRegistryDocument(
  source: RegistryBundleSource,
  options: BuildRegistryBundleOptions = {},
): RegistryBundleDocument {
  const envelope = registryEnvelope(source, options, options.kid ?? 'registry')
  return {
    ...envelope,
    signature: '',
    contentDigest: registryDocumentDigest(envelope),
  }
}

/**
 * The content digest of a registry document.
 *
 * Covers every envelope field except `signature` and `contentDigest` (both are
 * excluded by {@link registryBundlePayload}), so a re-issued envelope with the
 * same generation and lists has the same digest.
 * @param document - a signed or unsigned document.
 * @returns the sha-256, hex encoded.
 */
export function registryDocumentDigest(
  document: RegistryBundleDocument | RegistryBundle | UnsignedRegistryBundle,
): string {
  return createHash('sha256').update(registryBundlePayload(document)).digest('hex')
}

/** The options a persisted document is checked with. */
export interface CheckRegistryDocumentOptions {
  /**
   * The generation the enclosing row claims.
   *
   * A row whose payload says a different generation is torn, not merely stale:
   * the row is the conflict authority and the document must agree with it.
   */
  readonly expectedGeneration?: number
  /**
   * The verifier for a legacy signed row, when a trust pin still exists.
   *
   * Signing is removed from the registry; a row written before that change is
   * verified **once** if a pin is supplied, then re-stored unsigned with a
   * content digest. Without a pin the row is accepted on shape and migrated —
   * the decision is recorded by the caller, never silent.
   */
  readonly verifier?: RegistryBundleVerifier
}

/** The outcome of checking a persisted registry document. */
export interface RegistryDocumentCheck {
  /** Whether the document is usable (possibly after an in-memory migration). */
  readonly ok: boolean
  /** The unsigned document, when it is usable. */
  readonly document?: RegistryBundleDocument
  /** The refusal class, when it is not. */
  readonly code?: RegistryBundleRejectionCode
  /** The human-readable refusal, when it is not. */
  readonly reason?: string
  /** The row was a legacy signed envelope and must be re-stored unsigned. */
  readonly migrated: boolean
}

/**
 * Check a persisted registry row before it is trusted again.
 *
 * Three refusals, in order: a value that is not a document, a payload
 * generation that disagrees with its row, and a digest that no longer matches
 * its payload. A legacy signed row is verified once when a verifier is
 * supplied and is always returned unsigned with a freshly computed digest.
 * @param value - the parsed row.
 * @param options - the row's generation and the legacy verifier.
 * @returns the usable unsigned document, or why the row was refused.
 */
export function checkRegistryDocument(
  value: unknown,
  options: CheckRegistryDocumentOptions = {},
): RegistryDocumentCheck {
  if (!isRegistryBundleDocument(value)) {
    return {
      ok: false,
      code: 'malformed',
      reason: 'the persisted registry document is not a registry bundle document',
      migrated: false,
    }
  }
  if (options.expectedGeneration !== undefined && value.generation !== options.expectedGeneration) {
    return {
      ok: false,
      code: 'tampered',
      reason: `the persisted registry generation ${value.generation} does not match its row ${options.expectedGeneration}`,
      migrated: false,
    }
  }
  const digest = registryDocumentDigest(value)
  if (value.contentDigest !== undefined) {
    if (value.contentDigest !== digest) {
      return {
        ok: false,
        code: 'tampered',
        reason: 'the persisted registry content digest does not match its document',
        migrated: false,
      }
    }
    const signed = (value.signature ?? '').length > 0
    return {
      ok: true,
      document: signed
        ? { ...value, signature: '', contentDigest: digest }
        : { ...value, contentDigest: digest },
      migrated: signed,
    }
  }
  if ((value.signature ?? '').length > 0 && options.verifier !== undefined) {
    const check = verifyRegistryBundle(value, options.verifier)
    if (!check.ok) return { ok: false, code: check.code, reason: check.reason, migrated: false }
  }
  return {
    ok: true,
    document: { ...value, signature: '', contentDigest: digest },
    migrated: true,
  }
}

/**
 * Build a signed bundle and serialize it for a file or an HTTP body.
 *
 * The JSON is pretty-printed for a human inspecting the artifact; whitespace
 * is not part of the signature, because verification canonicalises the parsed
 * payload.
 * @param source - the generation to publish.
 * @param signer - the signer.
 * @param options - as {@link buildRegistryBundle}.
 * @returns the JSON text, newline-terminated.
 */
export function exportRegistryBundle(
  source: RegistryBundleSource,
  signer: RegistryBundleSigner,
  options: BuildRegistryBundleOptions = {},
): string {
  return `${JSON.stringify(buildRegistryBundle(source, signer, options), null, 2)}\n`
}

/** The options an installer is built with. */
export interface RegistryBundleInstallerOptions {
  /** The live registry to swap into. */
  readonly registry: ModelRegistry
  /** The trusted verifier (an `Ed25519Verifier` is structurally compatible). */
  readonly verifier: RegistryBundleVerifier
  /** The clock expiry is evaluated at; defaults to now. */
  readonly now?: () => Date
  /** An extra descriptor validator, run after the built-in checks. */
  readonly validate?: (model: ModelDescriptor) => string | undefined
  /** Report a committed generation. */
  readonly onInstall?: (status: RegistryBundleStatus, bundle: RegistryBundle) => void
  /** Report a refused candidate; the serving generation is unchanged. */
  readonly onRejection?: (rejection: RegistryBundleRejection, candidate: unknown) => void
}

/** Render a `BundleValidationError` (or any failure) as a reason. */
function refusalReason(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const model = (error as { model?: unknown }).model
    const virtualModel = (error as { virtualModel?: unknown }).virtualModel
    const reason = (error as { reason?: unknown }).reason
    if (typeof model === 'string' && typeof reason === 'string') {
      return `the model "${model}" was rejected: ${reason}`
    }
    if (typeof virtualModel === 'string' && typeof reason === 'string') {
      return `the virtual model "${virtualModel}" was rejected: ${reason}`
    }
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * Verify and install registry bundles, keeping the installed generation.
 *
 * The consumer boundary is the one place the four refusals live: a malformed
 * envelope, a signature that does not verify, an expired bundle, and a
 * generation that is not newer than the one installed. Only after all four
 * pass does `ModelRegistry.applyBundle` run, and its validate-then-commit
 * swap means a single bad target leaves the serving generation — providers
 * included — untouched.
 */
export class RegistryBundleInstaller {
  private readonly options: RegistryBundleInstallerOptions
  private installed: number | undefined
  private rejection: RegistryBundleRejection | undefined

  constructor(options: RegistryBundleInstallerOptions) {
    this.options = options
  }

  /** The generation installed from a bundle, when one was. */
  get installedGeneration(): number | undefined {
    return this.installed
  }

  /** The last refused candidate, when the most recent one was refused. */
  get lastRejection(): RegistryBundleRejection | undefined {
    return this.rejection
  }

  /** The last refusal's reason, for a compact status line. */
  get lastRejectionReason(): string | undefined {
    return this.rejection?.reason
  }

  /** What `/readyz` or the console renders. */
  status(): RegistryBundleStatus {
    const registry = this.options.registry
    const status: {
      installedGeneration?: number
      registryGeneration: string
      lastRejection?: RegistryBundleRejection
      providers: number
      models: number
    } = {
      registryGeneration: registry.generation,
      providers: registry.allProviders.length,
      models: registry.all.length,
    }
    if (this.installed !== undefined) status.installedGeneration = this.installed
    if (this.rejection !== undefined) status.lastRejection = this.rejection
    return status
  }

  /**
   * Verify and install one candidate.
   *
   * Never throws: a transport or producer failure is a recorded refusal, so
   * the caller's stream loop keeps the previous generation and keeps reading.
   * @param candidate - the parsed wire value.
   * @returns the outcome; `applied` is true only for a committed swap.
   */
  install(candidate: unknown): RegistryBundleInstallResult {
    const check = verifyRegistryBundle(candidate, this.options.verifier, {
      ...(this.options.now !== undefined ? { now: this.options.now } : {}),
    })
    if (!check.ok) return this.refuse(check.code, check.reason, candidate)

    const bundle = check.bundle
    if (this.installed !== undefined) {
      if (bundle.generation === this.installed) {
        return {
          applied: false,
          generation: this.installed,
          reason: `the generation ${bundle.generation} is already installed`,
        }
      }
      if (bundle.generation < this.installed) {
        return this.refuse(
          'downgrade',
          `the generation ${bundle.generation} is older than the installed ${this.installed}`,
          candidate,
        )
      }
    }

    try {
      this.options.registry.applyBundle(bundle.models, {
        generation: `gen-${bundle.generation}`,
        providers: bundle.providers,
        virtualModels: bundle.virtualModels ?? [],
        validate: model => descriptorProblem(model) ?? this.options.validate?.(model),
      })
    } catch (error) {
      return this.refuse('invalid', refusalReason(error), candidate)
    }

    this.installed = bundle.generation
    this.rejection = undefined
    this.options.onInstall?.(this.status(), bundle)
    return { applied: true, generation: bundle.generation }
  }

  /**
   * Install a modelRegistry section document that was already authenticated by
   * the enclosing gateway config bundle (decision 17).
   *
   * The outer envelope's signature is the trust root, so this path skips the
   * inner Ed25519 verification — the document may have no `signature` at all.
   * Everything else is unchanged: the document shape is checked, the
   * generation must be newer than the one installed, descriptor validation
   * runs, and `ModelRegistry.applyBundle` performs its all-or-nothing swap.
   * Freshness/expiry belongs to the outer bundle, not to this method.
   *
   * This is additive: `install()` and every existing method keep their current
   * behaviour when `installVerified()` is unused.
   * @param document - the parsed `modelRegistry` section document.
   * @returns the outcome; only `applied: true` swapped the registry.
   */
  installVerified(document: unknown): RegistryBundleInstallResult {
    const inspected = this.inspectVerified(document)
    if (!inspected.ok) return inspected.result
    if (!inspected.applied) {
      return {
        applied: false,
        generation: inspected.generation,
        reason: `the generation ${inspected.generation} is already installed`,
      }
    }

    try {
      this.options.registry.applyBundle(inspected.document.models, {
        generation: `gen-${inspected.generation}`,
        providers: inspected.document.providers,
        virtualModels: inspected.document.virtualModels ?? [],
        validate: model => descriptorProblem(model) ?? this.options.validate?.(model),
      })
    } catch (error) {
      return this.refuse('invalid', refusalReason(error), document)
    }

    this.installed = inspected.generation
    this.rejection = undefined
    // The onInstall seam reports a RegistryBundle; a section document has no
    // inner signature, so present it with an empty one for status consumers.
    const signedLike = { ...inspected.document, signature: inspected.document.signature ?? '' } as RegistryBundle
    this.options.onInstall?.(this.status(), signedLike)
    return { applied: true, generation: inspected.generation }
  }

  /**
   * Check a section document without applying it.
   *
   * The bundle installer preflights every section before it commits any of
   * them, so a malformed, tampered or downgraded registry must be refused while
   * the previous registry still serves. The content digest is checked here (and
   * in {@link installVerified}) because the section is unsigned authoring data
   * whose integrity otherwise rests on the outer envelope's signature alone.
   * @param document - the parsed `modelRegistry` section document.
   * @returns the same outcome shape as {@link installVerified}, without a swap.
   */
  preflightVerified(document: unknown): RegistryBundleInstallResult {
    const inspected = this.inspectVerified(document)
    if (!inspected.ok) return inspected.result
    return { applied: inspected.applied, generation: inspected.generation }
  }

  /** Shared shape/generation/digest/descriptor checks for install and preflight. */
  private inspectVerified(document: unknown):
    | { readonly ok: true; readonly applied: boolean; readonly generation: number; readonly document: RegistryBundleDocument }
    | { readonly ok: false; readonly result: RegistryBundleInstallResult } {
    if (!isRegistryBundleDocument(document)) {
      return { ok: false, result: this.refuse('malformed', 'the modelRegistry section is not a registry bundle document', document) }
    }
    const generation = document.generation
    if (document.contentDigest !== undefined && document.contentDigest !== registryDocumentDigest(document)) {
      return {
        ok: false,
        result: this.refuse('tampered', 'the modelRegistry content digest does not match its document', document),
      }
    }
    if (this.installed !== undefined) {
      if (generation === this.installed) return { ok: true, applied: false, generation, document }
      if (generation < this.installed) {
        return {
          ok: false,
          result: this.refuse('downgrade', `the generation ${generation} is older than the installed ${this.installed}`, document),
        }
      }
    }
    const problem = validateRegistryBundleSource(document, this.options.validate)
    if (problem !== undefined) return { ok: false, result: this.refuse('invalid', problem, document) }
    return { ok: true, applied: true, generation, document }
  }

  /** Record a refusal and report it. */
  private refuse(
    code: RegistryBundleRejectionCode,
    reason: string,
    candidate: unknown,
  ): RegistryBundleInstallResult {
    const rejection: RegistryBundleRejection = { code, reason }
    this.rejection = rejection
    this.options.onRejection?.(rejection, candidate)
    return {
      applied: false,
      ...(this.installed !== undefined ? { generation: this.installed } : {}),
      rejection,
    }
  }
}
