// SPDX-License-Identifier: Apache-2.0
/**
 * The signed `GatewayConfigBundle` envelope.
 *
 * One signature, one version and one digest bind all five configuration
 * sections into a single coherent release — the TUF `snapshot`/`targets`
 * argument. This module is deliberately pure: it owns the wire shape, the
 * canonical payload and the refusal order, and reuses audit's existing
 * canonical JSON / SHA-256 / Ed25519 seams rather than growing a fifth
 * serializer.
 *
 * The refusal order is fixed and contractual:
 *
 * ```
 * shape → formatVersion → known kid → signature → generation
 *       → section digests → required sections
 * ```
 *
 * Format is refused **before** the signature: a well-signed bundle in a
 * format this binary cannot read is still unreadable. Monotonic ordering is
 * the installer's job, not the verifier's.
 */

import { canonicalHash, canonicalJson, sha256Hex } from './canonical.ts'

/** The one bundle format this binary reads. */
export const GATEWAY_BUNDLE_FORMAT = 1

/** The five sections, in the order the design names them. */
export const GATEWAY_BUNDLE_SECTION_KEYS = [
  'deploymentConfig',
  'accessPolicy',
  'budget',
  'modelRegistry',
  'priceCatalog',
] as const

/** One section key. */
export type BundleSectionKey = (typeof GATEWAY_BUNDLE_SECTION_KEYS)[number]

/** `absent` is the explicit, named degradation for a section; `unchanged` omits content when the digest matches the prior accepted version. */
export type BundleSectionStatus = 'present' | 'absent' | 'unchanged'

/** How a section is applied once the envelope verifies. */
export type ApplyClass = 'live' | 'restart' | 'refresh'

/** The expected apply class of each section (part of the wire contract). */
export const BUNDLE_SECTION_APPLY_CLASS: Readonly<Record<BundleSectionKey, ApplyClass>> = {
  deploymentConfig: 'restart',
  accessPolicy: 'live',
  budget: 'live',
  modelRegistry: 'live',
  priceCatalog: 'refresh',
}

/** The sections a consumer must have, unless the caller overrides it. `priceCatalog` is the only optional section. */
export const DEFAULT_REQUIRED_BUNDLE_SECTIONS: readonly BundleSectionKey[] =
  GATEWAY_BUNDLE_SECTION_KEYS.filter(key => key !== 'priceCatalog')

/** The signature prefix: the payload is Ed25519 over the canonical unsigned envelope. */
export const BUNDLE_SIGNATURE_PREFIX = 'ed25519:'

/** One section of a bundle. */
export interface BundleSection {
  /** Whether the content is included, intentionally omitted, or reuse of the prior version. */
  readonly status: BundleSectionStatus
  /** `sha256:<hex>` of this section with its own `digest` removed. */
  readonly digest: string
  /** How the data plane applies this section. */
  readonly applyClass: ApplyClass
  /** Required when `status` is `absent`: the named reason for the degradation. */
  readonly reason?: string
  /** A legacy counter kept so old console panels and `doctor` checks keep working. */
  readonly legacyVersion?: number
  /** The section document; omitted for `absent` and `unchanged`. */
  readonly document?: unknown
}

/** A content artifact the bundle references; activation re-resolves these. */
export interface ArtifactDependency {
  /** The kind of artifact, e.g. `guardrail-pack` or `registry-generation`. */
  readonly kind: string
  /** The artifact's stable identifier. */
  readonly id: string
  /** The digest the bundle was compiled against. */
  readonly digest: string
}

/** Everything the signature covers — every field except `signature` and `generation`. */
export interface UnsignedGatewayConfigBundle {
  /** The compatibility gate; {@link GATEWAY_BUNDLE_FORMAT} today. */
  readonly formatVersion: typeof GATEWAY_BUNDLE_FORMAT
  /** The monotonic revision of the whole envelope. */
  readonly version: number
  /** When the envelope was compiled, ISO-8601. */
  readonly compiledAt: string
  /** The five sections, keyed by {@link BundleSectionKey}. */
  readonly sections: Record<BundleSectionKey, BundleSection>
  /** The artifact interlock references. */
  readonly artifactDependencies: readonly ArtifactDependency[]
  /** The signing key the verifier must select. */
  readonly kid: string
}

/** A signed, versioned `GatewayConfigBundle`. */
export interface GatewayConfigBundle extends UnsignedGatewayConfigBundle {
  /** `sha256:` of {@link gatewayBundleUnsignedPayload} — excludes itself, so there is no circularity. */
  readonly generation: string
  /** `ed25519:<base64>` over {@link gatewayBundleUnsignedPayload}. */
  readonly signature: string
}

/** Something that signs the canonical payload. `Ed25519Signer` satisfies this. */
export interface GatewayBundleSigner {
  /** Sign a canonical payload; returns base64 for Ed25519. */
  sign(canonical: string): string
}

