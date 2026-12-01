// SPDX-License-Identifier: Apache-2.0
/**
 * Clause-level control maps.
 *
 * A new compliance regime is a **config artifact**, not a code change (see
 * `docs/enterprise-llm-gateway-design.md`). This module is that
 * artifact for clause-level binding: a signed, versioned document mapping an
 * internal rule id (and optionally a data class) to a regulatory clause, the
 * model class / residency that clause requires, and the verdict to record.
 *
 * The artifact is carried by the audit event as an immutable {@link ControlFact},
 * which `applyMode` preserves and the chain hash therefore covers. Swapping a
 * map without re-signing it fails verification; swapping the map a record
 * *claims* to have used changes that record's hash and breaks the chain.
 *
 * No regulatory content ships here. A deployment supplies its own clauses and
 * signs the document with an Ed25519 key whose public half it pins out of band
 * (the same trust-root discipline as checkpoints). A tiny sample lives only in
 * the tests; `config/gateway.config.yaml` carries a commented example.
 */

import { canonicalJson, sha256Hex } from './canonical.ts'
import type { Ed25519Signer } from './signing.ts'

// ─────────────────────────────────────────────────────────────────────────────
// The artifact
// ─────────────────────────────────────────────────────────────────────────────

/** The four verdicts a control may bind to a routed record. */
export const COMPLIANCE_VERDICTS = ['VALID', 'INVALID', 'BLOCKED', 'MANUAL'] as const

/** A compliance verdict. */
export type ComplianceVerdict = (typeof COMPLIANCE_VERDICTS)[number]

/** What a clause requires of the model and the data's location. */
export interface ControlRequirement {
  /** The required model class, e.g. `tier-a`. */
  readonly modelClass?: string
  /** The required data residency, e.g. `eu`. */
  readonly residency?: string
}

/**
 * One rule → clause binding.
 *
 * `rule` is the internal id the policy engine recorded (not a regulatory
 * clause). `dataClass` narrows the binding to one class; a rule-only entry is
 * the fallback for every other class of the same rule.
 */
export interface ControlRule {
  /** The internal policy rule id this binding applies to. */
  readonly rule: string
  /** An optional data-class discriminator; absent means the rule fallback. */
  readonly dataClass?: string
  /** The regulatory clause id this rule satisfies, e.g. `GDPR-17`. */
  readonly clause: string
  /** Declared requirements; an unmet one makes the verdict INVALID. */
  readonly requires?: ControlRequirement
  /** The verdict to record when the rule applies. */
  readonly verdict: ComplianceVerdict
  /** An optional stable reason code recorded with the verdict. */
  readonly reason?: string
}

/** The unsigned, versioned document. This is what the signature covers. */
export interface ControlMapDocument {
  /** An opaque but non-empty version, e.g. `eu-ai-act-2026-1`. */
  readonly version: string
  /** The bindings; their order is part of the signed document and its hash. */
  readonly rules: readonly ControlRule[]
}

/** The Ed25519 signature over the canonical document. */
export interface ControlMapSignature {
  /** Always `Ed25519`; another algorithm is refused. */
  readonly alg: 'Ed25519'
  /** The key identity that signed the document. */
  readonly kid: string
  /** Base64 signature over `canonicalJson(document)`. */
  readonly signature: string
}

/** The signed artifact as it is stored on disk. */
export interface SignedControlMap {
  readonly document: ControlMapDocument
  readonly signature: ControlMapSignature
}

/** Raised when a control map is malformed, unsigned, or ambiguous. */
export class ControlMapError extends Error {
  /** A stable code, so a startup failure can name the exact defect. */
  readonly code: ControlMapVerifyReason

  constructor(code: ControlMapVerifyReason, message: string) {
    super(message)
    this.name = 'ControlMapError'
    this.code = code
  }
}

/** Why a control map was refused. */
export type ControlMapVerifyReason =
  | 'bad-document'
  | 'unsigned'
  | 'unknown-kid'
  | 'bad-signature'
  | 'duplicate-rule'
  | 'conflicting-rule'

/** The result of verifying a signed artifact. */
export interface ControlMapVerifyResult {
  readonly valid: boolean
  readonly reason?: ControlMapVerifyReason
  /** The compiled map, present only when the artifact verified. */
  readonly map?: CompiledControlMap
}

