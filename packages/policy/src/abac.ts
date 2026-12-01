// SPDX-License-Identifier: Apache-2.0
/**
 * The ABAC rule set.
 *
 * RBAC answers *who may do what*. ABAC answers *under which conditions*, and
 * it is the layer that carries the rules the product is actually sold on:
 *
 * | Attribute | Example rule |
 * |---|---|
 * | `department` | Only team X may use the flagship tier |
 * | `model` | Deny `*-image` models for the legal department |
 * | `time` | Batch-only outside business hours |
 * | `data_class` | Requests carrying restricted data must route in-region |
 * | `application` | App A may not call the embeddings endpoint |
 *
 * **The combination rule.** RBAC is necessary and ABAC refines: a request
 * must first be permitted by a role, and then the ABAC layer may narrow it.
 * ABAC never grants what RBAC denied.
 *
 * **The two kinds of rule.**
 *
 * - A **forbid** rule is a restriction. It denies the action when its
 *   conditions match. A rule that names no action restricts every action.
 * - A **permit** rule is a grant. It is *exclusive* when the action it names
 *   is allowlist-governed: only a request matching an exclusive permit is
 *   allowed, so "only engineering may chat" means what it says — a sales
 *   request against an engineering-only permit is denied, not waved through
 *   because no rule happened to match it.
 *
 * A non-exclusive permit does not restrict anything; it names the grants a
 * policy author intends, and the decision reports it as the rule that
 * allowed the request.
 *
 * **Absent attributes.** A condition matches only when the attribute is
 * present and satisfies it. A request with no department does not satisfy
 * `department: { in: ['engineering'] }`, and it does not satisfy
 * `department: { notIn: ['engineering'] }` either — an absent attribute
 * establishes nothing.
 *
 * An action no rule names is not governed: the ABAC layer stays out of it.
 */

import type {
  Action,
  AuthorizationDecision,
  AuthorizationRequest,
  ResourceKind,
} from './types.ts'

/** The data classes, from least to most sensitive. */
export const DATA_CLASS_ORDER = ['public', 'internal', 'confidential', 'restricted'] as const

/** One data class. */
export type DataClass = (typeof DATA_CLASS_ORDER)[number]

/** A set-membership condition. */
export interface SetCondition {
  /** The values that match. */
  readonly in?: readonly string[]
  /** The values that do not match. */
  readonly notIn?: readonly string[]
}

/** A model condition. */
export interface ModelCondition extends SetCondition {
  /** The model id starts with this prefix. */
  readonly prefix?: string
}

/** A time-of-day condition. */
export interface TimeCondition {
  /** The half-open hour ranges `[from, to)` the request must fall inside. */
  readonly hours?: readonly (readonly [number, number])[]
  /** The weekdays the request may fall on, `0` being Sunday. */
  readonly days?: readonly number[]
  /** The IANA timezone the hours and days are expressed in. */
  readonly timezone?: string
}

/** A data-class condition. */
export interface DataClassCondition {
  /** The data classes that match. */
  readonly in?: readonly string[]
  /** The highest data class that matches. */
  readonly max?: string
}

/** Every condition a rule may carry. A rule with no condition matches every request. */
export interface AbacConditions {
  /** The department the request acts in. */
  readonly department?: SetCondition
  /** The model the request names. */
  readonly model?: ModelCondition
  /** When the request happens. */
  readonly time?: TimeCondition
  /** The data class the request carries. */
  readonly dataClass?: DataClassCondition
  /** The application the request comes from. */
  readonly application?: SetCondition
}

/** One ABAC rule. */
export interface AbacRule {
  /** The rule's id; it appears in the decision and in the audit record. */
  readonly id: string
  /** Whether the rule permits or forbids. */
  readonly effect: 'permit' | 'forbid'
  /** The conditions the rule applies under. */
  readonly when: AbacConditions
  /**
   * The actions the rule governs.
   *
   * A rule that names its actions applies only to those. A rule that names
   * no action applies to every action.
   */
  readonly actions?: readonly Action[]
  /**
   * Whether the rule makes its actions allowlist-governed.
   *
   * Only meaningful on a `permit` rule: the named actions then require a
   * matching permit. This is how "only team X may use the flagship tier" is
   * written.
   */
  readonly exclusive?: boolean
}

