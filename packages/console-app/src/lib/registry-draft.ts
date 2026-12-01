/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The Routing screen's draft registry (bead aifudogs-v89.15).
 *
 * The control plane's `POST /admin/api/admin/catalog` is the data plane
 * *reporting* what it runs — the browser is not a producer of it. The signed
 * registry surface is `POST /admin/api/admin/registry/bundle`. The screen does
 * the two things it honestly can:
 *
 * 1. edit a draft of the registry it can see, and validate it against the same
 *    descriptor rules `ModelRegistry.applyBundle` enforces;
 * 2. render the draft as `registry.yaml` for the operator to commit.
 *
 * What it cannot do is also part of the design: it never invents a provider's
 * `baseUrl` or credential when the catalog did not report one, and it never
 * rewrites a capability. A model that declares none is a validation error, not
 * a default (`D71`).
 *
 * Everything here is pure so the screen stays a view and the rules are
 * testable without a DOM.
 */

import type { CatalogCachePolicy, CatalogModel, CatalogPricing, RegistryBundleSummary } from './api.ts'
import { translate } from './translate.ts'

/** The capabilities a descriptor may declare. */
export const REGISTRY_CAPABILITIES = ['chat', 'embedding', 'vision', 'tools', 'reasoning'] as const

/** One capability. */
export type RegistryCapability = typeof REGISTRY_CAPABILITIES[number]

/** The health states a target may declare. */
export const REGISTRY_HEALTH_STATES = ['healthy', 'degraded', 'unknown', 'unhealthy'] as const

/** One health state. */
export type RegistryHealthState = typeof REGISTRY_HEALTH_STATES[number]

/** Whether a string is a capability. */
export function isCapability(value: string): value is RegistryCapability {
  return (REGISTRY_CAPABILITIES as readonly string[]).includes(value)
}

/** Whether a string is a health state. */
export function isHealthState(value: string): value is RegistryHealthState {
  return (REGISTRY_HEALTH_STATES as readonly string[]).includes(value)
}

/** One draft target. */
export interface DraftTarget {
  /** The provider id the target names. */
  readonly provider: string
  /** The provider's model id, when it differs from the logical id. */
  readonly model?: string
  /** The upstream snapshot id; part of the rate-card SKU. */
  readonly snapshot?: string
  /** The residency region. */
  readonly region?: string
  /** The routing weight; defaults to 1, the registry's default. */
  readonly weight: number
  /** The observed health, when one was reported or the operator set one. */
  readonly health?: RegistryHealthState
}

/** One draft logical model. */
export interface DraftModel {
  /** The id a client asks for. */
  readonly id: string
  /** The grouping key (D71). */
  readonly canonicalId?: string
  /** What the model can do; never empty in a valid draft. */
  readonly capabilities: readonly RegistryCapability[]
  /** The tiers it belongs to. */
  readonly tiers: readonly string[]
  /** The model's L0 prompt-cache facts, when it declares any. */
  readonly cache?: CatalogCachePolicy
  /** Free-form operator notes (max 240 chars), part of the registry data. */
  readonly notes?: string
  /** Where the price comes from (D-BILL-1). */
  readonly priceSource?: 'catalog' | 'registry' | 'auto'
  /** The manual registry price, per 1M — the API already normalized it. */
  readonly pricing?: CatalogPricing
  /** Tenant ids allowed to use the model; publish must not erase them. */
  readonly tenants?: readonly string[]
  /** Availability window, as authored in registry.yaml. */
  readonly availableFrom?: string
  readonly availableUntil?: string
  /** Where it is served. */
  readonly targets: readonly DraftTarget[]
}

/** The draft registry. */
export interface DraftRegistry {
  /** The logical models, in the catalog's order plus any added ones. */
  readonly models: readonly DraftModel[]
}

/** One validation problem. */
export interface DraftProblem {
  /** The logical model id, or `<unknown>`. */
  readonly model: string
  /** The field the problem is about, in registry.yaml terms. */
  readonly field: string
  /** Why the registry would reject it. */
  readonly reason: string
}

