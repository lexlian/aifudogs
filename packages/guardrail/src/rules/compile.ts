// SPDX-License-Identifier: Apache-2.0
/**
 * The rule compiler: declarative `RuleSpec` data in, runnable detectors out.
 *
 * The division is deliberate — **the pack is data, the validation is code**
 * A deployment can add a pattern, name a built-in check and
 * declare the data class a hit implies; it cannot supply a function, so an
 * operator rule can never execute arbitrary code on the request path.
 *
 * Every fault is a {@link RulePackError} carrying the field, what was expected
 * and what arrived, so the composition root can turn it into a `StartupError`
 * that names the file and the line of the rule file (degrade visibly).
 */

import { createHash } from 'node:crypto'
import { isGuardrailCategory } from '@aifudogs/gateway-plugin'
import { GUARDRAIL_CHECKS, isGuardrailCheckName } from './checks.ts'
import type { GuardrailCheckName } from './checks.ts'
import type { GuardrailDataClass, GuardrailRule, RuleExamples } from './engine.ts'
import { MAX_SOURCE, patternRejection } from './profile.ts'

/** The most rules one compiled pack may carry. */
export const MAX_RULES = 256

/** The longest description a rule may carry. */
const MAX_DESCRIPTION = 240

/** A rule id: dot-separated lowercase segments, e.g. `pii.cn-id-card`. */
const RULE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/

/** The data classes a rule may declare. */
const DATA_CLASSES: readonly GuardrailDataClass[] = ['public', 'confidential', 'restricted']

/**
 * One detector as data.
 *
 * The shipped pack is {@link DEFAULT_RULE_PACK}; a deployment extends it through
 * `guardrail.rules.file`.
 */
export interface RuleSpec {
  /** Stable id, e.g. `pii.email`. It reaches the audit record and the metrics. */
  readonly id: string
  /** The detector family the mode matrix keys on. */
  readonly category: string
  /** What the rule detects, for the operator reading the policy. */
  readonly description: string
  /** The pattern source, without delimiters. */
  readonly pattern: string
  /** The only flag a pack may add is case-insensitivity; `g` is always set. */
  readonly flags?: 'i'
  /** Structural checks the match must pass, by name. */
  readonly checks?: readonly GuardrailCheckName[]
  /** The data class a hit implies; absent means the category default. */
  readonly dataClass?: GuardrailDataClass
  /** A positive and a negative sample, used by `verify:rules`. */
  readonly examples?: RuleExamples
}

/** The options a compilation carries. */
export interface CompileRuleOptions {
  /** The subject the errors name, e.g. `guardrail.rules.file`. */
  readonly subject?: string
  /** The most rules accepted; defaults to {@link MAX_RULES}. */
  readonly maxRules?: number
}

/** A rule pack that cannot be compiled. */
export class RulePackError extends Error {
  /** The dotted field at fault, e.g. `rules[3].checks[0]`. */
  readonly field: string
  /** What the build accepts there. */
  readonly expected: string
  /** What arrived. */
  readonly received: string

  constructor(field: string, cause: string, expected: string, received: string) {
    super(`${cause} (${field})`)
    this.name = 'RulePackError'
    this.field = field
    this.expected = expected
    this.received = received
  }
}

/** Throw a {@link RulePackError} unless the candidate is a non-empty string. */
function stringAt(value: unknown, field: string, expected: string, max = MAX_SOURCE): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RulePackError(field, 'expected a non-empty string', expected, typeof value)
  }
  if (value.length > max) {
    throw new RulePackError(field, `expected at most ${max} characters`, expected, `${value.length} characters`)
  }
  return value
}