/** The ABAC half of a policy. */
export interface AbacPolicy {
  /** The rules. */
  readonly rules: readonly AbacRule[]
}

/** The attributes a rule is evaluated against. */
export interface AbacAttributes {
  /** The department the request acts in. */
  readonly department?: string
  /** The model the request names. */
  readonly model?: string
  /** The data class the request carries. */
  readonly dataClass?: string
  /** The application the request comes from. */
  readonly application?: string
  /** The hour of the request, in the rule's timezone. */
  readonly hour?: number
  /** The weekday of the request, `0` being Sunday. */
  readonly weekday?: number
}

/**
 * Resolve the attributes a request carries.
 *
 * The department and the application are resolved from the **subject's**
 * scope, falling back to the resource's scope. That fallback is what lets an
 * organization-level principal act inside a team's subtree without losing
 * the team's attributes.
 * @param request - the request.
 * @param timezone - the timezone the time attributes are expressed in.
 * @returns the attributes.
 */
export function abacAttributes(request: AuthorizationRequest, timezone = 'UTC'): AbacAttributes {
  const subjectScope = request.subject.scope
  const resourceScope = request.resource.scope
  const department = subjectScope.departmentId ?? resourceScope.departmentId
  const application = subjectScope.applicationId ?? resourceScope.applicationId
  const model = request.context.model ?? request.resource.attributes.model
  const dataClass = request.context.dataClass ?? request.resource.attributes.data_class
  const { hour, weekday } = localTime(request.context.at, timezone)
  return {
    ...(department !== undefined ? { department } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(dataClass !== undefined ? { dataClass } : {}),
    ...(application !== undefined ? { application } : {}),
    hour,
    weekday,
  }
}

/** The formatters, one per timezone; constructing one per rule is pure waste. */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

/** The cached formatter for a timezone. */
function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = FORMATTERS.get(timezone)
  if (cached !== undefined) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    hourCycle: 'h23',
    weekday: 'short',
  })
  FORMATTERS.set(timezone, formatter)
  return formatter
}

/**
 * The hour and weekday of a moment, in a timezone.
 *
 * `Intl.DateTimeFormat` does the calendar work, so the rule's timezone is
 * honoured without a date library. A timezone the runtime does not know
 * falls back to UTC rather than throwing: a policy must not become
 * unevaluable because of a typo in a rule.
 * @param at - the moment.
 * @param timezone - the IANA timezone.
 * @returns the hour and the weekday.
 */
export function localTime(at: Date, timezone: string): { hour: number; weekday: number } {
  try {
    const formatter = formatterFor(timezone)
    const parts = formatter.formatToParts(at)
    const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0')
    const weekdayName = parts.find(part => part.type === 'weekday')?.value ?? 'Sun'
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const weekday = Math.max(0, weekdays.indexOf(weekdayName))
    return { hour, weekday }
  } catch {
    return localTime(at, 'UTC')
  }
}

/** Whether a set condition matches a value. */
function matchesSet(condition: SetCondition, value: string | undefined): boolean {
  // An absent attribute establishes nothing: neither membership nor
  // exclusion. A rule that needs the attribute says so by requiring it.
  if (value === undefined) return false
  if (condition.in !== undefined && !condition.in.includes(value)) return false
  if (condition.notIn !== undefined && condition.notIn.includes(value)) return false
  return true
}

/** Whether a model condition matches a value. */
function matchesModel(condition: ModelCondition, value: string | undefined): boolean {
  if (value === undefined) return false
  if (!matchesSet(condition, value)) return false
  if (condition.prefix !== undefined && !value.startsWith(condition.prefix)) return false
  return true
}

/** Whether a data-class condition matches a value. */
function matchesDataClass(condition: DataClassCondition, value: string | undefined): boolean {
  if (value === undefined) return false
  if (condition.in !== undefined && !condition.in.includes(value)) return false
  if (condition.max !== undefined) {
    const ceiling = DATA_CLASS_ORDER.indexOf(condition.max as DataClass)
    const actual = DATA_CLASS_ORDER.indexOf(value as DataClass)
    if (ceiling < 0 || actual < 0 || actual > ceiling) return false
  }
  return true
}

