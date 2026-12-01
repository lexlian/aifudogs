// SPDX-License-Identifier: Apache-2.0
/**
 * The detector surface: the shipped pack, the compiler, the engine.
 *
 * The module is a facade so the rest of the package imports one path while the
 * implementation is split:
 *
 * | Module | Concern |
 * |---|---|
 * | `engine.ts` | `GuardrailRule`, `GuardrailMatch`, `scan`, `redactText` |
 * | `checks.ts` | the named structural checks a rule may ask for |
 * | `compile.ts` | `RuleSpec` → `GuardrailRule`, validation, the version digest |
 * | `profile.ts` | the linear-pattern profile a rule must satisfy |
 * | `pack.ts` | the shipped rules, as data |
 */

import { scan as scanWithRules } from './engine.ts'
import { defaultRules } from './pack.ts'
import type { GuardrailMatch, GuardrailRule } from './engine.ts'

export { redactText } from './engine.ts'
export type {
  GuardrailCategory,
  GuardrailDataClass,
  GuardrailMatch,
  GuardrailRule,
  RuleExamples,
} from './engine.ts'

export { DEFAULT_RULE_PACK, defaultRules } from './pack.ts'

export { MAX_RULES, RulePackError, compileRulePack, digestOfRules, isRuleId } from './compile.ts'
export type { CompileRuleOptions, RuleSpec } from './compile.ts'

export {
  GUARDRAIL_CHECKS,
  hasDigitAndLetter,
  isCnId,
  isGuardrailCheckName,
  isIban,
  isIpv4,
  isSsn,
  isUscc,
  luhn,
} from './checks.ts'
export type { GuardrailCheckName } from './checks.ts'

export { MAX_REPEAT, MAX_SOURCE, patternRejection } from './profile.ts'

/**
 * Run every rule over one string, defaulting to the shipped pack.
 *
 * The default lives here rather than in `engine.ts`, so the engine never
 * depends on which rules ship.
 * @param text - the text to scan.
 * @param rules - the rules; defaults to {@link defaultRules}.
 * @returns the matches, in redaction order.
 */
export function scan(text: string, rules: readonly GuardrailRule[] = defaultRules()): GuardrailMatch[] {
  return scanWithRules(text, rules)
}