/**
 * Something that verifies a signature with a pinned key. `CheckpointKeyring`
 * and `Ed25519Verifier` both satisfy this structurally, including two-key
 * rotation. The optional key-enumeration fields let the verifier report an
 * unknown `kid` distinctly from a bad signature; when neither is present the
 * `verify` result decides both.
 */
export interface GatewayBundleVerifier {
  /** Verify a signature over a canonical payload. */
  verify(canonical: string, signature: string, kid?: string): boolean
  /** The key identities this verifier trusts, when it can enumerate them. */
  readonly kids?: readonly string[]
  /** The single key identity, when this verifier holds exactly one. */
  readonly kid?: string
}

/** Options for {@link verifyGatewayBundle}. */
export interface VerifyGatewayBundleOptions {
  /** The sections that may not be `absent`; defaults to all except `priceCatalog`. */
  readonly requiredSections?: readonly BundleSectionKey[]
}

/** Why a candidate envelope was refused, in the order checks run. */
export type BundleRefusalCode =
  | 'invalid_shape'
  | 'unsupported_format'
  | 'unknown_kid'
  | 'bad_signature'
  | 'generation_mismatch'
  | 'section_digest_mismatch'
  | 'missing_required_section'

/** The result of verifying a candidate envelope. */
export type GatewayBundleCheck =
  | { readonly ok: true; readonly bundle: GatewayConfigBundle }
  | { readonly ok: false; readonly code: BundleRefusalCode; readonly reason: string }

/** Whether a value is a plain object (the canonical serializer's requirement too). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** All fields of an envelope except `signature` and `generation`, as a plain record. */
function unsignedFields(value: UnsignedGatewayConfigBundle | GatewayConfigBundle): Record<string, unknown> {
  const record = value as unknown as Record<string, unknown>
  const fields: Record<string, unknown> = {}
  for (const key of Object.keys(record)) {
    if (key === 'signature' || key === 'generation') continue
    fields[key] = record[key]
  }
  return fields
}

/**
 * The canonical payload a signature covers.
 * @param value - an unsigned bundle, or a signed bundle (whose own signature and generation are dropped).
 * @returns the canonical JSON text.
 */
export function gatewayBundleUnsignedPayload(
  value: UnsignedGatewayConfigBundle | GatewayConfigBundle,
): string {
  return canonicalJson(unsignedFields(value))
}

/**
 * An envelope's content-addressed generation.
 * @param value - an unsigned or signed bundle.
 * @returns `sha256:<hex>` of the canonical unsigned payload.
 */
export function gatewayBundleGeneration(
  value: UnsignedGatewayConfigBundle | GatewayConfigBundle,
): string {
  return `sha256:${sha256Hex(gatewayBundleUnsignedPayload(value))}`
}

/**
 * A section's digest, independent of the digest field it validates.
 * @param section - the section (with or without a `digest` yet).
 * @returns `sha256:<hex>` of the canonical section minus its own `digest`.
 */
export function sectionDigest(section: BundleSection | Omit<BundleSection, 'digest'>): string {
  const record = section as Record<string, unknown>
  const fields: Record<string, unknown> = {}
  for (const key of Object.keys(record)) {
    if (key === 'digest') continue
    fields[key] = record[key]
  }
  return `sha256:${canonicalHash(fields)}`
}

/**
 * Compile and sign a bundle. The caller owns the monotonic `version` and the
 * `kid`; the signer owns the private key.
 * @param input - the unsigned envelope.
 * @param signer - the Ed25519 signer (its `sign` returns base64).
 * @returns the signed envelope, with generation and signature fields.
 */
export function compileGatewayBundle(
  input: UnsignedGatewayConfigBundle,
  signer: GatewayBundleSigner,
): GatewayConfigBundle {
  const payload = gatewayBundleUnsignedPayload(input)
  return {
    ...input,
    generation: gatewayBundleGeneration(input),
    signature: `${BUNDLE_SIGNATURE_PREFIX}${signer.sign(payload)}`,
  }
}

/** Whether a verifier can be asked about a `kid` before the signature is checked. */
function knowsKid(verifier: GatewayBundleVerifier, kid: string): boolean {
  if (verifier.kids !== undefined) return verifier.kids.includes(kid)
  if (verifier.kid !== undefined) return verifier.kid === kid
  return true
}