/**
 * Seed a draft from the catalog the data plane reported.
 *
 * This is a **copy**, not a publish: nothing here touches the server.
 * @param models - the catalog's models.
 * @returns the draft.
 */
export function draftFromCatalog(models: readonly CatalogModel[]): DraftRegistry {
  return {
    models: models.map(model => ({
      id: model.id,
      ...(model.canonicalId !== undefined ? { canonicalId: model.canonicalId } : {}),
      capabilities: (model.capabilities ?? []).filter(isCapability),
      tiers: [...(model.tiers ?? [])],
      ...(model.cache !== undefined ? { cache: model.cache } : {}),
      ...(model.notes !== undefined ? { notes: model.notes } : {}),
      ...(model.priceSource !== undefined ? { priceSource: model.priceSource } : {}),
      ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
      ...(model.tenants !== undefined && model.tenants.length > 0 ? { tenants: [...model.tenants] } : {}),
      ...(model.availableFrom !== undefined ? { availableFrom: model.availableFrom } : {}),
      ...(model.availableUntil !== undefined ? { availableUntil: model.availableUntil } : {}),
      targets: (model.targets ?? []).map(target => ({
        provider: target.provider,
        ...(target.model !== undefined ? { model: target.model } : {}),
        ...(target.snapshot !== undefined ? { snapshot: target.snapshot } : {}),
        ...(target.region !== undefined ? { region: target.region } : {}),
        // A catalog target with no weight routes at 1; the registry says the
        // same, so the draft states it rather than leaving a hole.
        weight: target.weight ?? 1,
        ...(target.health !== undefined && isHealthState(target.health.state) ? { health: target.health.state } : {}),
      })),
    })),
  }
}

/**
 * The models the catalog still reports but the draft no longer contains.
 *
 * A deletion takes effect at the next publish, so these models are still live
 * in the active generation and still billed. Routing renders them so the
 * operator can see the blast radius and restore one; Pricing renders them
 * read-only. There is no separate `retired` state: absent from the draft is
 * `deleted`, before and after the generation catches up.
 * @param catalogModels - the models the data plane reports.
 * @param draft - the effective draft (saved draft plus imports), or `null`
 *   before it seeds.
 * @returns the pending deletions, in catalog order, as draft descriptors.
 */
export function pendingDeletions(
  catalogModels: readonly CatalogModel[],
  draft: DraftRegistry | null,
): readonly DraftModel[] {
  if (draft === null) return []
  const present = new Set(draft.models.map(model => model.id))
  return draftFromCatalog(catalogModels.filter(model => !present.has(model.id))).models
}

/**
 * Accept a pricing block only when it is already in the console's one unit.
 *
 * An active registry document still carries the form the operator authored,
 * which may be per 1K. The control plane's `/admin/catalog` normalizes both
 * forms; Revert passes those rows in `pricedModels`, so a legacy block never
 * needs a second (drifting) conversion in the browser.
 */
function normalizedPricing(value: unknown): CatalogPricing | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const pricing = value as Record<string, unknown>
  if (pricing['unit'] !== 'per1m' || typeof pricing['input'] !== 'number' || typeof pricing['output'] !== 'number') return undefined
  return pricing as unknown as CatalogPricing
}

/**
 * Rebuild a draft from the active signed generation, not the merged catalog.
 *
 * A staged publish updates the catalog's authoring rows; Revert must restore
 * the generation that actually bills. The document owns every descriptor
 * field — including cache, tenancy, availability and target snapshots — and the
 * catalog contributes only the normalized per-1M price for each id.
 * @param document - the active registry bundle, widened beyond its generation.
 * @param pricedModels - `/admin/catalog` rows supplying normalized pricing.
 * @returns a renderable draft of the active generation.
 */
