// SPDX-License-Identifier: Apache-2.0
/**
 * The ABAC producer linter (D-abac-authoring).
 *
 * A rule that names an attribute the data plane never produces is dead
 * policy: it looks enforced in the console and can never fire. The linter
 * rejects that class of rule at compile time, before it reaches a bundle,
 * together with rules the data plane can prove unreachable and data classes
 * that are not part of the canonical order.
 *
 * The producer list is explicit on purpose. `data_class` has exactly one
 * producer — the Tier-A guardrail in the `request` phase — and no caller may
 * contribute it, so a rule that requires it is only meaningful when the
 * guardrail is enabled.
 */

import { DATA_CLASS_ORDER } from './abac.ts'
import type { AbacConditions, AbacRule } from './abac.ts'

/** The attributes the data plane can produce, by their authoring name. */
export const DEFAULT_ABAC_PRODUCERS = [
  'department',
  'model',
  'time',
  'dataClass',
  'application',
] as const

/** One linter finding. */
export interface AbacLintIssue {
  /** The rule the finding names. */
  readonly rule: string
  /** A stable, machine-readable code. */
  readonly code: 'no_producer' | 'unreachable' | 'unknown_data_class'
  /** The human-readable explanation. */
  readonly message: string
}

/** The options the linter takes. */
export interface LintAbacOptions {
  /** The attributes the deployment produces; defaults to the canonical set. */
  readonly producers?: readonly string[]
  /** The data classes the deployment recognises; defaults to the canonical order. */
  readonly dataClasses?: readonly string[]
}

/** The condition keys, mapped to the attribute names they read. */
const CONDITION_ATTRIBUTES: Readonly<Record<keyof AbacConditions, string>> = {
  department: 'department',
  model: 'model',
  time: 'time',
  dataClass: 'dataClass',
  application: 'application',
}

/** Whether a condition can never match, whatever the attributes. */
function isUnreachable(conditions: AbacConditions): boolean {
  if (conditions.time?.hours !== undefined && conditions.time.hours.length === 0) return true
  if (conditions.time?.days !== undefined && conditions.time.days.length === 0) return true
  if (conditions.department?.in !== undefined && conditions.department.in.length === 0) return true
  if (conditions.application?.in !== undefined && conditions.application.in.length === 0) return true
  if (conditions.model?.in !== undefined && conditions.model.in.length === 0) return true
  return false
}

/**
 * Lint a rule set.
 *
 * The linter is deterministic and side-effect free; an empty result means
 * every rule names a producer, is reachable, and uses a known data class.
 * @param rules - the rules to check.
 * @param options - the deployment's producer and data-class sets.
 * @returns the findings, in rule order.
 */
export function lintAbacRules(
  rules: readonly AbacRule[],
  options: LintAbacOptions = {},
): readonly AbacLintIssue[] {
  const producers = new Set(options.producers ?? DEFAULT_ABAC_PRODUCERS)
  const dataClasses = new Set(options.dataClasses ?? DATA_CLASS_ORDER)
  const issues: AbacLintIssue[] = []
  for (const rule of rules) {
    for (const key of Object.keys(rule.when) as (keyof AbacConditions)[]) {
      const attribute = CONDITION_ATTRIBUTES[key]
      if (attribute === undefined || !producers.has(attribute)) {
        issues.push({
          rule: rule.id,
          code: 'no_producer',
          message: `the rule reads "${String(key)}", which no phase produces`,
        })
      }
    }
    if (rule.when.dataClass !== undefined) {
      const declared = [
        ...(rule.when.dataClass.in ?? []),
        ...(rule.when.dataClass.max !== undefined ? [rule.when.dataClass.max] : []),
      ]
      for (const value of declared) {
        if (!dataClasses.has(value)) {
          issues.push({
            rule: rule.id,
            code: 'unknown_data_class',
            message: `the rule names the unknown data class "${value}"`,
          })
        }
      }
    }
    if (isUnreachable(rule.when)) {
      issues.push({
        rule: rule.id,
        code: 'unreachable',
        message: 'the rule names an empty set of values and can never match',
      })
    }
  }
  return issues
}