/** A compiled, deterministic lookup over a control map. */
export interface CompiledControlMap {
  /** The document's version. */
  readonly version: string
  /** SHA-256 of the canonical document — the value chained into each record. */
  readonly hash: string
  /** `(rule, dataClass)` → binding, for the most specific match. */
  readonly byKey: ReadonlyMap<string, ControlRule>
  /** `rule` → fallback binding. */
  readonly byRule: ReadonlyMap<string, ControlRule>
}

// ─────────────────────────────────────────────────────────────────────────────
// Compilation and hashing
// ─────────────────────────────────────────────────────────────────────────────

/** NUL separates the two parts of a lookup key; neither field may contain it. */
const KEY_SEPARATOR = '\u0000'

function controlKey(rule: string, dataClass: string | undefined): string {
  return `${rule}${KEY_SEPARATOR}${dataClass ?? ''}`
}

function bad(message: string, code: ControlMapVerifyReason = 'bad-document'): ControlMapError {
  return new ControlMapError(code, message)
}

/** Validate a document's shape, before hashing or signing it. */
function assertDocument(document: ControlMapDocument): void {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw bad('a control map must be an object')
  }
  if (typeof document.version !== 'string' || document.version.trim().length === 0) {
    throw bad('a control map needs a non-empty version')
  }
  if (!Array.isArray(document.rules)) {
    throw bad('a control map needs a rules array')
  }
  document.rules.forEach((rule, index) => {
    const at = `control-map.rules[${index}]`
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) throw bad(`an object at ${at}`)
    if (typeof rule.rule !== 'string' || rule.rule.length === 0 || rule.rule.includes(KEY_SEPARATOR)) {
      throw bad(`a non-empty ${at}.rule without NUL`)
    }
    if (typeof rule.clause !== 'string' || rule.clause.trim().length === 0) {
      throw bad(`a non-empty ${at}.clause`)
    }
    if (!(COMPLIANCE_VERDICTS as readonly string[]).includes(rule.verdict)) {
      throw bad(`a verdict of VALID, INVALID, BLOCKED or MANUAL at ${at}.verdict`)
    }
    if (rule.dataClass !== undefined &&
        (typeof rule.dataClass !== 'string' || rule.dataClass.length === 0 || rule.dataClass.includes(KEY_SEPARATOR))) {
      throw bad(`a non-empty ${at}.dataClass without NUL`)
    }
    if (rule.reason !== undefined && (typeof rule.reason !== 'string' || rule.reason.length === 0)) {
      throw bad(`a non-empty ${at}.reason`)
    }
    if (rule.requires !== undefined) {
      if (typeof rule.requires !== 'object' || Array.isArray(rule.requires)) throw bad(`an object at ${at}.requires`)
      for (const field of ['modelClass', 'residency'] as const) {
        const value = rule.requires[field]
        if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
          throw bad(`a non-empty ${at}.requires.${field}`)
        }
      }
    }
  })
}

/**
 * The deterministic hash of a control map document.
 *
 * Only the document is hashed, never the signature: the hash is the identity
 * of the *rules*, so the same rules signed by a rotated key keep the same hash.
 * @param document - the unsigned document.
 * @returns 64 lowercase hex characters.
 */
export function controlMapHash(document: ControlMapDocument): string {
  assertDocument(document)
  return sha256Hex(canonicalJson(document))
}

/**
 * Validate and compile a control map into deterministic lookups.
 *
 * Duplicate `(rule, dataClass)` keys and conflicting bindings are refused:
 * two rules that claim the same slot would let registration order decide a
 * verdict, which is exactly what an auditable map must not do.
 * @param document - the unsigned document.
 * @returns the compiled map.
 * @throws {ControlMapError} on a malformed or ambiguous document.
 */