/** Shape-check a candidate before any cryptographic work. */
function shapeRefusal(value: unknown): string | undefined {
  if (!isPlainObject(value)) return 'the bundle must be a plain object'
  if (typeof value['formatVersion'] !== 'number') return 'formatVersion must be a number'
  if (!Number.isSafeInteger(value['version'])) return 'version must be a safe integer'
  if (typeof value['generation'] !== 'string' || value['generation'].length === 0) {
    return 'generation must be a non-empty string'
  }
  if (typeof value['compiledAt'] !== 'string') return 'compiledAt must be a string'
  if (typeof value['kid'] !== 'string' || value['kid'].length === 0) return 'kid must be a non-empty string'
  if (typeof value['signature'] !== 'string') return 'signature must be a string'

  const deps = value['artifactDependencies']
  if (!Array.isArray(deps)) return 'artifactDependencies must be an array'
  for (const [index, dependency] of deps.entries()) {
    if (!isPlainObject(dependency)
      || typeof dependency['kind'] !== 'string'
      || typeof dependency['id'] !== 'string'
      || typeof dependency['digest'] !== 'string') {
      return `artifactDependencies[${index}] must carry kind, id and digest strings`
    }
  }

  const sections = value['sections']
  if (!isPlainObject(sections)) return 'sections must be an object'
  for (const key of GATEWAY_BUNDLE_SECTION_KEYS) {
    const section = sections[key]
    if (!isPlainObject(section)) return `section "${key}" must be an object`
    if (section['status'] !== 'present' && section['status'] !== 'absent' && section['status'] !== 'unchanged') {
      return `section "${key}" has an unknown status`
    }
    if (section['applyClass'] !== 'live' && section['applyClass'] !== 'restart' && section['applyClass'] !== 'refresh') {
      return `section "${key}" has an unknown applyClass`
    }
    if (typeof section['digest'] !== 'string' || section['digest'].length === 0) {
      return `section "${key}" must carry a digest`
    }
    if (section['reason'] !== undefined && typeof section['reason'] !== 'string') {
      return `section "${key}" has a non-string reason`
    }
    if (section['legacyVersion'] !== undefined && !Number.isSafeInteger(section['legacyVersion'])) {
      return `section "${key}" has a non-integer legacyVersion`
    }
  }
  return undefined
}

/**
 * Verify a candidate envelope. No network, no database, no monotonic guard —
 * exactly one signature check and the integrity of its own content.
 * @param value - the untrusted candidate.
 * @param verifier - the pinned-key verifier.
 * @param options - optional required-section override.
 * @returns the verified bundle or a named refusal.
 */
export function verifyGatewayBundle(
  value: unknown,
  verifier: GatewayBundleVerifier,
  options: VerifyGatewayBundleOptions = {},
): GatewayBundleCheck {
  const malformed = shapeRefusal(value)
  if (malformed !== undefined) return { ok: false, code: 'invalid_shape', reason: malformed }

  const bundle = value as GatewayConfigBundle

  // A format this binary cannot read is refused before the signature is even
  // consulted, as policy does today: degrade visibly, never silently.
  if (bundle.formatVersion !== GATEWAY_BUNDLE_FORMAT) {
    return {
      ok: false,
      code: 'unsupported_format',
      reason: `the bundle is format ${String(bundle.formatVersion)}; this binary reads format ${GATEWAY_BUNDLE_FORMAT}`,
    }
  }

  if (!knowsKid(verifier, bundle.kid)) {
    return { ok: false, code: 'unknown_kid', reason: `no pinned key for kid "${bundle.kid}"` }
  }

  let canonical: string
  let generation: string
  try {
    canonical = gatewayBundleUnsignedPayload(bundle)
    generation = gatewayBundleGeneration(bundle)
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_shape',
      reason: `the bundle cannot be serialized canonically: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  if (!bundle.signature.startsWith(BUNDLE_SIGNATURE_PREFIX)) {
    return {
      ok: false,
      code: 'bad_signature',
      reason: `the signature must start with "${BUNDLE_SIGNATURE_PREFIX}"`,
    }
  }
  const rawSignature = bundle.signature.slice(BUNDLE_SIGNATURE_PREFIX.length)
  if (rawSignature.length === 0) {
    return { ok: false, code: 'bad_signature', reason: 'the signature has no payload' }
  }

  let valid = false
  try {
    valid = verifier.verify(canonical, rawSignature, bundle.kid)
  } catch {
    // A malformed signature or an unusable key is a refusal, never a crash.
    valid = false
  }
  if (!valid) {
    return { ok: false, code: 'bad_signature', reason: 'the envelope signature did not verify' }
  }

  if (generation !== bundle.generation) {
    return { ok: false, code: 'generation_mismatch', reason: 'the envelope generation does not match its payload' }
  }

  for (const key of GATEWAY_BUNDLE_SECTION_KEYS) {
    const section = bundle.sections[key]
    if (sectionDigest(section) !== section.digest) {
      return { ok: false, code: 'section_digest_mismatch', reason: `section "${key}" digest does not match its content` }
    }
  }

  const required = options.requiredSections ?? DEFAULT_REQUIRED_BUNDLE_SECTIONS
  for (const key of required) {
    const section = bundle.sections[key]
    if (section.status === 'absent') {
      return {
        ok: false,
        code: 'missing_required_section',
        reason: `required section "${key}" is absent: ${section.reason ?? 'no reason given'}`,
      }
    }
  }

  return { ok: true, bundle }
}