export function draftFromRegistryDocument(
  document: RegistryBundleSummary,
  pricedModels: readonly CatalogModel[] = [],
): DraftRegistry {
  const priced = new Map(pricedModels.map(model => [model.id, model]))
  const models: DraftModel[] = []
  for (const raw of document.models ?? []) {
    if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id.trim().length === 0) continue
    const catalog = priced.get(raw.id)
    const capabilities = (raw.capabilities ?? catalog?.capabilities ?? []).filter(isCapability)
    const tiers = [...(raw.tiers ?? catalog?.tiers ?? [])]
    const targets = (raw.targets ?? catalog?.targets ?? []).flatMap((target): DraftTarget[] => {
      if (target === null || typeof target !== 'object') return []
      return [{
        provider: target.provider,
        ...(target.model !== undefined ? { model: target.model } : {}),
        ...(target.snapshot !== undefined ? { snapshot: target.snapshot } : {}),
        ...(target.region !== undefined ? { region: target.region } : {}),
        weight: target.weight ?? 1,
        ...(target.health !== undefined && isHealthState(target.health.state) ? { health: target.health.state } : {}),
      }]
    })
    const pricing = catalog?.pricing ?? normalizedPricing(raw.pricing)
    models.push({
      id: raw.id,
      ...(raw.canonicalId !== undefined ? { canonicalId: raw.canonicalId } : {}),
      capabilities,
      tiers,
      ...(raw.cache !== undefined ? { cache: raw.cache } : {}),
      ...(raw.notes !== undefined ? { notes: raw.notes } : {}),
      ...(raw.priceSource !== undefined ? { priceSource: raw.priceSource } : {}),
      ...(pricing !== undefined ? { pricing } : {}),
      ...(Array.isArray(raw.tenants) && raw.tenants.length > 0 ? { tenants: [...raw.tenants] } : {}),
      ...(typeof raw.availableFrom === 'string' ? { availableFrom: raw.availableFrom } : {}),
      ...(typeof raw.availableUntil === 'string' ? { availableUntil: raw.availableUntil } : {}),
      targets,
    })
  }
  return { models }
}

/** Whether a model id already exists in the draft. */
export function hasModel(draft: DraftRegistry, id: string): boolean {
  return draft.models.some(model => model.id === id)
}

/**
 * Rebuild a draft from the models a previous save persisted.
 *
 * The server stores the screen's own shape verbatim, but a torn or older row
 * must not crash the table: each model is checked for the fields the screen
 * dereferences (`id`, `targets`), and an entry that cannot be rendered is
 * dropped rather than producing `undefined.map`.
 * @param models - the stored, untyped models.
 * @returns a renderable draft.
 */
export function draftFromStored(models: readonly unknown[]): DraftRegistry {
  const parsed: DraftModel[] = []
  for (const raw of models) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const value = raw as Record<string, unknown>
    const id = value['id']
    if (typeof id !== 'string' || id.trim().length === 0) continue
    const capabilities = Array.isArray(value['capabilities'])
      ? value['capabilities'].filter((entry): entry is RegistryCapability => typeof entry === 'string' && isCapability(entry))
      : []
    const tiers = Array.isArray(value['tiers'])
      ? value['tiers'].filter((entry): entry is string => typeof entry === 'string')
      : []
    const targets = Array.isArray(value['targets'])
      ? value['targets'].flatMap((entry): DraftTarget[] => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return []
        const target = entry as Record<string, unknown>
        if (typeof target['provider'] !== 'string') return []
        return [{
          provider: target['provider'],
          ...(typeof target['model'] === 'string' ? { model: target['model'] } : {}),
          ...(typeof target['snapshot'] === 'string' ? { snapshot: target['snapshot'] } : {}),
          ...(typeof target['region'] === 'string' ? { region: target['region'] } : {}),
          weight: typeof target['weight'] === 'number' && Number.isFinite(target['weight']) ? target['weight'] : 1,
          ...(typeof target['health'] === 'string' && isHealthState(target['health']) ? { health: target['health'] } : {}),
        }]
      })
      : []
    parsed.push({
      id,
      ...(typeof value['canonicalId'] === 'string' ? { canonicalId: value['canonicalId'] } : {}),
      capabilities,
      tiers,
      ...(value['cache'] !== undefined && typeof value['cache'] === 'object' ? { cache: value['cache'] as CatalogCachePolicy } : {}),
      ...(typeof value['notes'] === 'string' ? { notes: value['notes'] } : {}),
      ...(value['priceSource'] === 'catalog' || value['priceSource'] === 'registry' || value['priceSource'] === 'auto'
        ? { priceSource: value['priceSource'] }
        : {}),
      ...(value['pricing'] !== undefined && typeof value['pricing'] === 'object' ? { pricing: value['pricing'] as DraftModel['pricing'] } : {}),
      ...(Array.isArray(value['tenants']) && value['tenants'].length > 0
        ? { tenants: value['tenants'].filter((entry): entry is string => typeof entry === 'string') }
        : {}),
      ...(typeof value['availableFrom'] === 'string' ? { availableFrom: value['availableFrom'] } : {}),
      ...(typeof value['availableUntil'] === 'string' ? { availableUntil: value['availableUntil'] } : {}),
      targets,
    })
  }
  return { models: parsed }
}

