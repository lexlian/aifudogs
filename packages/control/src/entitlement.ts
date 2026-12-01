// SPDX-License-Identifier: Apache-2.0
/**
 * The key-entitlement expansion rule.
 *
 * A key's effective model set is
 *
 * ```
 * M = { direct refs the catalogue still carries }
 *   ∪ { (provider, model) | model ∈ virtual model, provider ∈ entry.providers, vm ∈ virtualModels }
 * ```
 *
 * The rule was written three times: in the key service's validation, in the
 * migration's private expansion and in the virtual-model impact's preview. Three
 * copies of one rule is how a preview, a validation and a migration come to
 * disagree about the same key — and they must agree: the preview says a change
 * is safe, the validation says it is legal, and the migration writes it.
 *
 * This module is the one implementation, and it is pure: plain data in, plain
 * data out. No store, no registry import, no clock. The catalogue arrives as
 * data through the caller's seam — {@link EntitlementCatalogue} for the key
 * service, the virtual-model catalogue port for the registry routes — because
 * the control package must not depend on `@aifudogs/gateway-registry`: the
 * package graph forbids that edge.
 *
 * **The ceiling is live.** The union of every virtual model's pairs is the
 * tenant ceiling, and a direct ref counts only while the ceiling carries it. A
 * ref the ceiling dropped is *reported*, never rewritten: the record is left
 * alone and resolves against the next generation. The data
 * plane applies the same rule, so the control plane's preview agrees with what
 * the gateway will do.
 *
 * **Virtual models carry models, not operations** (decided 2026-11-14). A
 * VM edit therefore cannot widen a key's operation grant; the grant belongs to
 * the key alone.
 */

import { capabilityFor, expandAll, isOperation, operationScope } from '@aifudogs/gateway-policy'

/**
 * One virtual model of the catalogue.
 *
 * The shape is the minimum the expansion reads: the VM's id and its ordered
 * entries. An entry that omits `providers` means every target of that model,
 * in the catalogue's declaration order.
 */
export interface EntitlementVirtualModel {
  /** The virtual-model id, slash-free and unique in the first-segment namespace. */
  readonly id: string
  /** The ordered entries; a legal VM declares at least one. */
  readonly models: readonly {
    /** The gateway model id. */
    readonly model: string
    /** The providers to try, in admin order; omitted means every target. */
    readonly providers?: readonly string[]
  }[]
}

/** @deprecated Use {@link EntitlementVirtualModel}; kept for one release. */
export type EntitlementGroup = EntitlementVirtualModel

/**
 * One model of the catalogue.
 *
 * The shape is the minimum the expansion reads: the model's id and the
 * providers that serve it. `capabilities` is optional because the CLI's local
 * catalogue predates the capability projection; when it is absent the
 * operation half of the coverage guard degrades to "the grant names an
 * operation", which is the v2 rule.
 */
export interface EntitlementModel {
  /** The gateway model id. */
  readonly id: string
  /** Where the model is served. */
  readonly targets: readonly { readonly provider: string }[]
  /** What the model can do (`chat`, `embedding`, `rerank`, …), when known. */
  readonly capabilities?: readonly string[]
}

/**
 * The registry facts the expansion reads, injected by the composition root.
 *
 * The control package must not import `@aifudogs/gateway-registry`: it is not
 * a dependency, and the package graph forbids the edge. The shape is the
 * minimum the expansion reads — every virtual model's entries and every model's
 * provider targets — so the root can build it from `registry.virtualModels`
 * and `registry.all` without teaching the store about routing.
 */
