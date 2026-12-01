// SPDX-License-Identifier: Apache-2.0
/**
 * Logging modes and the event shape they govern.
 *
 * | Mode | Recorded content |
 * |---|---|
 * | `metadata_only` | hashes and metadata; prompt/response text is dropped |
 * | `full_payload` | the complete prompt and response, plus their hashes |
 *
 * Both modes produce a complete, verifiable chain — the mode is part of the
 * hashed payload, so an auditor reads it from the record instead of inferring
 * it from what happens to be present. The default is `metadata_only`
 * : full payload is opt-in per tenant.
 *
 * The payload hashes are recorded in **both** modes. That is deliberate: an
 * investigator can join a `full_payload` capture to a `metadata_only` window
 * by hash without ever storing the text twice.
 *
 * A versioned redaction policy may be attached to an event (or passed as a
 * third argument to {@link applyMode}). When present, rules are applied
 * to the text **before** it is hashed and before a `full_payload` copy is
 * stored, so the hash covers the redacted bytes. The decision — policy
 * version, rule hash, which rules fired and the match count — is written into
 * `event.metadata` and is therefore inside the chain's signed payload. No
 * policy means the historical, unredacted behaviour: redaction is opt-in and
 * an event never silently claims to be clean unless a policy made that claim.
 */

import { canonicalJson, sha256Hex } from './canonical.ts'
import type { ControlFact } from './control-map.ts'

/** Which content a record captures. */
export type AuditMode = 'metadata_only' | 'full_payload'

/** Every mode, in the order the documentation lists them. */
export const AUDIT_MODES: readonly AuditMode[] = ['metadata_only', 'full_payload']

/** The default when a tenant has expressed no preference. */
export const DEFAULT_AUDIT_MODE: AuditMode = 'metadata_only'

/** The outcome of a decision event. */
export type AuditOutcome = 'allow' | 'deny' | 'error'

/**
 * One audit event, before the logging mode is applied.
 *
 * The identity fields mirror the gateway's request record, in the subset the
 * audit event owns; the rest of a request's detail travels in `metadata`,
 * which is never reduced by the mode.
 */
export interface AuditEvent {
  /** The event type, e.g. `administration.delegation.create`. */
  readonly type: string
  /** The actor: an admin, a system component, or the principal. */
  readonly actor: string
  /** What the actor did. */
  readonly action: string
  /** What the action was performed on. */
  readonly target?: string
  /** The request that produced the event. */
  readonly requestId?: string
  /** The trace that produced the event. */
  readonly traceId?: string
  /** The tenant the event belongs to. */
  readonly orgId?: string
  /** The decision, when the event is a decision. */
  readonly outcome?: AuditOutcome
  /** Structured metadata, always retained. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /**
   * The clause-level control binding for this decision.
   *
   * Present only when the deployment configured a signed control map and the
   * policy engine named a rule. It is a typed sibling of `metadata` so a
   * verifier reads one stable field, and it is immutable: {@link applyMode}
   * carries it through unchanged and the chain hash covers its bytes. A MANUAL
   * verdict here always names a human approver, never an anonymous claim.
   */
  readonly control?: ControlFact
  /** The request text. Retained verbatim only in `full_payload`. */
  readonly input?: string
  /** The response text. Retained verbatim only in `full_payload`. */
  readonly output?: string
  /** SHA-256 of `input`, recorded in every mode. */
  readonly inputHash?: string
  /** SHA-256 of `output`, recorded in every mode. */
  readonly outputHash?: string
  /**
   * The redaction policy to apply before hashing and storing the text.
   *
   * Consumed by {@link applyMode} and deliberately not carried into the
   * recorded event: the policy's identity goes into the metadata decision
   * instead, so the chain pins *which* rules ran without storing their regex
   * source. Providing no policy keeps the historical, unredacted behaviour.
   */
  readonly redaction?: AuditRedactionPolicy
}

// ─────────────────────────────────────────────────────────────────────────────
// Versioned, deterministic redaction
// ─────────────────────────────────────────────────────────────────────────────

/** Raised when a redaction policy is malformed rather than when it matches. */
export class AuditRedactionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditRedactionError'
  }
}

/** A built-in detector: a fixed, reviewed pattern rather than caller regex. */
export type RedactionDetector = 'ssn' | 'email' | 'creditCard' | 'apiKey'

/** A caller-supplied regular expression; matching is forced to be global. */
export interface RegexRedactionRule {
  readonly kind: 'regex'
  /** The name recorded in the decision when this rule matches. */
  readonly name: string
  /** The RegExp source. */
  readonly pattern: string
  /** RegExp flags. `g` is added when absent so every occurrence is replaced. */
  readonly flags?: string
  /**
   * A literal replacement token. `$` is refused: a substitution such as `$&`
   * would echo the matched secret straight back into the chain.
   */
  readonly replacement: string
}

