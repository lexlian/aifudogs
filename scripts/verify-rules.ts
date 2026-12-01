// SPDX-License-Identifier: Apache-2.0
/**
 * The guardrail rule-pack gate.
 *
 * The shipped detectors are declarative `RuleSpec` data (`pack.ts`), compiled
 * into `GuardrailRule` objects that carry their own corpus in `examples`. A
 * detector whose declared match does not fire, or whose declared ignore does
 * fire, is a detector nobody has measured — and a duplicate or malformed id is
 * a rule that cannot be referred to from a policy. This gate checks every rule
 * against its own examples; the pinned digest stays in the unit test
 * (`packages/guardrail/tests/rule-pack.spec.ts`), because a deliberate
 * rule change is expected to move it.
 *
 * Usage:
 *   node scripts/verify-rules.ts
 */

import { fileURLToPath } from 'node:url'
import {
  defaultRules,
  digestOfRules,
  isRuleId,
  scan,
} from '@aifudogs/gateway-guardrail'
import type { GuardrailRule } from '@aifudogs/gateway-guardrail'
import { isGuardrailCategory } from '@aifudogs/gateway-plugin'

/** Quote an example so a newline or a quote is visible in the failure. */
function quoted(value: string): string {
  return JSON.stringify(value)
}

/**
 * Validate a rule pack's structure and its declared corpus.
 * @param rules - the compiled rules to check.
 * @returns one human-readable problem per fault; empty when the pack is valid.
 */
export function checkRulePack(rules: readonly GuardrailRule[]): string[] {
  const problems: string[] = []
  const seen = new Set<string>()

  for (const rule of rules) {
    if (seen.has(rule.id)) {
      problems.push(`${rule.id}: the id is declared more than once`)
    }
    seen.add(rule.id)

    if (!isRuleId(rule.id)) {
      problems.push(`${rule.id}: not a well-formed rule id`)
    }
    if (!isGuardrailCategory(rule.category)) {
      problems.push(`${rule.id}: ${quoted(rule.category)} is not a well-formed category`)
    }

    if (rule.examples === undefined) {
      problems.push(`${rule.id}: declares no examples`)
      continue
    }
    if (rule.examples.matches.length === 0) {
      problems.push(`${rule.id}: declares no match example`)
    }
    if (rule.examples.ignores.length === 0) {
      problems.push(`${rule.id}: declares no ignore example`)
    }

    for (const example of rule.examples.matches) {
      if (!scan(example, rules).some(match => match.ruleId === rule.id)) {
        problems.push(`${rule.id}: the match example ${quoted(example)} does not fire the rule`)
      }
    }
    for (const example of rule.examples.ignores) {
      if (scan(example, rules).some(match => match.ruleId === rule.id)) {
        problems.push(`${rule.id}: the ignore example ${quoted(example)} fires the rule`)
      }
    }
  }

  return problems
}

/** Run the gate over the shipped pack. */
function main(): void {
  const rules = defaultRules()
  const problems = checkRulePack(rules)

  if (problems.length > 0) {
    console.error(`✗ the guardrail rule pack is invalid (${problems.length} problems):`)
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exitCode = 1
    return
  }

  console.log(`✓ the guardrail rule pack is valid (${rules.length} rules, ${digestOfRules(rules)})`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
}