export interface EntitlementCatalogue {
  /** Every virtual model the loaded registry declares (v3 name). */
  readonly virtualModels?: readonly EntitlementVirtualModel[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly EntitlementVirtualModel[]
  /** Every model, with the providers that serve it. */
  readonly models: readonly EntitlementModel[]
}

/**
 * The virtual models a catalogue declares.
 *
 * `virtualModels` is the v3 name; `groups` is the one-release alias. Reading
 * both through one helper keeps the alias a convenience rather than a second
 * code path that could disagree.
 * @param catalogue - the injected catalogue.
 * @returns the virtual models, in declaration order.
 */
export function catalogueVirtualModels(catalogue: EntitlementCatalogue): readonly EntitlementVirtualModel[] {
  return catalogue.virtualModels ?? catalogue.groups ?? []
}

/**
 * The catalogue, read once.
 *
 * The expansion is asked the same three questions for every key of a tenant —
 * which providers serve a model, which pairs the ceiling carries, and which
 * pairs a virtual model grants — so the answers are indexed here rather than
 * recomputed per key.
 */
export interface CatalogueFacts {
  /** Each model's providers, by model id, in catalogue order. */
  readonly providers: ReadonlyMap<string, readonly string[]>
  /** The ceiling: every pair some virtual model declares. */
  readonly ceiling: ReadonlySet<string>
  /** Each virtual model's pairs, by id, in the VM's admin order. */
  readonly virtualModelPairs: ReadonlyMap<string, ReadonlySet<string>>
}

/**
 * A key's stored entitlement lists, as the expansion reads them.
 *
 * The lists are already folded to their stored form (lower-case, trimmed,
 * de-duplicated) by the time they arrive here.
 */
export interface EntitlementRefs {
  /** The direct refs, `<provider>/<model>`. */
  readonly models: readonly string[]
  /** The virtual-model refs, one slash-free id each (v3 name). */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
}

/**
 * A key's effective model set under one catalogue.
 */
export interface EffectiveEntitlement {
  /** The pairs the key resolves to: the direct refs the ceiling carries, plus the VMs' pairs. */
  readonly pairs: ReadonlySet<string>
  /** The direct refs the catalogue does not carry, in the key's order. */
  readonly droppedDirectRefs: readonly string[]
}

/**
 * A model with the capabilities the operation filter reads.
 *
 * The capability names are plain strings, not the registry's union: the
 * control package cannot import the registry, and the caller supplies the
 * model's capabilities as data.
 */
export interface CapabilityModel {
  /** The gateway model id. */
  readonly id: string
  /** What the model can do (`chat`, `embedding`, `rerank`, …). */
  readonly capabilities: readonly string[]
}

/**
 * Read the catalogue once.
 *
 * The providers map answers "where is this model served", the ceiling answers
 * "which pairs may a key name directly" — the union of every virtual
 * model's pairs, and the VM map answers "which pairs does this VM grant". The
 * three are the whole catalogue the expansion needs.
 * @param catalogue - the catalogue the composition root injected.
 * @returns the indexed catalogue.
 * @throws never — the function is total: it reads plain data and returns plain data.
 */
export function catalogueFacts(catalogue: EntitlementCatalogue): CatalogueFacts {
  const providers = new Map<string, readonly string[]>(
    catalogue.models.map(model => [model.id, model.targets.map(target => target.provider)]),
  )
  const ceiling = new Set<string>()
  const virtualModels = new Map<string, ReadonlySet<string>>()
  // The VM map is filled as the VMs are read: a VM's pairs come from the
  // providers map, which is already complete.
  const facts: CatalogueFacts = { providers, ceiling, virtualModelPairs: virtualModels }
  for (const virtualModel of catalogueVirtualModels(catalogue)) {
    const pairs = virtualModelPairs(virtualModel, facts)
    virtualModels.set(virtualModel.id, pairs)
    for (const pair of pairs) ceiling.add(pair)
  }
  return facts
}

/**
 * The concrete `(provider, model)` pairs one virtual model grants.
 *
 * The rule is the one the whole gateway applies: an entry that omits
 * `providers` means every target of that model, in the catalogue's declaration
 * order; an entry whose model the catalogue does not hold contributes no pair,
 * so a stale VM is a zero-pair VM rather than a silent grant.
 *
 * This is a *structural mirror* of `virtualModelPairs` in
 * `@aifudogs/gateway-registry`, not a second authority. Control cannot import
 * that predicate: the package graph forbids a `control → registry` edge (there
 * is no dependency and no project reference), and `CatalogueFacts` carries only
 * provider ids — no tenant, region or availability — so the visibility and
 * residency filters are inapplicable here anyway. `registry/tests/
 * virtual-model-pairs-conformance.spec.ts` runs both over one corpus and pins
 * their equality on the data control can represent. Keep the two in step.
 * @param virtualModel - the VM to expand.
 * @param facts - the indexed catalogue.
 * @returns the pairs, as `<provider>/<model>` strings, in the VM's admin order.
 * @throws never — the function is total: it reads plain data and returns plain data.
 */
export function virtualModelPairs(
  virtualModel: EntitlementVirtualModel,
  facts: CatalogueFacts,
): ReadonlySet<string> {
  const pairs = new Set<string>()
  for (const entry of virtualModel.models) {
    for (const provider of entry.providers ?? facts.providers.get(entry.model) ?? []) {
      pairs.add(`${provider}/${entry.model}`)
    }
  }
  return pairs
}

/** @deprecated Use {@link virtualModelPairs}; kept for one release. */
export const groupPairs = virtualModelPairs

/**
 * A key's effective model set under one catalogue.
 *
 * A direct ref counts only while the ceiling carries it: the catalogue
 * is the live authority, so a pair the last virtual model dropped stops
 * resolving on the next generation even when a key holds it directly. The
 * dropped ref is **reported**, never rewritten — the key record
 * stays as it is and resolves correctly against the next generation.
 *
 * A VM ref is a live reference: its pairs come from the catalogue, so an edit
 * changes every referencing key without a key write. A VM the catalogue does
 * not declare contributes nothing.
 * @param refs - the key's stored direct refs and virtual-model refs.
 * @param facts - the indexed catalogue.
 * @returns the effective pairs and the direct refs the ceiling dropped.
 * @throws never — the function is total: it reads plain data and returns plain data.
 */
export function effectiveEntitlement(refs: EntitlementRefs, facts: CatalogueFacts): EffectiveEntitlement {
  const pairs = new Set<string>()
  const droppedDirectRefs: string[] = []
  for (const ref of refs.models) {
    if (facts.ceiling.has(ref)) pairs.add(ref)
    else droppedDirectRefs.push(ref)
  }
  for (const id of refs.virtualModels ?? refs.groups ?? []) {
    for (const pair of facts.virtualModelPairs.get(id) ?? []) pairs.add(pair)
  }
  return { pairs, droppedDirectRefs }
}

/**
 * The operations a key's grant names.
 *
 * The grant is the key's own: `All` is the one literal that widens it, and it
 * expands through the policy package's vocabulary — every pair-scoped,
 * non-gateway operation the loaded bundle knows, plus discovery (`models:list`)
 * — never a gateway-owned `files:*`, `batches:*` or `fine_tuning:*` verb.
 * A virtual-model edit never widens it, because a VM carries
 * models, not operations.
 * @param grant - the key's stored operation grant, `['All']` or named operations.
 * @returns the effective operation set, in grant order.
 * @throws never — the function is total: it reads plain data and returns plain data.
 */
export function effectiveOperations(grant: readonly string[]): readonly string[] {
  if (!grant.includes('All')) return grant
  // `All` covers the model-supported set and discovery; an explicitly named
  // operation it does not imply (`files:*`, `batches:*`, `fine_tuning:*`) is
  // added to it rather than refused. A stored list that still
  // names an implied operation — written before the rule tightened — reads as
  // the union, never as a narrower grant.
  const named = grant.filter(operation => operation !== 'All')
  return [...new Set([...expandAll(), ...named])]
}

/**
 * The capability filter: what a grant still permits once the pairs are known.
 *
 * A key-scoped operation (`models:list`, `files:*`, `batches:*`) names no
 * model, so it survives any pair set — including an empty one. A pair-scoped
 * operation survives only while some remaining pair's model declares the
 * capability it needs; a pair-scoped operation with no capability
 * requirement (`fine_tuning:*`, `tokenize:count`) needs a pair but no
 * particular capability. A name outside the vocabulary is not an operation and
 * never survives.
 * @param pairs - the pairs the key resolves to.
 * @param models - the catalogue's models, by id, with their capabilities.
 * @returns a predicate over an operation name.
 * @throws never — the function is total: it reads plain data and returns plain data.
 */
export function capabilityFilter(
  pairs: ReadonlySet<string>,
  models: ReadonlyMap<string, CapabilityModel>,
): (operation: string) => boolean {
  return (operation: string): boolean => {
    if (!isOperation(operation)) return false
    if (operationScope(operation) === 'key') return true
    if (pairs.size === 0) return false
    const capability = capabilityFor(operation)
    if (capability === undefined) return true
    for (const pair of pairs) {
      const model = models.get(pair.slice(pair.indexOf('/') + 1))
      if (model !== undefined && model.capabilities.includes(capability)) return true
    }
    return false
  }
}

/**
 * The operation half of the coverage guard.
 *
 * The guard asks whether a key can still *perform* something. An empty grant
 * has no operation at all and fails. A grant that names only key-scoped
 * operations (`models:list`, `files:*`, `batches:*`) names no model, so it
 * neither satisfies nor fails the model check: it is **vacuous** (the design's
 * word) and passes. A key that names a pair-scoped operation must have at
 * least one of them supported by the pairs it can still reach — otherwise the
 * key has a grant it can never exercise.
 * @param grant - the key's stored operation grant.
 * @param pairs - the pairs the key resolves to.
 * @param models - the catalogue's models, by id, with their capabilities.
 * @returns whether the check is vacuous and which pair-scoped operations survive.
 * @throws never — the function is total: it reads plain data and returns plain data.
 */
export function operationCoverage(
  grant: readonly string[],
  pairs: ReadonlySet<string>,
  models: ReadonlyMap<string, CapabilityModel>,
): { readonly vacuous: boolean; readonly supported: readonly string[] } {
  const supported = capabilityFilter(pairs, models)
  const operations = effectiveOperations(grant)
  const pairScoped = operations.filter(operation => isOperation(operation) && operationScope(operation) === 'pair')
  if (pairScoped.length === 0) {
    // Nothing at all is `|O| = 0` (illegal); only key-scoped operations is the
    // vacuous case the design carves out.
    return { vacuous: operations.length > 0, supported: [] }
  }
  return { vacuous: false, supported: pairScoped.filter(supported) }
}

/**
 * Index a catalogue's models for the capability filter.
 * @param catalogue - the catalogue.
 * @returns each model's capabilities, by id.
 */
export function capabilityModels(catalogue: EntitlementCatalogue): Map<string, CapabilityModel> {
  return new Map(catalogue.models.map(model => [
    model.id,
    { id: model.id, capabilities: model.capabilities ?? [] },
  ]))
}

/**
 * Whether the catalogue declares every model's capabilities.
 *
 * The coverage guard needs them; a catalogue that predates the projection
 * (the CLI's local registry) declares none, and the guard must degrade to the
 * v2 non-emptiness rule rather than read every model as capability-less and
 * refuse a legal key.
 * @param catalogue - the catalogue.
 * @returns whether every model declares its capabilities.
 */
export function capabilitiesKnown(catalogue: EntitlementCatalogue): boolean {
  return catalogue.models.every(model => model.capabilities !== undefined)
}
