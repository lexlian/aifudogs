/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The key entitlement, mirrored in the browser.
 *
 * The data plane is the authority; this module exists so the console can show
 * an operator what a selection **would** resolve to before they submit it. It
 * deliberately mirrors the control plane's consequences computation:
 *
 * - a **virtual model** expands to the pairs its entries name, and an entry
 *   that omits `providers` means every registry target of that model, in
 *   declaration order;
 * - a **direct ref** counts only while some virtual model still carries its
 *   pair — the union of all virtual-model pairs is the live ceiling;
 * - **operations belong to the key**: they are never widened by a virtual
 *   model, and an operation survives while the remaining models can still
 *   perform it;
 * - **a direct pair is not a virtual-model grant.** Holding `azure-us/gpt-4o`
 *   lets the key call that pinned address, never the virtual model that
 *   happens to contain it.
 *
 * A key that resolves to zero models or zero operations is not legal, so
 * the resolver also names the empty case the dialog and the virtual-model
 * editor must refuse before the server does.
 */

import type { CatalogModel } from './api.ts'
import { modelAddress } from './format.ts'

/** Whether an operation names a model (`pair`) or only the key (`key`). */
export type OperationScope = 'key' | 'pair'

/** The model capability a pair-scoped operation requires. */
export type OperationCapability = 'chat' | 'embedding' | 'rerank' | 'image' | 'audio' | 'video' | 'moderation'

/**
 * The closed data-plane vocabulary, in the design's family order.
 *
 * A copy of `packages/policy/src/operations.ts` is deliberate and
 * narrow: the browser cannot import the policy package, and the console only
 * needs the names and their two facts (scope and capability). The server
 * remains the validator.
 */
export const OPERATION_VOCABULARY = [
  'chat:complete',
  'messages:complete',
  'responses:create',
  'embeddings:create',
  'rerank:create',
  'images:generate',
  'images:edit',
  'audio:speech',
  'audio:transcribe',
  'audio:translate',
  'video:generate',
  'moderations:create',
  'realtime:connect',
  'files:write',
  'files:read',
  'files:delete',
  'batches:create',
  'batches:read',
  'batches:cancel',
  'fine_tuning:create',
  'fine_tuning:read',
  'fine_tuning:cancel',
  'tokenize:count',
  'models:list',
] as const

/** One operation name the console offers. */
export type ConsoleOperation = typeof OPERATION_VOCABULARY[number]

/**
 * The gateway-owned operations: they name storage or a background job, not a
 * model. `All` never implies one; each must be granted by name.
 */
export const GATEWAY_OPERATIONS: readonly ConsoleOperation[] = [
  'files:write',
  'files:read',
  'files:delete',
  'batches:create',
  'batches:read',
  'batches:cancel',
  'fine_tuning:create',
  'fine_tuning:read',
  'fine_tuning:cancel',
]

/** The literal grant that means "every model-supported operation". */
export const ALL_OPERATIONS = 'All'

/**
 * The two-grant note the key dialog prints above its pickers.
 *
 * A direct pair grants only the pinned address, even when the virtual model
 * currently contains exactly that model: the VM definition is live.
 */
export const DIRECT_PAIR_GRANT_NOTE =
  'console.lib.entitlement.aDirectPairGrantsOnlyProviderModelItNeverGrantsTheVirtualModelAddressEvenWhenTheVirtualModelCurrentlyContainsOnlyThatModel'

/**
 * The live-reference note the key dialog and the editor print.
 *
 * Adding a model widens every key that holds the reference; an edit that would
 * empty a referenced virtual model is refused.
 */
export const VIRTUAL_MODEL_LIVE_NOTE =
  'console.lib.entitlement.aVirtualModelReferenceIsLiveAnEditToTheVirtualModelChangesThisKeyWithoutAKeyEditAndAReferencedVirtualModelCannotBeEmptied'

/**
 * Whether an operation names a model.
 * @param operation - the operation name.
 * @returns `'key'` when the key's grant is the whole check, else `'pair'`.
 */
export function operationScope(operation: string): OperationScope {
  if (operation === 'models:list') return 'key'
  if (operation.startsWith('files:') || operation.startsWith('batches:')) return 'key'
  return 'pair'
}

/**
 * The capability a model must declare to perform an operation.
 * @param operation - the operation name.
 * @returns the capability, or `undefined` when the operation needs none.
 */