/** Validate and normalize one spec. */
function compileRule(spec: unknown, index: number): GuardrailRule {
  const at = `rules[${index}]`
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
    throw new RulePackError(at, 'expected a rule object', 'an object with id, category, description and pattern', typeof spec)
  }
  const source = spec as Record<string, unknown>
  const id = stringAt(source['id'], `${at}.id`, 'a namespaced id such as pii.email', 120)
  if (!RULE_ID.test(id)) {
    throw new RulePackError(
      `${at}.id`,
      `the rule id "${id}" is not namespaced`,
      'lowercase dot-separated segments, e.g. pii.email',
      id,
    )
  }
  if (!isGuardrailCategory(source['category'])) {
    throw new RulePackError(
      `${at}.category`,
      `the rule category "${String(source['category'])}" is not a detector family`,
      'lowercase letters, digits and dashes, starting with a letter',
      String(source['category']),
    )
  }
  const category = source['category']
  const description = stringAt(source['description'], `${at}.description`, 'a short sentence', MAX_DESCRIPTION)
  const patternText = stringAt(source['pattern'], `${at}.pattern`, 'a regular-expression source', MAX_SOURCE)
  const rejection = patternRejection(patternText)
  if (rejection !== undefined) {
    throw new RulePackError(`${at}.pattern`, rejection, 'a linear pattern from the accepted profile', patternText)
  }
  if (source['flags'] !== undefined && source['flags'] !== 'i') {
    throw new RulePackError(`${at}.flags`, 'the only accepted flag is "i"', '"i" or absent', String(source['flags']))
  }
  let pattern: RegExp
  try {
    pattern = new RegExp(patternText, `${source['flags'] === 'i' ? 'i' : ''}g`)
  } catch (error) {
    throw new RulePackError(
      `${at}.pattern`,
      `the pattern does not compile: ${error instanceof Error ? error.message : String(error)}`,
      'a valid regular expression',
      patternText,
    )
  }

  let checks: readonly GuardrailCheckName[] = []
  if (source['checks'] !== undefined) {
    if (!Array.isArray(source['checks'])) {
      throw new RulePackError(`${at}.checks`, 'expected an array of check names', 'an array', typeof source['checks'])
    }
    checks = source['checks'].map((name, position) => {
      if (!isGuardrailCheckName(name)) {
        throw new RulePackError(
          `${at}.checks[${position}]`,
          `the check "${String(name)}" is not one this build implements`,
          Object.keys(GUARDRAIL_CHECKS).join(', '),
          String(name),
        )
      }
      return name
    })
    if (new Set(checks).size !== checks.length) {
      throw new RulePackError(`${at}.checks`, 'the checks repeat', 'each check at most once', checks.join(', '))
    }
  }

  let dataClass: GuardrailDataClass | undefined
  if (source['dataClass'] !== undefined) {
    if (!DATA_CLASSES.includes(source['dataClass'] as GuardrailDataClass)) {
      throw new RulePackError(
        `${at}.dataClass`,
        `"${String(source['dataClass'])}" is not a data class`,
        DATA_CLASSES.join(', '),
        String(source['dataClass']),
      )
    }
    dataClass = source['dataClass'] as GuardrailDataClass
  }

  const examples = source['examples'] === undefined ? undefined : examplesOf(source['examples'], at)
  const named = checks.map(name => GUARDRAIL_CHECKS[name])
  return Object.freeze({
    id,
    category,
    description,
    pattern,
    ...(named.length === 0 ? {} : { accepts: (value: string) => named.every(check => check(value)) }),
    ...(dataClass === undefined ? {} : { dataClass }),
    ...(examples === undefined ? {} : { examples }),
  })
}

/** Validate the optional example corpus. */
function examplesOf(value: unknown, at: string): RuleExamples {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RulePackError(`${at}.examples`, 'expected an example corpus', '{ matches: [...], ignores: [...] }', typeof value)
  }
  const corpus = value as Record<string, unknown>
  const list = (key: 'matches' | 'ignores'): readonly string[] => {
    const entries = corpus[key]
    if (!Array.isArray(entries) || entries.some(entry => typeof entry !== 'string')) {
      throw new RulePackError(`${at}.examples.${key}`, 'expected an array of strings', 'string[]', typeof entries)
    }
    return Object.freeze([...(entries as string[])])
  }
  return Object.freeze({ matches: list('matches'), ignores: list('ignores') })
}

/**
 * Compile a declarative pack into runnable detectors.
 *
 * @param specs - the rules, in the order they should be tried.
 * @param options - the error subject and the rule-count ceiling.
 * @returns the compiled rules, frozen.
 * @throws {RulePackError} for any field the build cannot honour.
 */
export function compileRulePack(
  specs: readonly RuleSpec[],
  options: CompileRuleOptions = {},
): readonly GuardrailRule[] {
  const subject = options.subject ?? 'the rule pack'
  if (!Array.isArray(specs)) {
    throw new RulePackError(subject, 'expected a list of rules', 'an array', typeof specs)
  }
  if (specs.length === 0) {
    throw new RulePackError(subject, 'the pack is empty', 'at least one rule', '0 rules')
  }
  const max = options.maxRules ?? MAX_RULES
  if (specs.length > max) {
    throw new RulePackError(subject, `the pack carries more than ${max} rules`, `at most ${max} rules`, `${specs.length} rules`)
  }
  const rules: GuardrailRule[] = []
  const seen = new Set<string>()
  specs.forEach((spec, index) => {
    const rule = compileRule(spec, index)
    if (seen.has(rule.id)) {
      throw new RulePackError(`rules[${index}].id`, `the rule id "${rule.id}" is declared twice`, 'unique ids', rule.id)
    }
    seen.add(rule.id)
    rules.push(rule)
  })
  return Object.freeze(rules)
}

/**
 * A stable digest of a rule set.
 *
 * It reaches every decision as `policyVersion`, so an auditor can tell a rule
 * change from a policy change. Identity is the id, the
 * pattern and the declared data class; the description is documentation and
 * does not move the version.
 * @param rules - the compiled rules.
 * @returns `rules-v1:<12 hex characters>`.
 */
export function digestOfRules(rules: readonly GuardrailRule[]): string {
  const hash = createHash('sha256')
  for (const rule of [...rules].sort((left, right) => left.id.localeCompare(right.id))) {
    hash.update(`${rule.id}\u0000${rule.pattern.source}\u0000${rule.pattern.flags}\u0000`)
    if (rule.dataClass !== undefined) hash.update(`class=${rule.dataClass}`)
  }
  return `rules-v1:${hash.digest('hex').slice(0, 12)}`
}

/** Whether a value is a well-formed rule id. */
export function isRuleId(value: unknown): value is string {
  return typeof value === 'string' && RULE_ID.test(value)
}