/** A rule backed by one of the reviewed built-in detectors. */
export interface DetectorRedactionRule {
  readonly kind: 'detector'
  /** The name recorded in the decision when this rule matches. */
  readonly name: string
  /** Which built-in detector to run. */
  readonly detector: RedactionDetector
  /** Overrides the detector's default token. Must be a literal, without `$`. */
  readonly replacement?: string
}

/** One ordered redaction rule. Rules run in policy order. */
export type RedactionRule = RegexRedactionRule | DetectorRedactionRule

/**
 * A versioned set of redaction rules.
 *
 * The `version` is part of the chain's signed payload, so an auditor can tell
 * a redacted record from an unredacted one and tell which rule set applied.
 */
export interface AuditRedactionPolicy {
  /** An opaque but non-empty rule-set version, e.g. `pii-v1`. */
  readonly version: string
  /** Ordered rules; an empty array is a valid, explicitly versioned no-op. */
  readonly rules: readonly RedactionRule[]
}

/** The fields a redaction pass examined and changed. */
export type RedactedField = 'input' | 'output'

/** What redaction did to one event, recorded in `event.metadata.redaction`. */
export interface RedactionDecision {
  /** Always true: the decision is only written when a policy was applied. */
  readonly applied: true
  /** The policy's version. */
  readonly version: string
  /** SHA-256 of the canonical policy, pinning the exact rules that ran. */
  readonly policyHash: string
  /** Names of the rules that matched at least once, in policy order. */
  readonly rules: readonly string[]
  /** Total number of replacements across both fields. */
  readonly matches: number
  /** Which fields had at least one match. */
  readonly fields: readonly RedactedField[]
}

/** The result of redacting one field. */
export interface RedactedText {
  /** The redacted text. */
  readonly text: string
  /** How many replacements were made. */
  readonly matches: number
}

/** The result of redacting an event's input and output. */
export interface RedactedFields {
  /** Redacted input, present only when the event had input. */
  readonly input?: string
  /** Redacted output, present only when the event had output. */
  readonly output?: string
  /** The decision to chain in `event.metadata`. */
  readonly decision: RedactionDecision
}

/** Reviewed built-in detectors. Patterns are literal strings, not surprises. */
const DETECTORS: Readonly<Record<RedactionDetector, { readonly pattern: string; readonly flags: string; readonly replacement: string }>> = {
  ssn: { pattern: '\\b\\d{3}-\\d{2}-\\d{4}\\b', flags: 'g', replacement: '[REDACTED:SSN]' },
  email: { pattern: '\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\\b', flags: 'g', replacement: '[REDACTED:EMAIL]' },
  creditCard: { pattern: '\\b(?:\\d[ -]?){12,18}\\d\\b', flags: 'g', replacement: '[REDACTED:CARD]' },
  apiKey: { pattern: '\\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\\b', flags: 'g', replacement: '[REDACTED:KEY]' },
}

interface CompiledRule {
  readonly name: string
  readonly regex: RegExp
  readonly replacement: string
}

function assertLiteralReplacement(replacement: string, name: string): void {
  if (typeof replacement !== 'string' || replacement.length === 0) {
    throw new AuditRedactionError(`redaction rule \`${name}\` needs a non-empty replacement`)
  }
  if (replacement.includes('$')) {
    throw new AuditRedactionError(`redaction rule \`${name}\` has a replacement containing \`$\`; matched text must never be echoed back`)
  }
}

/** Compile and validate one rule, failing loudly on a bad policy. */
function compileRule(rule: RedactionRule): CompiledRule {
  if (rule === null || typeof rule !== 'object') throw new AuditRedactionError('a redaction rule must be an object')
  const name = rule.name
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new AuditRedactionError('a redaction rule needs a non-empty name')
  }
  if (rule.kind === 'regex') {
    if (typeof rule.pattern !== 'string' || rule.pattern.length === 0) {
      throw new AuditRedactionError(`redaction rule \`${name}\` needs a pattern`)
    }
    const flags = rule.flags ?? ''
    if (typeof flags !== 'string') throw new AuditRedactionError(`redaction rule \`${name}\` has invalid flags`)
    assertLiteralReplacement(rule.replacement, name)
    try {
      // Force global matching: a redaction that stops at the first hit would
      // leave the rest of the PII in the chain while reporting a clean match.
      return { name, regex: new RegExp(rule.pattern, flags.includes('g') ? flags : `${flags}g`), replacement: rule.replacement }
    } catch (error) {
      throw new AuditRedactionError(`redaction rule \`${name}\` has an invalid pattern: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (rule.kind === 'detector') {
    const detector = DETECTORS[rule.detector]
    if (detector === undefined) {
      throw new AuditRedactionError(`redaction rule \`${name}\` names an unknown detector \`${String(rule.detector)}\``)
    }
    const replacement = rule.replacement ?? detector.replacement
    assertLiteralReplacement(replacement, name)
    return { name, regex: new RegExp(detector.pattern, detector.flags), replacement }
  }
  throw new AuditRedactionError(`redaction rule \`${name}\` has an unknown kind \`${String((rule as { kind?: unknown }).kind)}\``)
}

