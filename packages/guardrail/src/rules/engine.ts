// SPDX-License-Identifier: Apache-2.0
/**
 * The detector engine: what a compiled rule is, how one string is scanned, and
 * how matches are masked.
 *
 * This module knows nothing about *which* rules ship. The detectors live in
 * `pack.ts` as declarative data and are compiled by `compile.ts`, so a
 * deployment can extend the rule set without editing the engine (the pack is
 * data, the validation is code).
 *
 * Every borrowed pattern must be **linear** over the input: bounded repetition,
 * no nested unbounded quantifiers, no backreference. A regex that can backtrack
 * catastrophically is a denial-of-service vector on a stream the gateway does
 * not control, which is the same rule the SSE scanner follows. A shipped
 * pack is checked against that profile at compile time (`profile.ts`); the
 * engine cannot enforce it for a caller that constructs `GuardrailRule`
 * objects by hand.
 */

/**
 * A detector category.
 *
 * The **set** of categories is declared by the pack — `pii` and `secret` in the
 * shipped pack — and the shape is validated by `isGuardrailCategory`
 * (`@aifudogs/gateway-plugin`). Nothing in the engine enumerates them.
 */
export type GuardrailCategory = string

/** The data class a rule's hit implies (D-abac-authoring). */
export type GuardrailDataClass = 'public' | 'confidential' | 'restricted'

/** The examples a rule ships for its corpus. */
export interface RuleExamples {
  /** Strings the rule must match. */
  readonly matches: readonly string[]
  /** Strings the rule must not match. */
  readonly ignores: readonly string[]
}

/** One deterministic detector. */
export interface GuardrailRule {
  /** The rule's stable id, e.g. `pii.email`. It reaches the audit record. */
  readonly id: string
  /** The rule's category. */
  readonly category: GuardrailCategory
  /** What the rule detects, for the operator reading the policy. */
  readonly description: string
  /**
   * The pattern. Compiled rules already carry the `g` flag. `matchAll` clones
   * the regexp on each scan and never mutates the source's `lastIndex`, so one
   * scan cannot change what the next sees.
   */
  readonly pattern: RegExp
  /**
   * Rejects a syntactic match that is not a real hit.
   * @param value - the matched text.
   * @returns whether the match counts.
   */
  readonly accepts?: (value: string) => boolean
  /**
   * The data class this rule's hit implies.
   *
   * Absent means the category default: a `secret` hit is `restricted`, any
   * other hit `confidential` (residency). A deployment whose
   * own family is more sensitive declares it on the rule.
   */
  readonly dataClass?: GuardrailDataClass
  /**
   * A positive and a negative sample for the rule.
   *
   * It travels with the compiled rule so `verify:rules` can check the shipped
   * corpus without parsing the specifications again.
   */
  readonly examples?: RuleExamples
}

/** One match a rule made. */
export interface GuardrailMatch {
  /** The rule that matched. */
  readonly ruleId: string
  /** The rule's category. */
  readonly category: GuardrailCategory
  /** Start offset in the inspected text (inclusive). */
  readonly start: number
  /** End offset in the inspected text (exclusive). */
  readonly end: number
  /** The matched text. */
  readonly value: string
}

/**
 * Global versions of non-global patterns, compiled once per pattern object.
 *
 * A rule from {@link compileRulePack} already carries `g` and is returned
 * unchanged, so the shipped pack allocates nothing here. A caller that builds a
 * `GuardrailRule` by hand with a non-global regexp is normalized once and then
 * reused across scans — `matchAll` rejects a non-global pattern, and cloning it
 * on every scan was the cost this removes.
 */
const GLOBAL_PATTERNS = new WeakMap<RegExp, RegExp>()

/** The pattern as a global regexp `matchAll` accepts, compiled at most once. */
function globalPattern(pattern: RegExp): RegExp {
  if (pattern.global) return pattern
  let cached = GLOBAL_PATTERNS.get(pattern)
  if (cached === undefined) {
    cached = new RegExp(pattern.source, `${pattern.flags}g`)
    GLOBAL_PATTERNS.set(pattern, cached)
  }
  return cached
}

/**
 * Run every rule over one string.
 *
 * The matches are sorted by start offset, then longest-first, so a caller that
 * redacts them in order masks the widest span rather than a fragment of it.
 * @param text - the text to scan.
 * @param rules - the rules to run. Pass `defaultRules()` for the shipped pack.
 * @returns the matches, in redaction order.
 */
export function scan(text: string, rules: readonly GuardrailRule[]): GuardrailMatch[] {
  if (text.length === 0) return []
  const matches: GuardrailMatch[] = []
  for (const rule of rules) {
    for (const match of text.matchAll(globalPattern(rule.pattern))) {
      const value = match[0]
      if (value.length === 0) continue
      if (rule.accepts !== undefined && !rule.accepts(value)) continue
      const start = match.index ?? 0
      matches.push({ ruleId: rule.id, category: rule.category, start, end: start + value.length, value })
    }
  }
  matches.sort((left, right) => left.start - right.start || right.end - left.end)
  return matches
}

/**
 * Mask every match in a whole string.
 *
 * Overlapping matches are merged, so a short rule inside a long hit cannot
 * leave a fragment of the secret behind. The placeholder names the rule that
 * caused the redaction, which is what a reviewer needs.
 * @param text - the text to redact.
 * @param matches - the matches, from {@link scan}.
 * @returns the text with each matched span replaced.
 */
export function redactText(text: string, matches: readonly GuardrailMatch[]): string {
  if (matches.length === 0) return text
  const spans = mergeSpans(matches)
  let output = ''
  let cursor = 0
  for (const span of spans) {
    if (span.start < cursor) continue
    output += text.slice(cursor, span.start)
    output += `[REDACTED:${span.ruleId}]`
    cursor = span.end
  }
  return output + text.slice(cursor)
}

/** One merged, non-overlapping span. */
interface Span {
  start: number
  end: number
  ruleId: string
}

/** Merge overlapping and touching matches into disjoint spans. */
function mergeSpans(matches: readonly GuardrailMatch[]): Span[] {
  const sorted = [...matches].sort((left, right) => left.start - right.start || right.end - left.end)
  const spans: Span[] = []
  for (const match of sorted) {
    const last = spans[spans.length - 1]
    if (last !== undefined && match.start < last.end) {
      if (match.end > last.end) last.end = match.end
      continue
    }
    spans.push({ start: match.start, end: match.end, ruleId: match.ruleId })
  }
  return spans
}