/** Append a model, refusing a duplicate id. */
export function addModel(draft: DraftRegistry, model: DraftModel): DraftRegistry {
  return hasModel(draft, model.id) ? draft : { models: [...draft.models, model] }
}

/** Remove one logical model from the draft. */
export function deleteModel(draft: DraftRegistry, modelId: string): DraftRegistry {
  return { models: draft.models.filter(model => model.id !== modelId) }
}

/** Replace one model's target by index, immutably. */
function withTarget(
  draft: DraftRegistry,
  modelId: string,
  targetIndex: number,
  change: (target: DraftTarget) => DraftTarget,
): DraftRegistry {
  return {
    models: draft.models.map(model => model.id !== modelId
      ? model
      : {
        ...model,
        targets: model.targets.map((target, index) => (index === targetIndex ? change(target) : target)),
      }),
  }
}

/** Set a target's weight. */
export function setTargetWeight(draft: DraftRegistry, modelId: string, targetIndex: number, weight: number): DraftRegistry {
  return withTarget(draft, modelId, targetIndex, target => ({ ...target, weight }))
}

/** Set (or clear) a target's region. The value is stored as typed; the emitter trims. */
export function setTargetRegion(draft: DraftRegistry, modelId: string, targetIndex: number, region: string): DraftRegistry {
  return withTarget(draft, modelId, targetIndex, target => (region.trim().length === 0 ? withoutKey(target, 'region') : { ...target, region }))
}

/** Set (or clear) a target's health. */
export function setTargetHealth(
  draft: DraftRegistry,
  modelId: string,
  targetIndex: number,
  health: RegistryHealthState | undefined,
): DraftRegistry {
  return withTarget(draft, modelId, targetIndex, target => (health === undefined ? withoutKey(target, 'health') : { ...target, health }))
}

/** Replace one model, immutably. */
function withModel(draft: DraftRegistry, modelId: string, change: (model: DraftModel) => DraftModel): DraftRegistry {
  return { models: draft.models.map(model => (model.id === modelId ? change(model) : model)) }
}

/** Set a model's price source. */
export function setModelPriceSource(
  draft: DraftRegistry,
  modelId: string,
  source: 'catalog' | 'registry' | 'auto',
): DraftRegistry {
  return withModel(draft, modelId, (model) => {
    if (source !== 'catalog') return { ...model, priceSource: source }
    // Catalog is exclusive: drop the manual price so the draft cannot carry a
    // shadow price the registry would reject.
    const { pricing: _pricing, ...rest } = model
    return { ...rest, priceSource: source }
  })
}

/** Set (or clear) a model's manual registry price. */
export function setModelPricing(
  draft: DraftRegistry,
  modelId: string,
  pricing: DraftModel['pricing'],
): DraftRegistry {
  return withModel(draft, modelId, model => (pricing === undefined
    ? withoutKey(model, 'pricing')
    : { ...model, pricing }))
}