export function capabilityFor(operation: string): OperationCapability | undefined {
  switch (operation) {
    case 'chat:complete':
    case 'messages:complete':
    case 'responses:create':
    case 'realtime:connect':
      return 'chat'
    case 'embeddings:create':
      return 'embedding'
    case 'rerank:create':
      return 'rerank'
    case 'images:generate':
    case 'images:edit':
      return 'image'
    case 'audio:speech':
    case 'audio:transcribe':
    case 'audio:translate':
      return 'audio'
    case 'video:generate':
      return 'video'
    case 'moderations:create':
      return 'moderation'
    default:
      return undefined
  }
}

/**
 * The operations `All` grants: every pair-scoped, non-gateway operation plus
 * discovery (`models:list`), so an OpenAI-compatible client can ask
 * `/v1/models` before it asks for a completion.
 * @returns the expansion, in vocabulary order.
 */
export function expandAll(): readonly ConsoleOperation[] {
  return OPERATION_VOCABULARY.filter(operation =>
    operation === 'models:list'
    || (!GATEWAY_OPERATIONS.includes(operation) && operationScope(operation) === 'pair'))
}

/**
 * Whether `All` already covers an operation.
 *
 * The server refuses a grant that names an operation `All` implies (the list
 * has two readings), and accepts one it does not — discovery and the
 * gateway-owned families. The issue form uses this to show the covered rows as
 * covered instead of letting a tick fail the request.
 * @param operation - the operation to test.
 * @returns whether {@link expandAll} contains it.
 */
export function allImplies(operation: ConsoleOperation): boolean {
  return expandAll().includes(operation)
}

/** One entry of a virtual model, as the registry declares it. */
export interface EntitlementVirtualModelEntry {
  /** The gateway-local model id. */
  readonly model: string
  /** The admin-defined provider order; absent means every target, in registry order. */
  readonly providers?: readonly string[]
}

/** One virtual model, as the console reads it. */
export interface EntitlementVirtualModel {
  /** The id; no prefix is required, `v_` is the convention. */
  readonly id: string
  /** The ordered entries. */
  readonly models: readonly EntitlementVirtualModelEntry[]
  /** Whether the virtual model is switched off; a disabled one refuses at request time. */
  readonly disabled?: boolean
  /** How the address selects its first model; absent means `disabled`. */
  readonly upstreamRouting?: { readonly strategy?: string }
}

/** A record carrying the virtual-model refs, plural or the legacy alias. */
export interface VirtualModelRefCarrier {
  /** The 0-N live references; preferred. */
  readonly virtualModels?: readonly string[]
  /** @deprecated v2 alias of {@link virtualModels}; read through {@link virtualModelRefs}. */
  readonly groups?: readonly string[]
}

/**
 * A record's virtual-model refs, plural first and the deprecated alias only as
 * a fallback.
 *
 * Responses carry `virtualModels`; `groups` survives for one release so a row
 * stored by v2 still renders. Reading it anywhere else would keep the retired
 * vocabulary alive in the console.
 * @param carrier - the key record, a detail row, or a form value.
 * @returns the refs, deduplicated in first-seen order; `[]` when it holds none.
 */
export function virtualModelRefs(carrier: VirtualModelRefCarrier): readonly string[] {
  const plural = carrier.virtualModels
  if (plural !== undefined) return [...new Set(plural)]
  return [...new Set(carrier.groups ?? [])]
}

/** The selection a key record or an issue form carries. */
export interface EntitlementSelection extends VirtualModelRefCarrier {
  /** 0-N direct refs, `<provider>/<model>`. */
  readonly models?: readonly string[]
  /** 0-N operations, or the single literal `All`. */
  readonly operations?: readonly string[]
}

/** The catalogue the resolver reads. */
export interface EntitlementsCatalogue {
  /** Every virtual model in the current generation, live or disabled. */
  readonly virtualModels?: readonly EntitlementVirtualModel[]
  /** @deprecated v2 alias of {@link virtualModels}; read through {@link catalogueVirtualModels}. */
  readonly groups?: readonly EntitlementVirtualModel[]
  /** The registry models, whose targets expand an entry without `providers`. */
  readonly models: readonly CatalogModel[]
}

/**
 * The virtual models a catalogue carries, plural first.
 * @param catalogue - the resolver's catalogue.
 * @returns the virtual models; `[]` when the catalogue carries none.
 */
export function catalogueVirtualModels(catalogue: EntitlementsCatalogue): readonly EntitlementVirtualModel[] {
  return catalogue.virtualModels ?? catalogue.groups ?? []
}

