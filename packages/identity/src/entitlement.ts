// SPDX-License-Identifier: Apache-2.0
/**
 * Claim-mapped federated entitlement.
 *
 * A federated credential (OIDC, service account) proves an identity but owns no
 * virtual-key record, so the data plane has nothing to consult: before model
 * groups v2 a role named `chat`, and the data plane now authorizes on the
 * credential's model set alone. This module is the seam that fills it.
 *
 * Each federated family declares entitlement **rules**. A rule names one claim,
 * the claim values it matches, and the model/group/operation lists to grant.
 * Evaluation is **additive**: the union of every matching rule is the
 * credential's entitlement. Evaluation is **fail-closed**: no matching rule
 * means no entitlement, so the data plane's existing `403 no_covering_grant`
 * stands. There is deliberately no default grant and no role fallback.
 *
 * Claim values are matched **case-sensitively** and exactly: an IdP group named
 * `LLM-Users` does not match `llm-users`, because silently folding it would let
 * a group the operator did not name grant access.
 */

import { foldOperationGrant } from '@aifudogs/gateway-core'
import type { FederatedClaims } from './principal.ts'

/** One claim-mapped entitlement rule, as a family declares it. */
export interface FederatedEntitlementRule {
  /** The claim whose values are matched. */
  readonly claim: string
  /**
   * The claim values that select this rule.
   *
   * Matched case-sensitively against the claim's value (a string claim) or
   * against any element of it (an array claim).
   */
  readonly values: readonly string[]
  /** The direct model refs (`<provider>/<model>`) to grant. */
  readonly models?: readonly string[]
  /** The virtual models to grant. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /**
   * The operations to grant.
   *
   * `All` stands for every model-supported operation at request time; an
   * operation it does not imply (discovery, the gateway-owned families) may
   * ride beside it.
   */
  readonly operations?: readonly string[]
}

/**
 * Every field a federated entitlement rule may carry, as a literal tuple.
 *
 * This is the single source of truth for strict config validation: the
 * `satisfies` clause keeps every entry an actual field of the rule shape, and
 * the `Assert` alias below turns a newly added field into a build error until
 * it is listed here as well.
 */
export const FEDERATED_RULE_FIELDS = [
  'claim', 'values', 'models', 'virtualModels', 'groups', 'operations',
] as const satisfies readonly (keyof FederatedEntitlementRule)[]

/** `true` only when the tuple covers every field of {@link FederatedEntitlementRule}. */
export type EveryFederatedRuleFieldIsListed = Exclude<
  keyof FederatedEntitlementRule,
  (typeof FEDERATED_RULE_FIELDS)[number]
> extends never ? true : false

/** Assert that a compile-time predicate holds. */
type Assert<T extends true> = T

/** Adding a rule field without editing {@link FEDERATED_RULE_FIELDS} fails the build here. */
export type FederatedRuleFieldsAreComplete = Assert<EveryFederatedRuleFieldIsListed>

/** The union of the rules that matched a credential's claims. */
export interface FederatedEntitlement {
  /** The direct model refs granted. Empty when no matched rule names one. */
  readonly models: readonly string[]
  /** The virtual models granted. Empty when no matched rule names one. */
  readonly virtualModels: readonly string[]
  /** @deprecated Use {@link virtualModels}; always the same list. */
  readonly groups: readonly string[]
  /** The operations granted. Empty when no matched rule names one. */
  readonly operations: readonly string[]
}

/**
 * An entitlement the resolver may apply, with each list optional.
 *
 * A list that is absent (or empty) grants nothing on that axis; the issuer of a
 * grant never has to state an axis it does not use.
 */
export interface FederatedEntitlementGrant {
  /** The direct model refs granted. */
  readonly models?: readonly string[]
  /** The virtual models granted. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations granted. */
  readonly operations?: readonly string[]
}

/**
 * The seam that turns a federated credential's claims into its entitlement.
 *
 * The resolver calls it for every federated family and never for a virtual key,
 * whose record is the authority. Returning `undefined` grants nothing.
 */
export type FederatedEntitlementEvaluator = (
  claims: FederatedClaims,
) => FederatedEntitlementGrant | undefined

/** The values a claim carries, when they are matchable. */
function claimValuesOf(
  claims: Pick<FederatedClaims, 'attributes'>,
  claim: string,
): readonly string[] | undefined {
  const value = claims.attributes?.[claim]
  if (value === undefined) return undefined
  return typeof value === 'string' ? [value] : value
}

/** Append the entries a list does not already hold, in order. */
function appendUnique(target: string[], entries: readonly string[]): void {
  if (entries.length === 0) return
  const seen = new Set(target)
  for (const entry of entries) {
    if (seen.has(entry)) continue
    seen.add(entry)
    target.push(entry)
  }
}

/**
 * Evaluate a family's rules against a credential's claims.
 *
 * Every rule whose claim carries one of its values contributes; the result is
 * the union of their model, group and operation lists. A rule naming an
 * operation `All` makes the union `All`, because that is what the union means
 * (the whole model-supported set). Rules are evaluated in declaration order, so
 * the returned lists are stable.
 * @param claims - the verified claims, with the attributes their token carried.
 * @param rules - the family's rules, in declaration order.
 * @returns the union, or `undefined` when no rule matches (fail-closed).
 */
export function entitlementFromRules(
  claims: Pick<FederatedClaims, 'attributes'>,
  rules: readonly FederatedEntitlementRule[],
): FederatedEntitlement | undefined {
  const models: string[] = []
  const virtualModels: string[] = []
  const operationNames: string[] = []
  let matched = false
  for (const rule of rules) {
    const values = claimValuesOf(claims, rule.claim)
    // An absent claim is not a match, and neither is a claim whose values the
    // rule does not name. A non-string/array claim never reached `attributes`.
    if (values === undefined) continue
    if (!values.some(value => rule.values.includes(value))) continue
    matched = true
    appendUnique(models, rule.models ?? [])
    appendUnique(virtualModels, rule.virtualModels ?? rule.groups ?? [])
    // Collect the names; `core`'s fold applies the one spelling rule (trim,
    // lower-case, `All` first, de-duplicated) to the additive union below.
    operationNames.push(...(rule.operations ?? []))
  }
  if (!matched) return undefined
  // The union keeps `All` beside any operation another rule names — including
  // one `All` already covers — because both are the same grant under the
  // shared `grantsOperation`. That is why this path uses the
  // fold but not the strict `normaliseOperations` refusal: the refusal is an
  // authoring rule for a single key list, while rules are additive across
  // matches. The literal `All` stays in the grant, so its expansion is
  // `core`'s `expandAll()` at request time, never a frozen local copy.
  const frozen = [...virtualModels]
  return { models, virtualModels: frozen, groups: frozen, operations: foldOperationGrant(operationNames) }
}