/**
 * Set (or clear) a model's notes.
 *
 * Notes are registry data, not a browser scratchpad: the value is stored on the
 * draft model so both publish mappers carry it and a signed publish round-trips
 * it through the catalog. An empty value clears the key rather than leaving an
 * empty string in the descriptor.
 */
export function setModelNotes(draft: DraftRegistry, modelId: string, notes: string): DraftRegistry {
  return withModel(draft, modelId, model => (notes.trim().length === 0
    ? withoutKey(model, 'notes')
    : { ...model, notes }))
}

/** Drop an optional key without leaving it `undefined`. */
function withoutKey<T extends object, K extends keyof T>(value: T, key: K): T {
  const copy = { ...value }
  delete copy[key]
  return copy
}

/**
 * Validate the draft with the registry's own rules.
 *
 * The three that matter and are easy to lose in a UI: a model needs a
 * capability, a target needs a provider, and a weight is a non-negative
 * number. A duplicate logical id is the fourth — two models with one name make
 * `/v1/models` and the route disagree.
 * @param draft - the draft.
 * @returns every problem, in model order; empty when the draft would install.
 */
export function validateDraft(draft: DraftRegistry): readonly DraftProblem[] {
  const problems: DraftProblem[] = []
  const seen = new Set<string>()
  for (const model of draft.models) {
    if (model.id.trim().length === 0) problems.push({ model: '<unknown>', field: 'id', reason: translate('console.lib.registryDraft.aModelNeedsANonEmptyId') })
    else if (seen.has(model.id)) problems.push({ model: model.id, field: 'id', reason: translate('console.lib.registryDraft.theModelIdIdIsDeclaredMoreThanOnce', { id: model.id }) })
    seen.add(model.id)
    if (model.canonicalId !== undefined && model.canonicalId.trim().length === 0) {
      problems.push({ model: model.id, field: 'canonicalId', reason: translate('console.lib.registryDraft.anEmptyCanonicalidIsNotAGroupingKey') })
    }
    if (model.capabilities.length === 0) {
      problems.push({ model: model.id, field: 'capabilities', reason: translate('console.lib.registryDraft.theModelDeclaresNoCapabilityCapabilitiesAreStatedNeverGuessed') })
    }
    if (model.targets.length === 0) {
      problems.push({ model: model.id, field: 'targets', reason: translate('console.lib.registryDraft.theModelNeedsAtLeastOneTarget') })
    }
    const source = model.priceSource ?? (model.pricing !== undefined ? 'auto' : 'catalog')
    if (source === 'registry' && model.pricing === undefined) {
      problems.push({ model: model.id, field: 'pricing', reason: translate('console.lib.registryDraft.theRegistryPriceSourceNeedsAPricingBlock') })
    }
    if (source === 'catalog' && model.pricing !== undefined) {
      problems.push({ model: model.id, field: 'pricing', reason: translate('console.lib.registryDraft.theCatalogPriceSourceMustNotCarryAShadowPricingBlock') })
    }
    if (model.pricing !== undefined) {
      if (!Number.isFinite(model.pricing.input) || model.pricing.input < 0
        || !Number.isFinite(model.pricing.output) || model.pricing.output < 0) {
        problems.push({ model: model.id, field: 'pricing', reason: translate('console.lib.registryDraft.pricingNeedsNonNegativeInputAndOutputRates') })
      }
    }
    if (model.cache !== undefined) {
      const { minPrefixTokens, increment, style } = model.cache
      if (minPrefixTokens !== undefined && (!Number.isInteger(minPrefixTokens) || minPrefixTokens < 0)) {
        problems.push({ model: model.id, field: 'cache.minPrefixTokens', reason: translate('console.lib.registryDraft.theCacheMinimumMustBeANonNegativeInteger') })
      }
      if (increment !== undefined && (!Number.isInteger(increment) || increment <= 0)) {
        problems.push({ model: model.id, field: 'cache.increment', reason: translate('console.lib.registryDraft.theCacheIncrementMustBeAPositiveInteger') })
      }
      if (style !== undefined && !['anthropic', 'openai', 'none'].includes(style)) {
        problems.push({ model: model.id, field: 'cache.style', reason: translate('console.lib.registryDraft.cacheStyleMustBeAnthropicOpenaiOrNone') })
      }
    }
    for (const [index, target] of model.targets.entries()) {
      if (target.provider.trim().length === 0) {
        problems.push({ model: model.id, field: `targets[${index}].provider`, reason: translate('console.lib.registryDraft.aTargetNeedsAProvider') })
      }
      if (!Number.isFinite(target.weight) || target.weight < 0) {
        problems.push({ model: model.id, field: `targets[${index}].weight`, reason: translate('console.lib.registryDraft.aWeightMustBeAFiniteNonNegativeNumber') })
      }
    }
  }
  return problems
}