/** What a selection resolves to right now. */
export interface EffectiveEntitlement {
  /** The concrete `(provider, model)` pairs, deduplicated in first-seen order. */
  readonly pairs: readonly string[]
  /** The virtual-model addresses the refs grant, deduplicated in first-seen order. */
  readonly virtualModels: readonly string[]
  /** The key's own grant: named operations, or `['All']`, never widened by a virtual model. */
  readonly operations: readonly string[]
  /**
   * Whether the selection fails closed: no pair, or no operation. A legacy key
   * that predates entitlements resolves to both empty.
   */
  readonly unmigrated: boolean
}

/**
 * The model addresses the registry currently serves.
 *
 * One address per `(provider, model)` target. A model with several targets
 * therefore offers several addresses: calling a `<provider>/<model>` address
 * pins one provider and deliberately disables failover. A virtual-model
 * id is never part of a `<virtual_model>/<model>` address — that form is a
 * `404`.
 * @param models - the catalog models.
 * @returns the addresses, deduplicated in first-seen order.
 */
export function modelAddresses(models: readonly CatalogModel[]): readonly string[] {
  const addresses = new Set<string>()
  for (const model of models) {
    for (const target of model.targets ?? []) addresses.add(modelAddress(target.provider, model.id))
  }
  return [...addresses]
}

/** Each model id's registry target providers, in declaration order. */
function targetProviders(models: readonly CatalogModel[]): ReadonlyMap<string, readonly string[]> {
  const providers = new Map<string, readonly string[]>()
  for (const model of models) {
    providers.set(model.id, (model.targets ?? []).map(target => target.provider))
  }
  return providers
}

/**
 * One virtual model's concrete pairs.
 * @param virtualModel - the virtual model.
 * @param providers - each model's target order, by model id.
 * @returns the pairs, in entry then provider order.
 */
function pairsOf(
  virtualModel: { readonly models: readonly EntitlementVirtualModelEntry[] },
  providers: ReadonlyMap<string, readonly string[]>,
): string[] {
  const pairs: string[] = []
  for (const entry of virtualModel.models) {
    for (const provider of entry.providers ?? providers.get(entry.model) ?? []) {
      pairs.push(modelAddress(provider, entry.model))
    }
  }
  return pairs
}

/**
 * The pinned addresses a virtual model can answer with.
 *
 * Each is the `alternates` list `/v1/models` reports for a virtual-model entry:
 * the same pairs in the pinned form. The virtual-model id is never prefixed to
 * a model id.
 * @param virtualModel - the virtual model.
 * @param models - the registry models, for an entry without `providers`.
 * @returns the pairs, in entry then provider order.
 */
export function virtualModelAlternates(
  virtualModel: EntitlementVirtualModel,
  models: readonly CatalogModel[],
): readonly string[] {
  return pairsOf(virtualModel, targetProviders(models))
}

/** The strategy a virtual model declares, as a named view. */
export type UpstreamRoutingView = 'disabled' | 'round_robin' | 'unknown'

/**
 * The strategy a virtual model declares.
 *
 * An absent strategy is `disabled` (the default). Any other value is
 * `unknown`: the registry refuses it at bundle validation, so the console must
 * not silently render it as the default.
 * @param virtualModel - the virtual model.
 * @returns the named strategy view.
 */
export function virtualModelStrategy(virtualModel: EntitlementVirtualModel): UpstreamRoutingView {
  const strategy = virtualModel.upstreamRouting?.strategy
  if (strategy === undefined) return 'disabled'
  if (strategy === 'disabled' || strategy === 'round_robin') return strategy
  return 'unknown'
}

/**
 * The raw strategy value a picker round-trips.
 *
 * Distinct from {@link virtualModelStrategy} so an unknown published value can
 * be shown in the picker as its own option rather than replaced by a default.
 * @param virtualModel - the virtual model.
 * @returns the declared strategy, or `disabled` when absent.
 */
export function virtualModelStrategyValue(virtualModel: EntitlementVirtualModel): string {
  return virtualModel.upstreamRouting?.strategy ?? 'disabled'
}

/** A virtual-model catalogue indexed once, with its live ceiling. */
interface ResolvedCatalogue {
  readonly virtualModels: ReadonlyMap<string, readonly string[]>
  readonly ceiling: ReadonlySet<string>
}

/** Index a virtual-model list and compute the union of its pairs. */
function indexVirtualModels(
  virtualModels: readonly EntitlementVirtualModel[],
  providers: ReadonlyMap<string, readonly string[]>,
): ResolvedCatalogue {
  const byId = new Map<string, readonly string[]>()
  const ceiling = new Set<string>()
  for (const virtualModel of virtualModels) {
    const pairs = pairsOf(virtualModel, providers)
    byId.set(virtualModel.id, pairs)
    for (const pair of pairs) ceiling.add(pair)
  }
  return { virtualModels: byId, ceiling }
}

