// SPDX-License-Identifier: Apache-2.0
/**
 * The Tier 2 boundary marshalling layer.
 *
 * The host↔guest marshalling code is the security boundary — not the sandbox
 * primitive. Two of the world's most heavily engineered isolate sandboxes
 * were broken in their glue, not their primitives, in August 2026. This module
 * therefore has two hard contracts:
 *
 * 1. **A parse function never throws.** A crash in the marshaller is a host
 *    crash; malformed input must fail the request, not the process.
 * 2. **Malformed input is never "allow".** A host that cannot understand a
 *    plugin's payload treats it as an error and fails closed (the host must
 *    never assume a plugin's silence means 'allow').
 *
 * The boundary is deliberately narrow: a versioned envelope, a bounded byte
 * budget, a request view that carries no ambient authority, and a decision
 * that is one of four closed shapes.
 */

/** The protocol identifier the boundary speaks. */
export const BOUNDARY_PROTOCOL = 'aifudogs.tier2'

/** The protocol version. Any other version is refused. */
export const BOUNDARY_VERSION = 1

/** The largest envelope the boundary accepts, in bytes. */
export const BOUNDARY_MAX_BYTES = 64 * 1024

/**
 * The bounded request view a Tier 2 plugin receives.
 *
 * It deliberately carries no Cordis context, no process handle, and no
 * filesystem — a Tier 2 plugin cannot reach beyond this view.
 */
export interface Tier2RequestView {
  /** The gateway's request id. */
  readonly requestId: string
  /** The tenant the request belongs to. */
  readonly tenant: string
  /** The model being called. */
  readonly model: string
  /** The phase the request is in. */
  readonly phase: string
  /** The principal's tenant and roles, when the request is authenticated. */
  readonly principal?: {
    readonly tenant: string
    readonly roles: readonly string[]
  }
  /** The policy bundle's generation, when the gateway is policy-driven. */
  readonly policyVersion?: string
  /** The bounded body the phase is inspecting. */
  readonly body: unknown
}

/** What a Tier 2 plugin decides about a request. */
export type Tier2Decision =
  | { action: 'allow' }
  | { action: 'redact'; field: string; value: string }
  | { action: 'block'; reason: string }
  | { action: 'error'; code: string; message: string }

/** The envelope both sides of the boundary speak. */
export interface BoundaryEnvelope {
  /** Always `aifudogs.tier2`. */
  readonly protocol: typeof BOUNDARY_PROTOCOL
  /** Always {@link BOUNDARY_VERSION}. */
  readonly version: typeof BOUNDARY_VERSION
  /** The envelope's payload. */
  readonly payload: unknown
}

/**
 * Encode a request view for the boundary.
 * @param view - the bounded view.
 * @returns the envelope's canonical JSON.
 */
export function encodeRequestView(view: Tier2RequestView): string {
  const envelope: BoundaryEnvelope = { protocol: BOUNDARY_PROTOCOL, version: BOUNDARY_VERSION, payload: view }
  const serialized = JSON.stringify(envelope)
  const bytes = new TextEncoder().encode(serialized)
  if (bytes.byteLength > BOUNDARY_MAX_BYTES) {
    throw new Error(`aifudogs: the tier 2 request view exceeds the ${BOUNDARY_MAX_BYTES}-byte boundary`)
  }
  return serialized
}

/**
 * Parse an envelope without throwing.
 *
 * A malformed envelope returns `null` — the caller fails the request. This is
 * the security boundary: it must never crash the host.
 * @param raw - the wire bytes.
 * @returns the envelope, or `null` when the input is malformed.
 */
export function decodeEnvelope(raw: string | Uint8Array): BoundaryEnvelope | null {
  if (typeof raw === 'string') {
    if (raw.length > BOUNDARY_MAX_BYTES) return null
  } else {
    if (raw.byteLength > BOUNDARY_MAX_BYTES) return null
    raw = new TextDecoder().decode(raw)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const envelope = parsed as Partial<BoundaryEnvelope>
  if (envelope.protocol !== BOUNDARY_PROTOCOL) return null
  if (envelope.version !== BOUNDARY_VERSION) return null
  return { protocol: BOUNDARY_PROTOCOL, version: BOUNDARY_VERSION, payload: envelope.payload }
}

/**
 * Parse a Tier 2 decision without throwing, failing closed on any malformed
 * input.
 *
 * The four decisions are closed shapes; anything else is treated as an error,
 * never as "allow".
 * @param raw - the wire bytes.
 * @returns the decision.
 */
export function parseDecision(raw: string | Uint8Array): Tier2Decision {
  const envelope = decodeEnvelope(raw)
  if (envelope === null) {
    return { action: 'error', code: 'malformed_envelope', message: 'the tier 2 payload is not a valid envelope' }
  }
  const decision = envelope.payload
  if (typeof decision !== 'object' || decision === null) {
    return { action: 'error', code: 'malformed_decision', message: 'the tier 2 payload is not an object' }
  }
  const value = decision as Partial<Tier2Decision>
  switch (value.action) {
    case 'allow':
      return { action: 'allow' }
    case 'block':
      if (typeof value.reason === 'string') return { action: 'block', reason: value.reason }
      return { action: 'error', code: 'malformed_decision', message: 'a block decision needs a string reason' }
    case 'redact':
      if (typeof value.field === 'string' && typeof value.value === 'string') {
        return { action: 'redact', field: value.field, value: value.value }
      }
      return { action: 'error', code: 'malformed_decision', message: 'a redact decision needs string field and value' }
    case 'error':
      return {
        action: 'error',
        code: typeof value.code === 'string' ? value.code : 'unspecified',
        message: typeof value.message === 'string' ? value.message : 'unspecified plugin error',
      }
    default:
      return { action: 'error', code: 'unknown_action', message: `"${String(value.action)}" is not a tier 2 decision` }
  }
}
