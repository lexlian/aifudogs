// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-guardrail` — the Tier-A content guardrail.
 *
 * | Concern | Module |
 * |---|---|
 * | Deterministic PII and secret detectors | {@link rules/index.ts} (`pack.ts` is the data) |
 * | The bounded rolling window over streamed output | {@link window.ts} |
 * | The `egressGuard` + `streamChunk` producer | {@link plugin.ts} |
 *
 * Tier A is deterministic by design: regex and checksums, inline, under a
 * millisecond, and with no model, no vendor SDK, and no network call. That is
 * what lets the guardrail ship without a cloud moderation dependency and
 * what makes a split-across-frames pattern catchable at all.
 */

export { guardrailPlugin, guardrailToolCallDecision } from './plugin.ts'
export { normalizeGuardrailPolicy } from './policy.ts'
export type { GuardrailPolicy, GuardrailReasoningMode } from './policy.ts'
export type {
  GuardrailObservation,
  GuardrailPluginOptions,
  GuardrailPolicySettings,
  GuardrailReasoningPolicy,
  GuardrailTenantPolicy,
} from './plugin.ts'

export { defaultRules, isCnId, isUscc, luhn, redactText, scan } from './rules/index.ts'
export type {
  CompileRuleOptions,
  GuardrailCategory,
  GuardrailCheckName,
  GuardrailDataClass,
  GuardrailMatch,
  GuardrailRule,
  RuleExamples,
  RuleSpec,
} from './rules/index.ts'
export {
  DEFAULT_RULE_PACK,
  GUARDRAIL_CHECKS,
  MAX_REPEAT,
  MAX_RULES,
  MAX_SOURCE,
  RulePackError,
  compileRulePack,
  digestOfRules,
  isGuardrailCheckName,
  isRuleId,
  patternRejection,
} from './rules/index.ts'

export { DEFAULT_WINDOW_SIZE, SlidingWindow, redactChunk } from './window.ts'
export type { WindowScan } from './window.ts'