/**
 * The pairs a selection resolves to under one catalogue.
 * @param selection - the key's or form's lists.
 * @param catalogue - the indexed catalogue.
 * @returns the pairs, direct refs first, then virtual-model order, deduplicated.
 */
function resolvePairs(selection: EntitlementSelection, catalogue: ResolvedCatalogue): string[] {
  const pairs = new Set<string>()
  for (const ref of selection.models ?? []) {
    if (catalogue.ceiling.has(ref)) pairs.add(ref)
  }
  for (const id of virtualModelRefs(selection)) {
    for (const pair of catalogue.virtualModels.get(id) ?? []) pairs.add(pair)
  }
  return [...pairs]
}

/**
 * The operations a pair set can still perform.
 *
 * A key-scoped operation survives any pair set; a pair-scoped one survives
 * while some remaining pair's model declares its capability. `All` expands to
 * the model-supported operations first.
 * @param grant - the key's stored grant.
 * @param pairs - the pairs the key resolves to.
 * @param models - the catalogue's models, by id.
 * @returns the surviving operations, in grant order.
 */
export function effectiveOperations(
  grant: readonly string[],
  pairs: readonly string[],
  models: ReadonlyMap<string, CatalogModel>,
): string[] {
  const granted = grant.length === 1 && grant[0] === ALL_OPERATIONS ? expandAll() : grant
  return granted.filter((operation) => {
    if (operationScope(operation) === 'key') return true
    if (pairs.length === 0) return false
    const capability = capabilityFor(operation)
    if (capability === undefined) return true
    for (const pair of pairs) {
      const model = models.get(pair.slice(pair.indexOf('/') + 1))
      if (model !== undefined && (model.capabilities ?? []).includes(capability)) return true
    }
    return false
  })
}

/**
 * Resolve a selection to the effective view a dialog previews.
 * @param selection - the direct refs, virtual-model refs and operations.
 * @param catalogue - the current virtual-model catalogue and registry models.
 * @returns the pairs, the granted virtual-model addresses, the key's own
 * operations, and whether it fails closed.
 */
export function resolveEntitlement(
  selection: EntitlementSelection,
  catalogue: EntitlementsCatalogue,
): EffectiveEntitlement {
  const providers = targetProviders(catalogue.models)
  const index = indexVirtualModels(catalogueVirtualModels(catalogue), providers)
  const pairs = resolvePairs(selection, index)
  const raw = selection.operations ?? []
  const operations = raw.length === 0
    ? []
    : raw.includes(ALL_OPERATIONS)
      ? [ALL_OPERATIONS]
      : [...new Set(raw)]
  return {
    pairs,
    virtualModels: virtualModelRefs(selection),
    operations,
    unmigrated: pairs.length === 0 || operations.length === 0,
  }
}

/** One key record the virtual-model preview reads. */
export interface EntitlementKeyInput extends EntitlementSelection {
  /** The key id the operator can quote. */
  readonly keyId: string
}

/** One key's before/after consequences of a candidate catalogue. */
export interface VirtualModelImpactRow {
  /** The key id. */
  readonly keyId: string
  /** The pairs the key resolves to before the change. */
  readonly pairsBefore: readonly string[]
  /** The pairs the key would resolve to after the change. */
  readonly pairsAfter: readonly string[]
  /** The operations some remaining pair can still perform before the change. */
  readonly operationsBefore: readonly string[]
  /** The operations some remaining pair can still perform after the change. */
  readonly operationsAfter: readonly string[]
  /** Direct refs the change drops because their pair leaves the catalogue. */
  readonly droppedDirectRefs: readonly string[]
  /** Whether the key holds a reference to one of the changed virtual models. */
  readonly referencesChanged: boolean
}

/** The per-key consequences of a candidate virtual-model edit. */
export interface VirtualModelImpactPreview {
  /** One row per affected key, in key-id order. */
  readonly rows: readonly VirtualModelImpactRow[]
  /** How many keys hold a reference to one of the changed virtual models. */
  readonly referencingKeys: number
  /** Keys this edit would newly leave with no pair. */
  readonly emptyModels: readonly string[]
  /** Keys this edit would newly leave with no performable operation. */
  readonly emptyOperations: readonly string[]
  /**
   * `<keyId> · <virtualModelId>` pairs the edit would newly leave with no pair
   * **from that virtual model** (the per-VM guard).
   */
  readonly emptyVirtualModels: readonly string[]
  /**
   * `<keyId> · <virtualModelId>` pairs the edit would newly leave with no
   * operation the virtual model's pairs support.
   */
  readonly emptyVirtualModelOperations: readonly string[]
}