/** Validate a policy's shape before any text is touched. */
function assertPolicy(policy: AuditRedactionPolicy): void {
  if (policy === null || typeof policy !== 'object') throw new AuditRedactionError('a redaction policy must be an object')
  if (typeof policy.version !== 'string' || policy.version.trim().length === 0) {
    throw new AuditRedactionError('a redaction policy needs a non-empty version')
  }
  if (!Array.isArray(policy.rules)) throw new AuditRedactionError('a redaction policy needs a rules array')
}

/** The SHA-256 of a policy's canonical serialization, for the decision. */
export function redactionPolicyHash(policy: AuditRedactionPolicy): string {
  assertPolicy(policy)
  return sha256Hex(canonicalJson(policy))
}

/**
 * Redact one piece of text with a policy.
 *
 * Deterministic: the same text and policy always yield the same text, because
 * every replacement is a fixed literal and rules run in declared order.
 * @param text - the text to redact.
 * @param policy - the versioned policy.
 * @returns the redacted text and the number of replacements.
 */
export function redactText(text: string, policy: AuditRedactionPolicy): RedactedText {
  assertPolicy(policy)
  let result = text
  let matches = 0
  for (const rule of policy.rules) {
    const compiled = compileRule(rule)
    result = result.replace(compiled.regex, () => {
      matches++
      return compiled.replacement
    })
  }
  return { text: result, matches }
}

/**
 * Redact an event's input and output and build the chained decision.
 * @param event - the event whose text should be redacted.
 * @param policy - the versioned policy.
 * @returns the redacted fields and the decision to put in `event.metadata`.
 */
export function redactEventFields(event: AuditEvent, policy: AuditRedactionPolicy): RedactedFields {
  assertPolicy(policy)
  const compiled = policy.rules.map(compileRule)
  const fired: string[] = []
  const firedSeen = new Set<string>()
  const fields: RedactedField[] = []
  let matches = 0

  const redact = (text: string, field: RedactedField): string => {
    let result = text
    let fieldMatches = 0
    for (const rule of compiled) {
      let hit = false
      result = result.replace(rule.regex, () => {
        hit = true
        fieldMatches++
        return rule.replacement
      })
      if (hit && !firedSeen.has(rule.name)) {
        firedSeen.add(rule.name)
        fired.push(rule.name)
      }
    }
    if (fieldMatches > 0) {
      fields.push(field)
      matches += fieldMatches
    }
    return result
  }

  const input = event.input === undefined ? undefined : redact(event.input, 'input')
  const output = event.output === undefined ? undefined : redact(event.output, 'output')
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    decision: {
      applied: true,
      version: policy.version,
      policyHash: redactionPolicyHash(policy),
      rules: fired,
      matches,
      fields,
    },
  }
}

/**
 * Is a value an audit mode?
 * @param value - the candidate.
 * @returns true when it is one of {@link AUDIT_MODES}.
 */
export function isAuditMode(value: unknown): value is AuditMode {
  return value === 'metadata_only' || value === 'full_payload'
}

/**
 * Apply a logging mode to an event.
 *
 * In `metadata_only` the text is replaced by its SHA-256; in `full_payload` it
 * is kept as well. Either way the event carries the hashes, and no optional
 * member is set to `undefined` (which would serialize differently).
 *
 * When a redaction policy is supplied (explicitly or on the event), it is
 * applied **first**, in both modes: the hashes cover the redacted text and a
 * `full_payload` copy stores only redacted text. The decision is chained in
 * `event.metadata`. With no policy, behaviour is exactly as before.
 *
 * The optional `control` fact travels through every mode unchanged —
 * redaction rewrites text, never a compliance verdict — so the signed map's
 * version and hash stay inside the chain's hashed payload.
 * @param event - the event to shape.
 * @param mode - the mode in force.
 * @param redaction - an optional policy; defaults to `event.redaction`.
 * @returns the event as it will be recorded.
 */
export function applyMode(event: AuditEvent, mode: AuditMode, redaction?: AuditRedactionPolicy): AuditEvent {
  const { input, output, redaction: eventRedaction, ...rest } = event
  const policy = redaction ?? eventRedaction
  const redacted = policy === undefined ? undefined : redactEventFields(event, policy)
  const finalInput = redacted?.input ?? input
  const finalOutput = redacted?.output ?? output
  return {
    ...rest,
    ...(input === undefined ? {} : { inputHash: sha256Hex(finalInput!) }),
    ...(output === undefined ? {} : { outputHash: sha256Hex(finalOutput!) }),
    ...(mode === 'full_payload' && input !== undefined ? { input: finalInput! } : {}),
    ...(mode === 'full_payload' && output !== undefined ? { output: finalOutput! } : {}),
    ...(redacted === undefined ? {} : { metadata: { ...event.metadata, redaction: redacted.decision } }),
  }
}