export function compileControlMap(document: ControlMapDocument): CompiledControlMap {
  assertDocument(document)
  const byKey = new Map<string, ControlRule>()
  const byRule = new Map<string, ControlRule>()
  for (const rule of document.rules) {
    const key = controlKey(rule.rule, rule.dataClass)
    const existing = byKey.get(key)
    if (existing !== undefined) {
      const same = canonicalJson(existing) === canonicalJson(rule)
      throw bad(
        `${same ? 'duplicate' : 'conflicting'} control rule \`${rule.rule}\`${rule.dataClass === undefined ? '' : ` for data class \`${rule.dataClass}\``}`,
        same ? 'duplicate-rule' : 'conflicting-rule',
      )
    }
    byKey.set(key, rule)
    if (rule.dataClass === undefined) byRule.set(rule.rule, rule)
  }
  return { version: document.version, hash: controlMapHash(document), byKey, byRule }
}

/** The canonical bytes a signature covers. Exported for external verifiers. */
export function controlMapPayload(document: ControlMapDocument): string {
  assertDocument(document)
  return canonicalJson(document)
}

// ─────────────────────────────────────────────────────────────────────────────
// Signing and verification
// ─────────────────────────────────────────────────────────────────────────────

/** The structural signer a control map needs; {@link Ed25519Signer} satisfies it. */
export interface ControlMapSigner {
  readonly alg: 'Ed25519'
  readonly kid: string
  sign(canonical: string): string
}

/** The structural verifier; {@link CheckpointKeyring} satisfies it. */
export interface ControlMapVerifier {
  /** The trusted key identities, when the verifier can name them. */
  readonly kids?: readonly string[]
  verify(canonical: string, signature: string, kid?: string): boolean
}

/**
 * Sign a control map with an Ed25519 signer.
 * @param document - the document to sign.
 * @param signer - an {@link Ed25519Signer} (or an equivalent KMS adapter).
 * @returns the signed artifact.
 * @throws {ControlMapError} when the document is malformed or ambiguous.
 */
export function signControlMap(document: ControlMapDocument, signer: ControlMapSigner): SignedControlMap {
  assertDocument(document)
  // Compile before signing: an unsigned, ambiguous map must never acquire a
  // signature that would make it look authoritative.
  compileControlMap(document)
  if (signer.alg !== 'Ed25519') throw bad('a control map can only be signed with Ed25519')
  if (typeof signer.kid !== 'string' || signer.kid.length === 0) throw bad('a signing key needs a kid')
  return {
    document,
    signature: { alg: 'Ed25519', kid: signer.kid, signature: signer.sign(controlMapPayload(document)) },
  }
}

/**
 * Parse and shape-check a signed artifact read from disk.
 * @param value - the parsed JSON value.
 * @returns the typed artifact.
 * @throws {ControlMapError} when the envelope is not a signed control map.
 */
export function parseSignedControlMap(value: unknown): SignedControlMap {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw bad('a signed control map must be an object')
  const candidate = value as Partial<SignedControlMap>
  assertDocument(candidate.document as ControlMapDocument)
  const signature = candidate.signature
  if (signature === null || typeof signature !== 'object' || Array.isArray(signature)) {
    throw bad('a control map needs a signature', 'unsigned')
  }
  if (signature.alg !== 'Ed25519') throw bad('an unsigned or unknown-algorithm control map', 'unsigned')
  if (typeof signature.kid !== 'string' || signature.kid.length === 0) {
    throw bad('a control map signature needs a kid', 'unsigned')
  }
  if (typeof signature.signature !== 'string' || signature.signature.length === 0) {
    throw bad('a control map signature is empty', 'unsigned')
  }
  return { document: candidate.document as ControlMapDocument, signature: signature as ControlMapSignature }
}

/**
 * Verify a signed artifact against a trusted keyring.
 *
 * Fail closed in every case: no signature, an unknown `kid`, a bad signature,
 * a malformed document and an ambiguous rule set all return `valid: false`
 * with a named reason rather than throwing at request time.
 * @param signed - the artifact (parsed or hand-built).
 * @param verifier - a keyring over the pinned public keys.
 * @returns the verdict and, on success, the compiled map.
 */
export function verifyControlMap(signed: SignedControlMap, verifier: ControlMapVerifier): ControlMapVerifyResult {
  let parsed: SignedControlMap
  try {
    parsed = parseSignedControlMap(signed)
  } catch (error) {
    return { valid: false, reason: error instanceof ControlMapError ? error.code : 'bad-document' }
  }
  let map: CompiledControlMap
  try {
    map = compileControlMap(parsed.document)
  } catch (error) {
    return { valid: false, reason: error instanceof ControlMapError ? error.code : 'bad-document' }
  }
  const { kid, signature } = parsed.signature
  if (verifier.kids !== undefined && !verifier.kids.includes(kid)) return { valid: false, reason: 'unknown-kid' }
  if (!verifier.verify(controlMapPayload(parsed.document), signature, kid)) {
    return { valid: false, reason: 'bad-signature' }
  }
  return { valid: true, map }
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolution: a deterministic verdict for one routed request
// ─────────────────────────────────────────────────────────────────────────────

/** The request facts a verdict is derived from. */
export interface ControlResolutionFacts {
  /** The internal policy rule that decided the request. */
  readonly rule?: string
  /** The data class the guardrail produced. */
  readonly dataClass?: string
  /** The observed model class of the serving model. */
  readonly modelClass?: string
  /** The observed residency of the request's data. */
  readonly residency?: string
  /** The named human who approved a MANUAL decision. */
  readonly approver?: string
}

/**
 * The immutable control fact chained on a routed record.
 *
 * `verdict` is derived deterministically from the signed map; `approver` is
 * present **only** for a MANUAL verdict and only when a human was named.
 */
export interface ControlFact {
  /** The regulatory clause this record relied on (`UNMAPPED` fails closed). */
  readonly clause: string
  /** The signed map's version. */
  readonly version: string
  /** SHA-256 of the signed map document — pinned inside the chain hash. */
  readonly controlMapHash: string
  /** The deterministic verdict. */
  readonly verdict: ComplianceVerdict
  /** The internal rule id that selected the binding. */
  readonly rule: string
  /** The data class that selected the binding, when one was used. */
  readonly dataClass?: string
  /** A stable reason code, when the verdict needs one. */
  readonly reason?: string
  /** The named human approver, present only on a genuine MANUAL verdict. */
  readonly approver?: string
  /** What the clause required, for an auditor reading the record alone. */
  readonly required?: ControlRequirement
}

/**
 * Resolve a routed request's control binding and verdict.
 *
 * Selection: the most specific `(rule, dataClass)` binding wins; a rule-only
 * binding is the fallback. Verdict: an unmet declared requirement makes a
 * binding INVALID; a MANUAL binding with no named approver is demoted to
 * BLOCKED with reason `manual-approver-missing` — a never-silent human. An
 * internal rule with no binding at all is BLOCKED with `control-rule-unmapped`,
 * so configuring a map cannot quietly leave a routed record uncontrolled.
 * @param map - a compiled, verified control map.
 * @param facts - the request's policy, residency and approver facts.
 * @returns the control fact, or `undefined` when the request named no rule.
 */
export function resolveControl(map: CompiledControlMap, facts: ControlResolutionFacts): ControlFact | undefined {
  if (facts.rule === undefined || facts.rule.length === 0) return undefined
  const rule = map.byKey.get(controlKey(facts.rule, facts.dataClass))
    ?? (facts.dataClass === undefined ? undefined : map.byRule.get(facts.rule))
  if (rule === undefined) {
    return {
      clause: 'UNMAPPED',
      version: map.version,
      controlMapHash: map.hash,
      verdict: 'BLOCKED',
      rule: facts.rule,
      reason: 'control-rule-unmapped',
    }
  }

  const mismatches: string[] = []
  if (rule.requires?.modelClass !== undefined && rule.requires.modelClass !== facts.modelClass) {
    mismatches.push('model-class')
  }
  if (rule.requires?.residency !== undefined && rule.requires.residency !== facts.residency) {
    mismatches.push('residency')
  }

  let verdict = rule.verdict
  let reason = rule.reason
  if (mismatches.length > 0) {
    verdict = 'INVALID'
    reason = `requirement:${mismatches.join('+')}-mismatch`
  }

  let approver: string | undefined
  if (verdict === 'MANUAL') {
    if (facts.approver === undefined || facts.approver.trim().length === 0) {
      verdict = 'BLOCKED'
      reason = 'manual-approver-missing'
    } else {
      approver = facts.approver
    }
  }

  return {
    clause: rule.clause,
    version: map.version,
    controlMapHash: map.hash,
    verdict,
    rule: rule.rule,
    ...(rule.dataClass === undefined ? {} : { dataClass: rule.dataClass }),
    ...(reason === undefined ? {} : { reason }),
    ...(approver === undefined ? {} : { approver }),
    ...(rule.requires === undefined ? {} : { required: rule.requires }),
  }
}