/** The input a virtual-model editor previews a candidate catalogue with. */
export interface VirtualModelImpactInput {
  /** The keys that reference the virtual model, each with its raw lists. */
  readonly keys: readonly EntitlementKeyInput[]
  /** The live catalogue. */
  readonly live: readonly EntitlementVirtualModel[]
  /** The candidate catalogue, with the edited virtual model replaced. */
  readonly next: readonly EntitlementVirtualModel[]
  /** The virtual models the edit changes. */
  readonly changed: readonly string[]
  /** The registry models, for target order and capabilities. */
  readonly models: readonly CatalogModel[]
}

/**
 * Mirror the control plane's virtual-model guard so the editor can pre-empt a
 * refusal.
 *
 * Three checks, in the server's order:
 *
 * 1. the **per-VM** rule — a key that holds the reference must keep at least
 *    one pair from that virtual model and one operation those pairs support;
 * 2. the **total `|M|`** rule — the key must keep at least one pair at all;
 * 3. the **total `|O_effective|`** rule — the key must keep at least one
 *    performable operation.
 *
 * `emptyModels`/`emptyOperations` name only keys this change would **newly**
 * empty, so a pre-existing defect does not trap an operator repairing a
 * virtual model.
 * @param input - the keys, both catalogues, the changed ids and the models.
 * @returns one row per affected key and the empty sets.
 */
export function previewVirtualModelImpact(input: VirtualModelImpactInput): VirtualModelImpactPreview {
  const providers = targetProviders(input.models)
  const models = new Map(input.models.map(model => [model.id, model]))
  const before = indexVirtualModels(input.live, providers)
  const after = indexVirtualModels(input.next, providers)
  const changed = new Set(input.changed.map(id => id.trim().toLowerCase()))

  const rows: VirtualModelImpactRow[] = []
  const emptyVirtualModels: string[] = []
  const emptyVirtualModelOperations: string[] = []
  for (const key of input.keys) {
    const refs = virtualModelRefs(key)
    const referencesChanged = refs.some(id => changed.has(id.trim().toLowerCase()))
    const pairsBefore = resolvePairs(key, before)
    const pairsAfter = resolvePairs(key, after)
    const operationsBefore = effectiveOperations(key.operations ?? [], pairsBefore, models)
    const operationsAfter = effectiveOperations(key.operations ?? [], pairsAfter, models)
    const droppedDirectRefs = (key.models ?? []).filter(ref => before.ceiling.has(ref) && !after.ceiling.has(ref))

    // The per-VM guard counts only keys that hold the reference: a direct-pair
    // holder is not a referencing key and cannot be emptied by this edit.
    for (const id of changed) {
      if (!refs.some(ref => ref.trim().toLowerCase() === id)) continue
      const vmPairsBefore = before.virtualModels.get(id) ?? []
      const vmPairsAfter = after.virtualModels.get(id) ?? []
      if (vmPairsBefore.length > 0 && vmPairsAfter.length === 0) {
        emptyVirtualModels.push(`${key.keyId} · ${id}`)
      } else if (vmPairsAfter.length > 0) {
        const vmOperationsBefore = effectiveOperations(key.operations ?? [], vmPairsBefore, models)
        const vmOperationsAfter = effectiveOperations(key.operations ?? [], vmPairsAfter, models)
        if (vmOperationsBefore.length > 0 && vmOperationsAfter.length === 0) {
          emptyVirtualModelOperations.push(`${key.keyId} · ${id}`)
        }
      }
    }

    const affected = referencesChanged
      || droppedDirectRefs.length > 0
      || pairsBefore.length !== pairsAfter.length
      || operationsBefore.length !== operationsAfter.length
    if (!affected) continue
    rows.push({
      keyId: key.keyId,
      pairsBefore,
      pairsAfter,
      operationsBefore,
      operationsAfter,
      droppedDirectRefs,
      referencesChanged,
    })
  }
  return {
    rows,
    referencingKeys: rows.filter(row => row.referencesChanged).length,
    emptyModels: rows.filter(row => row.pairsBefore.length > 0 && row.pairsAfter.length === 0).map(row => row.keyId),
    emptyOperations: rows
      .filter(row => row.operationsBefore.length > 0 && row.operationsAfter.length === 0)
      .map(row => row.keyId),
    emptyVirtualModels,
    emptyVirtualModelOperations,
  }
}