/** Whether a time condition matches a moment. */
function matchesTime(condition: TimeCondition, attributes: AbacAttributes): boolean {
  if (condition.hours !== undefined) {
    const hour = attributes.hour
    if (hour === undefined) return false
    const inside = condition.hours.some(([from, to]) => {
      if (from <= to) return hour >= from && hour < to
      // A range that wraps midnight, e.g. [22, 6).
      return hour >= from || hour < to
    })
    if (!inside) return false
  }
  if (condition.days !== undefined) {
    const weekday = attributes.weekday
    if (weekday === undefined || !condition.days.includes(weekday)) return false
  }
  return true
}

/**
 * Whether a rule's conditions match a request's attributes.
 * @param conditions - the rule's conditions.
 * @param attributes - the request's attributes.
 * @returns whether the conditions match.
 */
export function conditionsMatch(conditions: AbacConditions, attributes: AbacAttributes): boolean {
  if (conditions.department !== undefined && !matchesSet(conditions.department, attributes.department)) return false
  if (conditions.model !== undefined && !matchesModel(conditions.model, attributes.model)) return false
  if (conditions.time !== undefined && !matchesTime(conditions.time, attributes)) return false
  if (conditions.dataClass !== undefined && !matchesDataClass(conditions.dataClass, attributes.dataClass)) return false
  if (conditions.application !== undefined && !matchesSet(conditions.application, attributes.application)) return false
  return true
}

/**
 * Whether a rule applies to an action.
 *
 * A rule that names its actions applies only to those. A rule that names no
 * action applies to every action — a global restriction.
 * @param rule - the rule.
 * @param action - the action.
 * @returns whether the rule applies.
 */
export function governs(rule: AbacRule, action: Action): boolean {
  return rule.actions === undefined || rule.actions.includes(action)
}

/**
 * Whether a rule makes an action allowlist-governed.
 *
 * Only an exclusive permit rule governs; everything else is a restriction or
 * an informative grant.
 * @param rule - the rule.
 * @param action - the action.
 * @returns whether the rule governs the action.
 */
export function isExclusive(rule: AbacRule, action: Action): boolean {
  return rule.effect === 'permit' && rule.exclusive === true && governs(rule, action)
}

/**
 * Evaluate the ABAC layer.
 *
 * The order is: a matching forbid denies; an exclusive permit rule for the
 * action demands a match; otherwise the layer is neutral and the RBAC
 * verdict stands.
 * @param request - the request.
 * @param policy - the ABAC policy.
 * @returns the decision.
 */
export function evaluateAbac(request: AuthorizationRequest, policy: AbacPolicy): AuthorizationDecision {
  const rules = policy.rules ?? []

  /**
   * D-abac-authoring: the time attributes are resolved per rule, in the
   * rule's own timezone. "Business hours" is a tenant-local statement, so a
   * single UTC resolution would silently evaluate every non-UTC rule wrong.
   */
  const matches = (rule: AbacRule): boolean =>
    conditionsMatch(rule.when, abacAttributes(request, rule.when.time?.timezone ?? 'UTC'))

  const forbid = rules.find(rule =>
    rule.effect === 'forbid'
    && governs(rule, request.action)
    && matches(rule))
  if (forbid !== undefined) {
    return { allowed: false, reason: 'abac_forbidden', rule: forbid.id, engine: 'abac' }
  }

  const exclusive = rules.filter(rule => isExclusive(rule, request.action))
  if (exclusive.length > 0) {
    const permit = exclusive.find(rule => matches(rule))
    if (permit === undefined) {
      return { allowed: false, reason: 'abac_no_permit', engine: 'abac' }
    }
    return { allowed: true, reason: 'abac_permitted', rule: permit.id, engine: 'abac' }
  }

  const permit = rules.find(rule =>
    rule.effect === 'permit'
    && governs(rule, request.action)
    && matches(rule))
  if (permit !== undefined) {
    return { allowed: true, reason: 'abac_permitted', rule: permit.id, engine: 'abac' }
  }

  return { allowed: true, reason: 'abac_not_governed', engine: 'abac' }
}


/** The resource kinds a rule may name, for the compiled bundle's validation. */
export type { ResourceKind }
