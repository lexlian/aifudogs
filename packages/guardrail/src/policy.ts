// SPDX-License-Identifier: Apache-2.0
/**
 * The content-egress guardrail policy, and the one validator for it.
 *
 * This is the document the control plane stores and serves in the signed
 * bundle, and the one the data plane's `gateway.config.yaml` carries under
 * `guardrail:` (D-C06-2, D-C06-3, D-C06-5, D-C06-8). The
 * validator lives here because the component owns the policy shape: the
 * control plane applies it on write, the data plane applies it again when it
 * installs a bundle, and the two planes therefore cannot disagree about a mode
 * or a category.
 *
 * The CLI's YAML reader keeps its own `StartupError` messages for the same
 * rules — a config fault is a startup diagnostic, not an API error — but it
 * imports the grammar from `@aifudogs/gateway-plugin` so it has one home. The
 * mode grammar likewise comes from that one `GUARDRAIL_MODES` tuple: this
 * module neither re-enumerates the four modes nor keeps a second reasoning
 * subset — `modeOf` and the reasoning validator both gate on the owner,
 * and `guardrail/tests/mode-taxonomy.spec.ts` pins them to the component doc.
 *
 * `redact` and `block-and-review` are refused with a named error: the first was
 * renamed `revise`, and the second promises a review queue the product does not
 * ship (D-C06-4). A changed public option fails loudly instead of silently
 * changing meaning.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import { GUARDRAIL_MODES, isGuardrailCategory, isGuardrailMode } from '@aifudogs/gateway-plugin'
import type { GuardrailMode } from '@aifudogs/gateway-plugin'
import type { GuardrailPolicySettings } from './plugin.ts'

/**
 * The reasoning-channel modes: the one grammar minus `revise`.
 *
 * Derived from `GUARDRAIL_MODES` rather than written a second time, so a change
 * to the owner flows here. `revise` is excluded because a streamed reasoning
 * channel cannot be revised after earlier deltas have left (D-C06-5).
 */
export const GUARDRAIL_REASONING_MODES = GUARDRAIL_MODES.filter(
  (mode): mode is Exclude<GuardrailMode, 'revise'> => mode !== 'revise',
)

/** The reasoning-channel modes. */
export type GuardrailReasoningMode = (typeof GUARDRAIL_REASONING_MODES)[number]

/**
 * Test whether a value is a reasoning-channel mode.
 * @param value - the candidate.
 * @returns whether the one grammar accepts it and it is not `revise`.
 */
export function isGuardrailReasoningMode(value: unknown): value is GuardrailReasoningMode {
  return isGuardrailMode(value) && value !== 'revise'
}

/**
 * The policy document.
 *
 * The same shape the runtime resolves (`GuardrailPolicySettings`); the alias
 * exists because a stored, validated document and a live policy are different
 * roles for one contract.
 */
export type GuardrailPolicy = GuardrailPolicySettings

/**
 * Validate one mode.
 * @param value - the candidate.
 * @param where - the dotted location, for the error message.
 * @returns the accepted mode.
 * @throws {GatewayError} `invalid_request` for `redact`, `block-and-review`, or
 * an unknown value.
 */
function modeOf(value: unknown, where: string): GuardrailMode {
  if (value === 'redact') {
    throw new GatewayError('invalid_request', `the guardrail mode "redact" was renamed to "revise" (${where})`, {
      field: where,
      expected: 'monitor, revise, block, or off',
    })
  }
  if (value === 'block-and-review') {
    throw new GatewayError(
      'invalid_request',
      `the guardrail mode "block-and-review" is not available: the review queue is deferred (D-C06-4) (${where})`,
      { field: where, expected: 'monitor, revise, block, or off' },
    )
  }
  if (!isGuardrailMode(value)) {
    throw new GatewayError('invalid_request', `the guardrail mode "${String(value)}" is not one this build supports (${where})`, {
      field: where,
      expected: 'monitor, revise, block, or off',
    })
  }
  return value
}