/** Whether a draft would install. */
export function draftOk(draft: DraftRegistry): boolean {
  return validateDraft(draft).length === 0
}

/** Group models by `canonicalId`, in first-appearance order. */
export function groupDraft(draft: DraftRegistry): Array<{ readonly canonicalId: string | undefined; readonly models: readonly DraftModel[] }> {
  const groups: Array<{ canonicalId: string | undefined; models: DraftModel[] }> = []
  for (const model of draft.models) {
    const existing = groups.find(group => group.canonicalId === model.canonicalId)
    if (existing !== undefined) existing.models.push(model)
    else groups.push({ canonicalId: model.canonicalId, models: [model] })
  }
  return groups
}

/** The provider ids the draft's targets name, in first-appearance order. */
export function draftProviders(draft: DraftRegistry): string[] {
  const providers: string[] = []
  for (const model of draft.models) {
    for (const target of model.targets) {
      if (target.provider.length > 0 && !providers.includes(target.provider)) providers.push(target.provider)
    }
  }
  return providers
}

/** Render the draft as `registry.yaml`. */
export function emitRegistryYaml(draft: DraftRegistry): string {
  const lines = [
    translate('console.lib.registryDraft.registryYamlADraftEditedInTheAifudogsConsole'),
    '#',
    translate('console.lib.registryDraft.theConsolePublishesTheCompleteRegistryThroughTheAuthenticated'),
    translate('console.lib.registryDraft.controlPlaneRegistryEndpointThisFileIsAPortableCopy'),
    '#',
    translate('console.lib.registryDraft.providersIsAStubTheCatalogDoesNotCarryAnEndpointOrA'),
    translate('console.lib.registryDraft.credentialFillInBaseurlAndCredentialrefBeforeThisCanDial'),
    'version: 1',
    'providers:',
  ]
  const providers = draftProviders(draft)
  if (providers.length === 0) lines.push('  []')
  for (const provider of providers) {
    lines.push(`  - id: ${yaml(provider)}`)
    lines.push('    protocol: openai')
    lines.push('    # baseUrl: http://127.0.0.1:8000/v1')
    lines.push('    # credentialRef: PROVIDER_API_KEY')
  }
  lines.push('models:')
  if (draft.models.length === 0) {
    lines.push(translate('console.lib.registryDraft.addAModelBeforeCommittingThisFile'))
    return `${lines.join('\n')}\n`
  }
  let ungrouped = false
  for (const group of groupDraft(draft)) {
    for (const [index, model] of group.models.entries()) {
      if (index === 0) {
        if (group.canonicalId !== undefined) lines.push(`  # ── ${group.canonicalId} ──`)
        else if (!ungrouped) {
          lines.push(translate('console.lib.registryDraft.noCanonicalidDeclareOneD71'))
          ungrouped = true
        }
      }
      lines.push(`  - id: ${yaml(model.id)}`)
      if (model.canonicalId !== undefined) lines.push(`    canonicalId: ${yaml(model.canonicalId)}`)
      if (model.notes !== undefined) lines.push(`    notes: ${yaml(model.notes)}`)
      lines.push('    capabilities:')
      for (const capability of model.capabilities) lines.push(`      - ${capability}`)
      if (model.tiers.length > 0) {
        lines.push('    tiers:')
        for (const tier of model.tiers) lines.push(`      - ${yaml(tier)}`)
      }
      if (model.priceSource !== undefined) lines.push(`    priceSource: ${model.priceSource}`)
      if (model.tenants !== undefined && model.tenants.length > 0) {
        lines.push('    tenants:')
        for (const tenant of model.tenants) lines.push(`      - ${yaml(tenant)}`)
      }
      if (model.availableFrom !== undefined) lines.push(`    availableFrom: ${yaml(model.availableFrom)}`)
      if (model.availableUntil !== undefined) lines.push(`    availableUntil: ${yaml(model.availableUntil)}`)
      if (model.cache !== undefined) {
        lines.push('    cache:')
        if (model.cache.minPrefixTokens !== undefined) lines.push(`      minPrefixTokens: ${model.cache.minPrefixTokens}`)
        if (model.cache.increment !== undefined) lines.push(`      increment: ${model.cache.increment}`)
        if (model.cache.style !== undefined) lines.push(`      style: ${model.cache.style}`)
      }
      if (model.pricing !== undefined) {
        // The draft holds per-1M rates; emit the form the file authored so an
        // untouched per-1K registry stays byte-identical.
        const pricing = model.pricing
        const fields = ['cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite30m', 'cacheWrite1h', 'cacheWrite12h', 'reasoning'] as const
        lines.push('    pricing:')
        if (pricing.currency !== undefined) lines.push(`      currency: ${yaml(pricing.currency)}`)
        if ((pricing.authoredUnit ?? 'per1k') === 'per1k') {
          const to1k = (value: number): number => Number((value / 1000).toFixed(7))
          lines.push(`      inputPer1k: ${to1k(pricing.input)}`)
          lines.push(`      outputPer1k: ${to1k(pricing.output)}`)
          for (const field of fields) {
            const value = pricing[field]
            if (value !== undefined) lines.push(`      ${field}Per1k: ${to1k(value)}`)
          }
          if (pricing.tiers !== undefined && pricing.tiers.length > 0) {
            lines.push('      tiers:')
            for (const tier of pricing.tiers) {
              lines.push(`        - fromInputTokens: ${tier.fromInputTokens}`)
              lines.push(`          inputPer1k: ${to1k(tier.input)}`)
              lines.push(`          outputPer1k: ${to1k(tier.output)}`)
              for (const field of fields) {
                const value = tier[field]
                if (value !== undefined) lines.push(`          ${field}Per1k: ${to1k(value)}`)
              }
            }
          }
        }
        else {
          lines.push('      unit: per1m')
          lines.push('      rates:')
          lines.push(`        input: ${pricing.input}`)
          lines.push(`        output: ${pricing.output}`)
          for (const field of fields) {
            const value = pricing[field]
            if (value !== undefined) lines.push(`        ${field}: ${value}`)
          }
          if (pricing.tiers !== undefined && pricing.tiers.length > 0) {
            lines.push('        tiers:')
            for (const tier of pricing.tiers) {
              lines.push(`          - fromInputTokens: ${tier.fromInputTokens}`)
              lines.push(`            input: ${tier.input}`)
              lines.push(`            output: ${tier.output}`)
              for (const field of fields) {
                const value = tier[field]
                if (value !== undefined) lines.push(`            ${field}: ${value}`)
              }
            }
          }
        }
      }
      lines.push('    targets:')
      for (const target of model.targets) {
        lines.push(`      - provider: ${yaml(target.provider)}`)
        if (target.model !== undefined) lines.push(`        model: ${yaml(target.model)}`)
        if (target.snapshot !== undefined) lines.push(`        snapshot: ${yaml(target.snapshot)}`)
        lines.push(`        weight: ${target.weight}`)
        const region = target.region?.trim()
        if (region !== undefined && region.length > 0) lines.push(`        region: ${yaml(region)}`)
        if (target.health !== undefined) lines.push(`        health:\n          state: ${target.health}`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}

/** Quote a YAML scalar only when it is unsafe to leave plain. */
function yaml(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ? value : JSON.stringify(value)
}