/** Validate a category map. */
function categoriesOf(value: unknown, where: string): Readonly<Record<string, GuardrailMode>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GatewayError('invalid_request', `${where} must be an object keyed by detector family`, { field: where })
  }
  const out: Record<string, GuardrailMode> = {}
  for (const [category, mode] of Object.entries(value as Record<string, unknown>)) {
    if (!isGuardrailCategory(category)) {
      throw new GatewayError(
        'invalid_request',
        `the guardrail category "${category}" is not a detector family name (${where})`,
        {
          field: `${where}.${category}`,
          expected: 'lowercase letters, digits and dashes, starting with a letter',
        },
      )
    }
    out[category] = modeOf(mode, `${where}.${category}`)
  }
  return out
}

/**
 * Validate and normalize a guardrail policy document.
 *
 * Absent fields are dropped rather than defaulted, so the stored document stays
 * the operator's intent and the data plane applies its own documented defaults
 * (`monitor`).
 * @param input - the request body, a YAML section or a bundle section.
 * @returns the normalized policy.
 * @throws {GatewayError} `invalid_request` for any value the build cannot honour.
 */
export function normalizeGuardrailPolicy(input: unknown): GuardrailPolicy {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new GatewayError('invalid_request', 'the guardrail policy must be an object')
  }
  const body = input as Record<string, unknown>
  const mode = body.mode === undefined ? undefined : modeOf(body.mode, 'mode')
  const categories = body.categories === undefined ? undefined : categoriesOf(body.categories, 'categories')

  let tenants: GuardrailPolicy['tenants']
  if (body.tenants !== undefined) {
    if (typeof body.tenants !== 'object' || body.tenants === null || Array.isArray(body.tenants)) {
      throw new GatewayError('invalid_request', 'tenants must be an object keyed by tenant id', { field: 'tenants' })
    }
    const normalized: Record<string, { mode?: GuardrailMode; categories?: Readonly<Record<string, GuardrailMode>> }> = {}
    for (const [tenant, policy] of Object.entries(body.tenants as Record<string, unknown>)) {
      if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
        throw new GatewayError('invalid_request', `tenants.${tenant} must be an object`, { field: `tenants.${tenant}` })
      }
      const entry = policy as Record<string, unknown>
      normalized[tenant] = {
        ...(entry.mode === undefined ? {} : { mode: modeOf(entry.mode, `tenants.${tenant}.mode`) }),
        categories: categoriesOf(entry.categories, `tenants.${tenant}.categories`),
      }
    }
    tenants = normalized
  }

  let reasoning: { mode?: GuardrailReasoningMode } | undefined
  if (body.reasoning !== undefined) {
    if (typeof body.reasoning !== 'object' || body.reasoning === null || Array.isArray(body.reasoning)) {
      throw new GatewayError('invalid_request', 'reasoning must be an object', { field: 'reasoning' })
    }
    const candidate = (body.reasoning as Record<string, unknown>).mode
    if (candidate !== undefined && !isGuardrailReasoningMode(candidate)) {
      throw new GatewayError(
        'invalid_request',
        `the reasoning policy "${String(candidate)}" is not one this build supports`,
        { field: 'reasoning.mode', expected: 'monitor, block, or off' },
      )
    }
    reasoning = candidate === undefined ? {} : { mode: candidate }
  }

  let windowSize: number | undefined
  if (body.windowSize !== undefined) {
    if (typeof body.windowSize !== 'number' || !Number.isInteger(body.windowSize) || body.windowSize < 0) {
      throw new GatewayError('invalid_request', 'the guardrail window must be a non-negative integer', {
        field: 'windowSize',
      })
    }
    windowSize = body.windowSize
  }

  return {
    ...(mode === undefined ? {} : { mode }),
    ...(categories === undefined ? {} : { categories }),
    ...(tenants === undefined ? {} : { tenants }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(windowSize === undefined ? {} : { windowSize }),
  }
}
