// SPDX-License-Identifier: Apache-2.0
/**
 * The model registry (D71).
 *
 * `/v1/models` is derived from the registry **and** the caller's policy, not
 * from a hard-coded array: a model the tenant may not use is not listed, and
 * a model outside its effective-dated availability window is not listed
 * either. Route resolution reads the same descriptor, so the list and the
 * route can never disagree about what a model is.
 *
 * The descriptor has **two levels** (D71). The *logical model* is the name a
 * client asks for — `id`, `canonicalId`, capabilities, tiers, pricing,
 * availability. The *targets* are where it is served: each target names a
 * provider, an upstream model id, a weight, a region and health. A
 * {@link ModelProvider} — endpoint, protocol, credential reference — is
 * declared once and shared by every target that names it, so two models on one
 * endpoint no longer restate the endpoint or the key.
 *
 * `canonicalId` is the **reporting identity** (vendor/model) used to group "the
 * same model served elsewhere" for spend and chargeback. It is declared (or
 * resolved from an optional catalogue) and **never inferred** from a provider's
 * model list: the oMLX catalogue does not report model types, which is why
 * capability must not be inferred from it either. It is never parsed and
 * never callable; it may contain `/`.
 *
 * A client asks for a **model address**, not a canonical id: either
 * `<provider>/<model>` (one provider, no failover) or `<virtual_model>` (the
 * VM's ring over its 1-N models). A virtual model is a named, ordered set of
 * models; it references providers by id and never restates their endpoint,
 * credential or price. {@link parseModelAddress} is grammar-only and
 * {@link ModelRegistry.classifyAddress} decides what the address names.
 *
 * The registry also owns the routing facts: tier membership, weight,
 * region, cost, latency, health, capacity, and a snapshot identity. The
 * **deployment** ordering over those facts is exported here as the
 * {@link DEPLOYMENT_ORDER} term list, so the registry and
 * `@aifudogs/gateway-routing` read one definition — routing appends the
 * model-level tail (cost, latency, model id) to it. The edge stays acyclic:
 * routing depends on the registry, never the other way round.
 *
 * A bundle swap is **validate-then-commit**: every descriptor and
 * every target is checked first, and a single invalid entry — including a
 * target that names an unknown provider — leaves the previous generation
 * fully intact.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { RouteDecision } from '@aifudogs/gateway-core'

/**
 * What a model can do.
 *
 * The first five are the capabilities routing and the console have always
 * spoken. The rest exist because the operation vocabulary names a capability per
 * operation, and a model that declares none of them could never serve its
 * operation: `model-groups-and-key-entitlements-v3` maps `rerank:create` →
 * `rerank`, `images:*` → `image`, `audio:*` → `audio`, `video:generate` →
 * `video` and `moderations:create` → `moderation`.
 */
export type ModelCapability =
  | 'chat'
  | 'embedding'
  | 'vision'
  | 'tools'
  | 'reasoning'
  | 'rerank'
  | 'image'
  | 'audio'
  | 'video'
  | 'moderation'

/**
 * The wire protocol a provider speaks.
 *
 * OpenAI-compatible is the only protocol implemented; the union is a closed
 * enum so a configuration cannot name a protocol the adapter does not speak.
 */
export type ModelProtocol = 'openai'

/** The opt-in runtime readiness probe for one provider. */
export interface ModelProviderProbe {
  /** Whether the runtime probe is enabled. Absent means not probed. */
  readonly enabled?: boolean
  /** Health endpoint path; an absolute path resolves against the provider origin. */
  readonly healthPath?: string
  /** Whether this upstream affects gateway readiness. */
  readonly required?: boolean
  /** Per-provider probe timeout in milliseconds. */
  readonly timeoutMs?: number
}

/**
 * An endpoint plus a credential, declared once and shared by its targets.
 *
 * A provider with no `baseUrl` has **no HTTP endpoint**: only the in-process
 * mock can serve it. That is how a fresh checkout serves before an operator
 * points the gateway at a real model, and it is why `baseUrl` is optional at
 * the type level while a `registry.yaml` provider is expected to state one.
 */
export interface ModelProvider {
  /** The id a target names. */
  readonly id: string
  /** The protocol the provider speaks. */
  readonly protocol: ModelProtocol
  /** The endpoint base, including the API version segment. */
  readonly baseUrl?: string
  /**
   * The credential reference, resolved at dispatch. Absent means the
   * route sends no authorization header — the local-first default.
   */
  readonly credentialRef?: string
  /** The default residency region for this provider's targets. */
  readonly region?: string
  /** Extra headers sent with every request to this provider. */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional local-runtime readiness probe settings. */
  readonly probe?: ModelProviderProbe
}

/** A candidate's observed health. */
export type ModelHealthState = 'healthy' | 'degraded' | 'unknown' | 'unhealthy'

/**
 * One long-context rate tier for a model (D33).
 *
 * The tier is selected from the request's **total input** — ordinary,
 * cache-read and cache-write — which is the count the provider itself uses for
 * the boundary.
 */
export interface ModelPricingTier {
  /** The inclusive lower bound on the request's total input tokens. */
  readonly fromInputTokens: number
  /** Cost per 1,000 ordinary input tokens, in USD. */
  readonly inputPer1k: number
  /** Cost per 1,000 output tokens, in USD. */
  readonly outputPer1k: number
  /** Cost per 1,000 cache-read tokens, in USD; defaults to the tier's input rate. */
  readonly cacheReadPer1k?: number
  /** Cost per 1,000 cache-write tokens, in USD; defaults to the tier's input rate. */
  readonly cacheWritePer1k?: number
  /** Cost per 1,000 5-minute cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite5mPer1k?: number
  /** Cost per 1,000 30-minute cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite30mPer1k?: number
  /** Cost per 1,000 1-hour cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite1hPer1k?: number
  /** Cost per 1,000 12-hour cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite12hPer1k?: number
  /** Cost per 1,000 reasoning tokens; defaults to the tier's output rate. */
  readonly reasoningPer1k?: number
}

/** The unit a registry pricing block is authored in. */
export type PricingUnit = 'per1k' | 'per1m'

/**
 * A long-context tier in the `unit` + `rates` form. Every rate inherits the
 * block's unit; `fromInputTokens` is a token count and has no unit.
 */
export interface ModelPricingRatesTier {
  readonly fromInputTokens: number
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly cacheWrite5m?: number
  readonly cacheWrite30m?: number
  readonly cacheWrite1h?: number
  readonly cacheWrite12h?: number
  readonly reasoning?: number
}

/** The `rates` half of form B: one unit for the whole block. */
export interface ModelPricingRates {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly cacheWrite5m?: number
  readonly cacheWrite30m?: number
  readonly cacheWrite1h?: number
  readonly cacheWrite12h?: number
  readonly reasoning?: number
  readonly tiers?: readonly ModelPricingRatesTier[]
}

/**
 * Form B — an explicit `unit` and unit-free `rates`. `unit: per1k` is legal so
 * switching units is a one-line edit; `unit: per1m` is the form new models use.
 */
export interface RatesModelPricing {
  readonly unit: PricingUnit
  readonly rates: ModelPricingRates
  readonly currency?: string
  readonly billingCurrency?: string
}

/**
 * One model's price, in USD per 1,000 tokens (form A, the legacy authored form).
 *
 * The registry states the rate the provider charges; the accounting rate card
 * is per 1,000,000, so the composition root multiplies by 1,000. A model with
 * no pricing block is unpriced rather than free. A block that declares only a
 * currency (and optionally `billingCurrency`) is equally unpriced: it labels
 * the list a catalog edit will use without inventing a zero rate. New blocks
 * may instead use {@link RatesModelPricing}; `ratesOf()` is the one place the
 * two forms meet.
 */
export interface ModelPricing {
  /** Cost per 1,000 ordinary input tokens, in USD; absent in a currency-only block. */
  readonly inputPer1k?: number
  /** Cost per 1,000 output tokens, in USD; absent in a currency-only block. */
  readonly outputPer1k?: number
  /** Cost per 1,000 cache-read tokens, in USD; defaults to the input rate. */
  readonly cacheReadPer1k?: number
  /** Cost per 1,000 cache-write tokens, in USD; defaults to the input rate. */
  readonly cacheWritePer1k?: number
  /** Cost per 1,000 5-minute cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite5mPer1k?: number
  /** Cost per 1,000 30-minute cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite30mPer1k?: number
  /** Cost per 1,000 1-hour cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite1hPer1k?: number
  /** Cost per 1,000 12-hour cache-write tokens; defaults to `cacheWritePer1k`. */
  readonly cacheWrite12hPer1k?: number
  /** Cost per 1,000 reasoning tokens, in USD; defaults to the output rate. */
  readonly reasoningPer1k?: number
  /** Long-context rate tiers; absent means one flat rate (D33). */
  readonly tiers?: readonly ModelPricingTier[]
  /** The registry-authored list's currency; defaults to `pricing.currency`. */
  readonly currency?: string
  /** Which list bills; defaults to `pricing.currency`. */
  readonly billingCurrency?: string
}

/** The canonical legacy shape every per-1K consumer reads. */
export type Per1kRates = ModelPricing

/** Either authored form. Only {@link ratesOf} interprets the unit. */
export type AuthoredModelPricing = ModelPricing | RatesModelPricing

/**
 * The form `toAuthored` writes: `per1k` is the legacy `*Per1k` form, `per1m`
 * is form B with `unit: per1m`, and `rates-per1k` is form B with `unit: per1k`.
 */
export type AuthoredForm = 'per1k' | 'per1m' | 'rates-per1k'

/** The health facts routing uses as a tiebreak. */
export interface ModelHealth {
  /** The current state. */
  readonly state: ModelHealthState
  /** In-flight requests, when the provider reports them. */
  readonly inFlight?: number
  /** When the state was observed (ISO 8601). */
  readonly observedAt?: string
}

/**
 * One place a logical model is served.
 *
 * The target carries the routing facts — weight, region, health, snapshot —
 * because they are facts about **a deployment**, not about the model. A model
 * served by two providers has two targets and one price.
 */
export interface ModelTarget {
  /** The provider that serves it, by id. */
  readonly provider: string
  /** The provider's model id, when it differs from the registry id. */
  readonly model?: string
  /** The provider's pinned revision, when it has one. */
  readonly snapshot?: string
  /** The target's residency region; the provider's region is the default. */
  readonly region?: string
  /** The routing weight; higher is preferred. Defaults to 1. */
  readonly weight?: number
  /** Observed health for this target. */
  readonly health?: ModelHealth
}

/**
 * The model's L0 prompt-cache facts (D-C1).
 *
 * The minimum and the granularity belong to the model behind the provider, not
 * to the deployment: OpenAI's families want 1024 tokens and round to 128,
 * Anthropic's minimum is model-dependent, and a local llama.cpp server caches
 * from a few hundred. Declaring them on the model keeps `cache.l0` in the
 * deployment config as the default for everything that does not state its own.
 */
export interface ModelCachePolicy {
  /** The smallest prefix this model's provider will cache, in tokens. */
  readonly minPrefixTokens?: number
  /** The cacheable-region granularity, in tokens (128 for OpenAI, 1 for Anthropic). */
  readonly increment?: number
  /** The wire family the model caches with; omitted means the provider's family. */
  readonly style?: 'anthropic' | 'openai' | 'none'
}

/** Which form a model address takes. */
export type ModelAddressKind = 'provider' | 'virtual_model'
/**
 * A parsed model address: one or two addressable segments.
 *
 * The parser is **grammar-only**: it says how many segments the
 * caller wrote and folds them to lower case. It does not decide whether the
 * first segment is a provider or a virtual model — that is the registry's
 * classification, because a virtual-model id has no prefix to read.
 */
export interface ModelAddress {
  /** The folded segments: `[first]` or `[first, model]`. */
  readonly segments: readonly [string] | readonly [string, string]
}

/** What a parsed address names, once the registry has classified it. */
export type AddressClassification =
  | {
    readonly kind: 'provider'
    /** The provider id — the first segment. */
    readonly provider: string
    /** The gateway model id — the second segment. */
    readonly model: string
  }
  | {
    readonly kind: 'virtual_model'
    /** The virtual-model id — the only segment. */
    readonly id: string
  }

/** The upstream-routing strategies a virtual model may declare. */
export type UpstreamRoutingStrategy = 'disabled' | 'round_robin'

/**
 * A virtual model's upstream routing.
 *
 * The strategy selects **models**, never providers: the provider list inside
 * each entry is the failover chain. `disabled` turns rotation off and leaves
 * failover on, which is the default.
 */
export interface UpstreamRouting {
  /** The rotation strategy; defaults to `disabled`. */
  readonly strategy?: UpstreamRoutingStrategy
}

/** An ordered model entry inside a virtual model. */
export interface VirtualModelEntry {
  /** The gateway model id; must exist and must be slash-free. */
  readonly model: string
  /**
   * The providers to try, in admin order. Omitted means every target of the
   * model, in the registry's declaration order. A named provider must be a
   * target of that model.
   */
  readonly providers?: readonly string[]
}

/**
 * A named, ordered set of 1-N models: a virtual model.
 *
 * The VM is **registry data**, not tenant data: it is validated and signed
 * with the registry generation, and its id shares the first-segment namespace
 * with provider ids. It owns no provider fact — weight, region, credential,
 * price and health stay on the model's targets.
 */
export interface VirtualModel {
  /**
   * The id: lower-case, slash-free, unique in the first-segment namespace.
   * `v_` is the convention; `grp_` ids from v2 remain valid.
   */
  readonly id: string
  /** At least one entry; one entry per model id. */
  readonly models: readonly VirtualModelEntry[]
  /** How a VM address selects its first model; defaults to `disabled`. */
  readonly upstreamRouting?: UpstreamRouting
  /** The emergency stop. A disabled VM refuses at request time. */
  readonly disabled?: boolean
  /** The pair-attempt cap; 1..{@link MAX_MAX_ATTEMPTS}; default eligible pairs. */
  readonly maxAttempts?: number
}

/** @deprecated Use {@link VirtualModelEntry}. */
export type GroupEntry = VirtualModelEntry

/** @deprecated Use {@link VirtualModel}. */
export type ModelGroup = VirtualModel

/** One logical model's descriptor. */
export interface ModelDescriptor {
  /** The id a client asks for. */
  readonly id: string
  /**
   * The **reporting identity** (D71): vendor/model, used to group the same
   * model served elsewhere for spend and chargeback.
   *
   * It is declared by the operator or resolved from a catalogue and never
   * inferred from a provider's model list. It is never parsed for routing and
   * never callable, so it may contain `/`; the model address is derived from
   * the provider and the model `id` instead.
   */
  readonly canonicalId?: string
  /** What the model can do. */
  readonly capabilities: readonly ModelCapability[]
  /**
   * The tenants that may see and use the model. Omitted means every tenant —
   * an empty array means none.
   */
  readonly tenants?: readonly string[]
  /** The tiers this model belongs to; a rule binds to a tier, never a raw model id. */
  readonly tiers?: readonly string[]
  /** Where the model is served; the first target is its primary target. */
  readonly targets: readonly ModelTarget[]
  /**
   * Where the price comes from (D-BILL-1).
   *
   * `catalog` is the default: the catalog prices the model and a `pricing`
   * block is rejected. `registry` requires `pricing`. `auto` tries the catalog
   * first and falls back to `pricing`.
   */
  readonly priceSource?: 'catalog' | 'registry' | 'auto'
  /** The model's price; absent means unpriced under `registry`/`auto`, never free. */
  readonly pricing?: ModelPricing
  /** The first instant the model is available (ISO 8601). */
  readonly availableFrom?: string
  /** The instant the model stops being available (ISO 8601). */
  readonly availableUntil?: string
  /** Observed p50 latency in milliseconds. */
  readonly latencyMs?: number
  /**
   * The model's L0 prompt-cache facts, when they differ from the family default.
   *
   * The `cacheLookup` phase reads this through the composition root, so the
   * plan's minimum and increment are the model's own rather than one global
   * number for a mixed registry.
   */
  readonly cache?: ModelCachePolicy
  /**
   * An optional operator-authored note about the model.
   *
   * It is descriptive metadata only: it is never parsed for routing or
   * entitlement, and a bundle may carry it without a format bump because it is
   * covered by the signature along with every other descriptor field.
   */
  readonly notes?: string
}

/** The context a visibility decision is made in. */
export interface VisibilityContext {
  /** The tenant making the request. */
  readonly tenant: string
  /** The instant to evaluate availability at; defaults to now. */
  readonly at?: Date
}

/** The constraints a target selection is made under. */
export interface TargetConstraints {
  /** The required residency region; a hard filter, like the tier path's. */
  readonly region?: string
}

/**
 * The caller-selected filters on a virtual-model → pair expansion.
 *
 * An omitted field means "no filter": the entitlement consumers expand a key
 * live but have no tenant or residency to filter by, so they see every pair
 * the VM can name. The request path supplies both, so its route ring is
 * narrowed to what this caller can actually dial.
 */
export interface VirtualModelPairContext {
  /** The caller, for per-model visibility; omitted for an entitlement view. */
  readonly visibility?: VisibilityContext
  /** The required residency region; omitted for no residency constraint. */
  readonly region?: string
}

/**
 * One expanded `(provider, model)` pair of a virtual model.
 *
 * Carries the descriptor and target so any consumer can project its own shape
 * (a `RouteDecision`, a grant, a pair key) without re-resolving the pair.
 */
export interface VirtualModelPair {
  /** The provider that serves the pair. */
  readonly provider: string
  /** The gateway model id, never the served-model name. */
  readonly model: string
  /** The descriptor the entry resolved to. */
  readonly descriptor: ModelDescriptor
  /** The target that survived the existence/region filter. */
  readonly target: ModelTarget
}

/** The registry's options. */
export interface ModelRegistryOptions {
  /** The clock, injected so availability is testable. */
  readonly now?: () => Date
  /**
   * The providers the targets name, as a list or an id-keyed map.
   *
   * Providers are registered before the models, so a target that names one is
   * validated against the same generation it belongs to.
   */
  readonly providers?: readonly ModelProvider[] | ReadonlyMap<string, ModelProvider>
}

/** A validated, immutable view of the registry at one generation. */
export interface RegistrySnapshot {
  /** The generation id — changes on every committed swap. */
  readonly generation: string
  /** The descriptors, in registration order. */
  readonly models: readonly ModelDescriptor[]
  /** The virtual models, in declaration order. */
  readonly virtualModels: readonly VirtualModel[]
  /** @deprecated Alias of {@link virtualModels}, kept for one release. */
  readonly groups: readonly VirtualModel[]
}

/** Options for a validate-then-commit bundle swap. */
export interface BundleSwapOptions {
  /** The generation id the bundle declares; a fresh one is minted when absent. */
  readonly generation?: string
  /**
   * The providers the bundle declares. They are installed only when every
   * model validates, so a rejected bundle leaves the endpoint set untouched.
   */
  readonly providers?: readonly ModelProvider[]
  /**
   * The virtual models the bundle declares. Omitted means none; every VM is
   * validated (grammar, membership, provider references, strategy) before any
   * mutation, so a rejected VM leaves the previous generation fully intact.
   */
  readonly virtualModels?: readonly VirtualModel[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly VirtualModel[]
  /**
   * Validate one descriptor. Returning a string rejects the **whole** bundle
   * with that message; the previous generation stays in place.
   */
  readonly validate?: (model: ModelDescriptor) => string | undefined
}

/** A bundle swap that was rejected before any mutation. */
export class BundleValidationError extends Error {
  /** The offending model id. */
  readonly model: string
  /** Why it was rejected. */
  readonly reason: string

  constructor(model: string, reason: string) {
    super(`the model bundle was rejected at "${model}": ${reason}`)
    this.name = 'BundleValidationError'
    this.model = model
    this.reason = reason
  }
}

/** A bundle swap that a virtual model rejected before any mutation. */
export class VirtualModelValidationError extends Error {
  /** The offending virtual-model id. */
  readonly virtualModel: string
  /** Why it was rejected. */
  readonly reason: string

  constructor(virtualModel: string, reason: string) {
    super(`the model bundle was rejected at virtual model "${virtualModel}": ${reason}`)
    this.name = 'VirtualModelValidationError'
    this.virtualModel = virtualModel
    this.reason = reason
  }
}

/** @deprecated Use {@link VirtualModelValidationError}. */
export class GroupValidationError extends VirtualModelValidationError {
  constructor(group: string, reason: string) {
    super(group, reason)
    this.name = 'GroupValidationError'
  }
}

/** The default number of distinct pairs one address may attempt when unrecorded. */
export const DEFAULT_MAX_ATTEMPTS = 10

/** The largest attempt cap a virtual model may declare. */
export const MAX_MAX_ATTEMPTS = 10

/** The longest operator note a model descriptor may carry. */
export const MAX_MODEL_NOTES_LENGTH = 240

/**
 * Validate a model descriptor's optional `notes`, the one rule the YAML reader
 * and the signed-bundle producer both run so they cannot disagree about what a
 * legal note is.
 * @param notes - the raw value.
 * @returns why it is invalid, or `undefined` when it is absent or valid.
 */
export function modelNotesProblem(notes: unknown): string | undefined {
  if (notes === undefined) return undefined
  if (typeof notes !== 'string') return 'an invalid "notes"'
  if (notes.trim().length === 0) return 'an empty "notes"'
  if (notes.trim().length > MAX_MODEL_NOTES_LENGTH) {
    return `"notes" longer than ${MAX_MODEL_NOTES_LENGTH} characters`
  }
  return undefined
}

/** The strategies a virtual model may declare; an unknown one is refused. */
export const UPSTREAM_ROUTING_STRATEGIES: readonly UpstreamRoutingStrategy[] = Object.freeze([
  'disabled',
  'round_robin',
])

/** The default upstream routing: rotation off, failover on. */
export const DEFAULT_UPSTREAM_ROUTING: UpstreamRouting = Object.freeze({ strategy: 'disabled' })

/** The one id grammar: lower-case, slash-free, one segment. */
const ADDRESSABLE_ID = /^[a-z0-9][a-z0-9._-]*$/

/**
 * Whether an id matches `[a-z0-9][a-z0-9._-]*` and contains no `/`.
 *
 * The grammar is the same for providers, models and virtual models: one
 * lower-case, slash-free segment, because the model address puts at most one
 * `/` after the first segment. Input case is folded by {@link parseModelAddress};
 * a stored id is lower-case.
 * @param id - the id to check.
 * @returns whether the id is addressable.
 */
export function isAddressableId(id: string): boolean {
  return ADDRESSABLE_ID.test(id)
}

/**
 * Split a model address into its grammar-only segments.
 *
 * One or two addressable segments parse; zero, three or more, an empty segment
 * or a segment outside the id grammar yields `undefined`. Case is folded to
 * lower-case, so a client's `V_Chat` names the stored `v_chat`.
 *
 * The parser does **not** say what the first segment is: a virtual-model id
 * has no prefix, so classification belongs to the registry
 * ({@link ModelRegistry.classifyAddress}).
 * @param address - the requested model address.
 * @returns the parsed segments, or `undefined` when it is not an address.
 */
export function parseModelAddress(address: string): ModelAddress | undefined {
  if (typeof address !== 'string' || address.length === 0) return undefined
  const parts = address.split('/')
  if (parts.length !== 1 && parts.length !== 2) return undefined
  const folded: string[] = []
  for (const part of parts) {
    const segment = part.toLowerCase()
    if (!isAddressableId(segment)) return undefined
    folded.push(segment)
  }
  return { segments: folded.length === 1 ? [folded[0]!] : [folded[0]!, folded[1]!] }
}

/** The first problem a virtual-model set has, if any. */
export interface VirtualModelProblem {
  /** The virtual model the problem belongs to. */
  readonly virtualModel: string
  /** Why it was rejected. */
  readonly reason: string
}

/** @deprecated Use {@link VirtualModelProblem}. */
export type GroupProblem = VirtualModelProblem

/** Read the strategy a VM declares, defaulting to `disabled`. */
export function strategyOf(virtualModel: VirtualModel): UpstreamRoutingStrategy {
  return virtualModel.upstreamRouting?.strategy ?? 'disabled'
}

/**
 * Check one virtual model against the models and providers of a generation.
 * @param virtualModel - the VM under test.
 * @param models - the generation's models, keyed by id.
 * @param providers - the generation's providers, keyed by id.
 * @returns why the VM is invalid, or `undefined` when it is valid.
 */
function virtualModelProblemOf(
  virtualModel: VirtualModel,
  models: ReadonlyMap<string, ModelDescriptor>,
  providers: ReadonlyMap<string, ModelProvider>,
): string | undefined {
  if (typeof virtualModel.id !== 'string' || !isAddressableId(virtualModel.id)) {
    return `the id "${String(virtualModel.id)}" must be a lower-case, slash-free segment matching [a-z0-9][a-z0-9._-]*`
  }
  if (providers.has(virtualModel.id)) {
    return `the virtual-model id "${virtualModel.id}" collides with a provider id in the same first-segment namespace`
  }
  if (virtualModel.disabled !== undefined && typeof virtualModel.disabled !== 'boolean') {
    return 'the "disabled" flag must be a boolean'
  }
  if (
    virtualModel.maxAttempts !== undefined
    && (!Number.isInteger(virtualModel.maxAttempts) || virtualModel.maxAttempts < 1 || virtualModel.maxAttempts > MAX_MAX_ATTEMPTS)
  ) {
    return `the "maxAttempts" value "${String(virtualModel.maxAttempts)}" must be an integer 1..${MAX_MAX_ATTEMPTS}`
  }
  const routing = virtualModel.upstreamRouting
  if (routing !== undefined) {
    if (typeof routing !== 'object' || routing === null) return 'the "upstreamRouting" section must be an object'
    const strategy = routing.strategy
    if (strategy !== undefined && !UPSTREAM_ROUTING_STRATEGIES.includes(strategy)) {
      return `the upstream-routing strategy "${String(strategy)}" is not one of ${UPSTREAM_ROUTING_STRATEGIES.join(', ')}`
    }
  }
  if (!Array.isArray(virtualModel.models) || virtualModel.models.length === 0) {
    return 'a virtual model needs at least one model entry'
  }
  const seen = new Set<string>()
  for (const entry of virtualModel.models) {
    if (typeof entry.model !== 'string' || entry.model.length === 0) {
      return 'a virtual-model entry needs a model id'
    }
    if (seen.has(entry.model)) {
      return `the model "${entry.model}" is declared more than once`
    }
    seen.add(entry.model)
    const model = models.get(entry.model)
    if (model === undefined) {
      return `the entry names the unknown model "${entry.model}"`
    }
    if (entry.providers === undefined) continue
    if (!Array.isArray(entry.providers) || entry.providers.length === 0) {
      return `the entry for "${entry.model}" declares an empty providers list; omit it to use every target`
    }
    for (const provider of entry.providers) {
      if (!model.targets.some(target => target.provider === provider)) {
        return `the entry for "${entry.model}" names the provider "${String(provider)}", which is not a target of that model`
      }
    }
  }
  return undefined
}

/**
 * Validate a whole virtual-model set against one generation.
 *
 * The checks run before any mutation: an id must be an addressable segment,
 * virtual-model and provider ids share the first-segment namespace, at least
 * one entry is required, one entry per model id, every entry's model must
 * exist, every named provider must be a target of that model, `maxAttempts` —
 * when declared — is an integer 1..{@link MAX_MAX_ATTEMPTS}, and an unknown
 * upstream-routing strategy is refused rather than read as `disabled`.
 * @param virtualModels - the VMs to check, in declaration order.
 * @param models - the generation's models.
 * @param providers - the generation's providers.
 * @returns the first problem, or `undefined` when every VM is valid.
 */
export function validateVirtualModels(
  virtualModels: readonly VirtualModel[],
  models: readonly ModelDescriptor[],
  providers: readonly ModelProvider[],
): VirtualModelProblem | undefined {
  const modelMap = new Map(models.map(model => [model.id, model]))
  const providerMap = new Map(providers.map(provider => [provider.id, provider]))
  const seen = new Set<string>()
  for (const virtualModel of virtualModels) {
    if (typeof virtualModel.id === 'string' && seen.has(virtualModel.id)) {
      return { virtualModel: virtualModel.id, reason: 'a duplicate virtual-model id' }
    }
    const reason = virtualModelProblemOf(virtualModel, modelMap, providerMap)
    if (reason !== undefined) {
      return { virtualModel: typeof virtualModel.id === 'string' ? virtualModel.id : '<unknown>', reason }
    }
    seen.add(virtualModel.id)
  }
  return undefined
}

/** @deprecated Use {@link validateVirtualModels}. */
export function validateGroups(
  groups: readonly VirtualModel[],
  models: readonly ModelDescriptor[],
  providers: readonly ModelProvider[],
): VirtualModelProblem | undefined {
  return validateVirtualModels(groups, models, providers)
}

/** The ordering rank of a health state: healthy first, unhealthy last. */
export function healthRank(state: ModelHealthState): number {
  switch (state) {
    case 'healthy':
      return 0
    case 'degraded':
      return 1
    case 'unknown':
      return 2
    case 'unhealthy':
      return 3
  }
}

/**
 * Whether a target declares itself unable to serve traffic.
 *
 * Only the declared `unhealthy` state is a hard exclusion. `degraded` and
 * `unknown` remain usable: a missing probe is not a refusal, and degrading
 * visibly beats inventing an outage.
 * @param state - the target's declared health state, when any.
 * @returns whether the target is declared unhealthy.
 */
export function isUnhealthy(state: ModelHealthState | undefined): boolean {
  return state === 'unhealthy'
}

/**
 * The declared-health filter.
 *
 * Health is not merely an ordering hint when the registry declares it: an
 * `unhealthy` candidate is skipped while any usable candidate exists. When
 * **every** candidate declares `unhealthy` the result is empty, so the resolver
 * can name the refusal instead of hiding it behind an empty list.
 * `degraded`/`unknown` candidates count as usable.
 * @param items - the ordered candidates.
 * @param stateOf - reads each candidate's declared health state.
 * @returns the candidates that may be attempted, in the original order.
 */
export function eligibleByHealth<T>(
  items: readonly T[],
  stateOf: (item: T) => ModelHealthState | undefined,
): readonly T[] {
  if (!items.some(item => isUnhealthy(stateOf(item)))) return items
  return items.filter(item => !isUnhealthy(stateOf(item)))
}

/**
 * The one named refusal for a deployment whose every candidate is declared
 * unhealthy.
 *
 * `unavailable` is the taxonomy code (503); `provider_unavailable` travels in
 * the body's `details.code` so a client and the console can name the specific
 * health contract that refused the call.
 * @param address - the model address that had no usable target.
 * @param states - the declared health states of the candidates.
 * @returns the typed error the route phase rethrows unchanged.
 */
function providerUnavailable(address: string, states: readonly ModelHealthState[]): GatewayError {
  return new GatewayError(
    'unavailable',
    `provider_unavailable: every target for "${address}" declares health.state=unhealthy`,
    { code: 'provider_unavailable', model: address, health: states },
  )
}

/** The direction one ordering term sorts in. */
export type OrderingDirection = 'asc' | 'desc'

/**
 * The deployment-level facts an ordering term reads.
 *
 * Both properties are optional because the one term list orders two shapes: a
 * bare target (the registry path) and a route candidate that already names one
 * (the routing path). A candidate has no declaration index, so that term
 * compares equal and the candidate's own tail decides.
 */
export interface DeploymentFacts {
  /** The deployment being ordered; absent means weight 1 and unknown health. */
  readonly target?: ModelTarget
  /** The target's position in its model's declaration list; the final deployment tiebreak. */
  readonly declaration?: number
}

/** One pure ordering term: the fact it reads and the direction it sorts in. */
export interface OrderingTerm<T> {
  /** The fact's name, for diagnostics and tests. */
  readonly name: string
  /** `desc` sorts the higher value first; `asc` the lower. */
  readonly direction: OrderingDirection
  /** Read the fact; an absent fact yields the term's documented default. */
  readonly of: (item: T) => number | string
}

/**
 * The deployment ordering (D49, D71), as data.
 *
 * The single definition of the shared terms: weight ↓, health, in-flight ↑,
 * then declaration order, so two runs over one snapshot produce the same
 * answer. The comparator is total — the declaration index is the last
 * deployment tiebreak. `@aifudogs/gateway-routing` builds its model-level
 * comparator from this list instead of restating weight, health and capacity.
 */
export const DEPLOYMENT_ORDER: readonly OrderingTerm<DeploymentFacts>[] = Object.freeze([
  { name: 'weight', direction: 'desc', of: facts => facts.target?.weight ?? 1 },
  { name: 'health', direction: 'asc', of: facts => healthRank(facts.target?.health?.state ?? 'unknown') },
  { name: 'inFlight', direction: 'asc', of: facts => facts.target?.health?.inFlight ?? 0 },
  { name: 'declaration', direction: 'asc', of: facts => facts.declaration ?? 0 },
])

/**
 * Compare two items by a term list, first term first.
 *
 * The comparison is total: equal terms fall through to the next one and an
 * exhausted list reports equality, leaving the final tiebreak to the caller's
 * list. Numbers compare numerically and everything else by locale order; a
 * `NaN` reads as equal, so the order never leaks a non-comparable result.
 * @param terms - the term list, in precedence order.
 * @param left - the left item.
 * @param right - the right item.
 * @returns negative when `left` sorts first, positive when `right` does, and
 * `0` when every term is equal.
 */
export function compareByOrder<T>(terms: readonly OrderingTerm<T>[], left: T, right: T): number {
  for (const term of terms) {
    const leftValue = term.of(left)
    const rightValue = term.of(right)
    if (typeof leftValue === 'number' && typeof rightValue === 'number') {
      if (leftValue < rightValue) return term.direction === 'asc' ? -1 : 1
      if (leftValue > rightValue) return term.direction === 'asc' ? 1 : -1
      continue
    }
    const byValue = String(leftValue).localeCompare(String(rightValue))
    if (byValue !== 0) return term.direction === 'asc' ? byValue : -byValue
  }
  return 0
}

/** A model's first declared target: the primary target. */
export function targetOf(model: ModelDescriptor): ModelTarget | undefined {
  return model.targets[0]
}

/** The provider one target names. */
export function providerFor(
  target: ModelTarget,
  providers: ReadonlyMap<string, ModelProvider>,
): ModelProvider | undefined {
  return providers.get(target.provider)
}

/** The provider behind a model's primary target. */
export function providerOf(
  model: ModelDescriptor,
  providers: ReadonlyMap<string, ModelProvider>,
): ModelProvider | undefined {
  const target = targetOf(model)
  return target === undefined ? undefined : providers.get(target.provider)
}

/** The model id the provider knows for a target. */
export function servedModelOf(model: ModelDescriptor, target: ModelTarget): string {
  return target.model ?? model.id
}

/**
 * The stable id of a target — `provider:model`.
 *
 * The same spelling `cooldownTargetId()` uses (D72), so a cooldown can be
 * keyed by the route decision's `targetId` without a second mapping.
 */
export function targetIdOf(model: ModelDescriptor, target: ModelTarget): string {
  return `${target.provider}:${servedModelOf(model, target)}`
}

/** Normalize a provider list or an id-keyed map to a list. */
function providerEntries(
  providers: readonly ModelProvider[] | ReadonlyMap<string, ModelProvider>,
): readonly ModelProvider[] {
  return Array.isArray(providers) ? providers : [...(providers as ReadonlyMap<string, ModelProvider>).values()]
}

/**
 * The one virtual-model → pair expansion rule.
 *
 * Every consumer of a VM's pairs — the route ring, the entitlement grant, the
 * `/v1/models` listing and the control-plane preview — reads this predicate and
 * only reshapes its output. An entry's `providers` is a selection, not a copy
 * of the target list: an omitted list means every target in declaration order,
 * resolved here so a later target edit needs no VM edit. A model the generation
 * no longer holds contributes no pair, and a named provider that is no longer
 * a target contributes no pair — a live generation fails closed rather than
 * grant a phantom, even though the bundle validator refuses that state.
 *
 * Visibility and residency are filters applied only when the caller supplies
 * them; without a context this is the tenant-independent entitlement view the
 * key services use. Pairs are deduplicated on `(provider, model)` keeping the
 * first occurrence in the VM's admin order — the attempt unit is a declared
 * pair, so two deployments behind one provider are still one pair.
 * @param registry - the registry generation.
 * @param virtualModel - the VM to expand.
 * @param context - the optional visibility/residency filters.
 * @returns the ordered, deduplicated pairs with their routing facts.
 */
export function virtualModelPairs(
  registry: ModelRegistry,
  virtualModel: VirtualModel,
  context: VirtualModelPairContext = {},
): readonly VirtualModelPair[] {
  const pairs: VirtualModelPair[] = []
  const seen = new Set<string>()
  for (const entry of virtualModel.models) {
    const descriptor = registry.get(entry.model)
    if (descriptor === undefined) continue
    if (context.visibility !== undefined && !registry.isVisible(descriptor, context.visibility)) continue
    const providers = entry.providers ?? descriptor.targets.map(target => target.provider)
    for (const provider of providers) {
      const key = `${provider}/${descriptor.id}`
      if (seen.has(key)) continue
      const target = descriptor.targets.find(candidate =>
        candidate.provider === provider
        && (context.region === undefined || registry.regionOf(candidate) === context.region))
      if (target === undefined) continue
      seen.add(key)
      pairs.push({ provider, model: descriptor.id, descriptor, target })
    }
  }
  return pairs
}

/**
 * The gateway's model registry.
 */
export class ModelRegistry {
  private models = new Map<string, ModelDescriptor>()
  private providerMap = new Map<string, ModelProvider>()
  private virtualModelMap = new Map<string, VirtualModel>()
  private readonly now: () => Date
  private currentGeneration = 'gen-0'

  constructor(models: readonly ModelDescriptor[] = [], options: ModelRegistryOptions = {}) {
    this.now = options.now ?? (() => new Date())
    if (options.providers !== undefined) {
      for (const provider of providerEntries(options.providers)) this.registerProvider(provider)
    }
    for (const model of models) this.register(model)
  }

  /**
   * The registry's generation id.
   * @returns the id of the committed generation.
   */
  get generation(): string {
    return this.currentGeneration
  }

  /**
   * The providers this generation can dial, keyed by id.
   * @returns the read-only provider map.
   */
  get providers(): ReadonlyMap<string, ModelProvider> {
    return this.providerMap
  }

  /** Every registered provider, in registration order. */
  get allProviders(): readonly ModelProvider[] {
    return [...this.providerMap.values()]
  }

  /**
   * The virtual models this generation declares.
   * @returns the VMs, in declaration order.
   */
  get virtualModels(): readonly VirtualModel[] {
    return [...this.virtualModelMap.values()]
  }

  /**
   * @deprecated Use {@link virtualModels}; kept as a one-release alias.
   */
  get groups(): readonly VirtualModel[] {
    return this.virtualModels
  }

  /**
   * Read one virtual model, without a visibility check.
   * @param id - the virtual-model id.
   * @returns the VM, or `undefined`.
   */
  virtualModel(id: string): VirtualModel | undefined {
    return this.virtualModelMap.get(id)
  }

  /** @deprecated Use {@link virtualModel}. */
  group(id: string): VirtualModel | undefined {
    return this.virtualModel(id)
  }

  /**
   * Add or replace a provider.
   *
   * The constructor registers providers before models; `applyBundle` installs
   * a bundle's providers in the same commit as its models. A provider that a
   * model targets but the registry does not hold is rejected at the bundle
   * boundary, not here — a runtime registration is a caller's explicit act.
   * @param provider - the provider.
   * @returns the registry, for chaining.
   * @throws {GatewayError} when the provider has no id or an unknown protocol.
   */
  registerProvider(provider: ModelProvider): this {
    if (provider.id.length === 0) {
      throw new GatewayError('invalid_request', 'a model provider needs an id')
    }
    if (provider.protocol !== 'openai') {
      throw new GatewayError('invalid_request', `the provider "${provider.id}" declares the unknown protocol "${String(provider.protocol)}"`)
    }
    this.providerMap.set(provider.id, provider)
    return this
  }

  /**
   * Read one provider, without a visibility check.
   * @param id - the provider id.
   * @returns the provider, or `undefined`.
   */
  getProvider(id: string): ModelProvider | undefined {
    return this.providerMap.get(id)
  }

  /**
   * Add or replace a model.
   * @param model - the descriptor.
   * @returns the registry, for chaining.
   * @throws {GatewayError} when the descriptor has no id.
   */
  register(model: ModelDescriptor): this {
    if (model.id.length === 0) {
      throw new GatewayError('invalid_request', 'a model descriptor needs an id')
    }
    this.models.set(model.id, model)
    return this
  }

  /**
   * Remove a model.
   * @param id - the model id.
   * @returns whether a model was removed.
   */
  unregister(id: string): boolean {
    return this.models.delete(id)
  }

  /**
   * Read one descriptor, without a visibility check.
   * @param id - the model id.
   * @returns the descriptor, or `undefined`.
   */
  get(id: string): ModelDescriptor | undefined {
    return this.models.get(id)
  }

  /** Every registered descriptor, in registration order. */
  get all(): readonly ModelDescriptor[] {
    return [...this.models.values()]
  }

  /**
   * An immutable snapshot of the committed generation.
   * @returns the snapshot.
   */
  snapshot(): RegistrySnapshot {
    const models: ModelDescriptor[] = []
    for (const model of this.models.values()) models.push(Object.freeze({ ...model }))
    const virtualModels: VirtualModel[] = []
    for (const virtualModel of this.virtualModelMap.values()) virtualModels.push(Object.freeze({ ...virtualModel }))
    const frozen = Object.freeze(virtualModels)
    return {
      generation: this.currentGeneration,
      models,
      virtualModels: frozen,
      groups: frozen,
    }
  }

  /**
   * Replace the whole registry from a bundle, validate-then-commit.
   *
   * Validation is complete before the first mutation: one invalid target — a
   * missing provider, an unknown protocol, an id outside the address grammar,
   * a duplicate id — leaves the previous generation, its providers and its
   * groups included, fully intact. A model id is one lower-case, slash-free
   * segment because it is the second half of every model address.
   * @param models - the next generation's descriptors.
   * @param options - the declared generation, providers, groups, and validator.
   * @returns the committed snapshot.
   * @throws {BundleValidationError} when any descriptor or provider is rejected.
   * @throws {GroupValidationError} when any group is rejected.
   */
  applyBundle(models: readonly ModelDescriptor[], options: BundleSwapOptions = {}): RegistrySnapshot {
    const nextProviders = new Map(this.providerMap)
    for (const provider of options.providers ?? []) {
      if (typeof provider.id !== 'string' || provider.id.length === 0) {
        throw new BundleValidationError('<unknown>', 'a provider needs an id')
      }
      if (provider.protocol !== 'openai') {
        throw new BundleValidationError(provider.id, `the unknown protocol "${String(provider.protocol)}"`)
      }
      if (!isAddressableId(provider.id)) {
        throw new BundleValidationError(
          provider.id,
          'the provider id is not addressable: it must match [a-z0-9][a-z0-9._-]* and contain no "/"',
        )
      }
      nextProviders.set(provider.id, provider)
    }
    const next = new Map<string, ModelDescriptor>()
    for (const model of models) {
      if (model.id.length === 0) throw new BundleValidationError('<unknown>', 'a descriptor needs an id')
      if (!isAddressableId(model.id)) {
        throw new BundleValidationError(
          model.id,
          'the model id is not addressable: it must match [a-z0-9][a-z0-9._-]* and contain no "/"',
        )
      }
      const reason = options.validate?.(model)
      if (reason !== undefined) throw new BundleValidationError(model.id, reason)
      if (next.has(model.id)) throw new BundleValidationError(model.id, 'a duplicate model id')
      if (!Array.isArray(model.targets) || model.targets.length === 0) {
        throw new BundleValidationError(model.id, 'a model needs at least one target')
      }
      for (const target of model.targets) {
        if (typeof target.provider !== 'string' || target.provider.length === 0) {
          throw new BundleValidationError(model.id, 'a target needs a provider')
        }
        if (!nextProviders.has(target.provider)) {
          throw new BundleValidationError(model.id, `the target names the unknown provider "${target.provider}"`)
        }
      }
      next.set(model.id, model)
    }
    const declaredVirtualModels = options.virtualModels ?? options.groups ?? []
    const problem = validateVirtualModels(declaredVirtualModels, [...next.values()], [...nextProviders.values()])
    if (problem !== undefined) throw new VirtualModelValidationError(problem.virtualModel, problem.reason)
    const nextVirtualModels = new Map<string, VirtualModel>()
    for (const virtualModel of declaredVirtualModels) nextVirtualModels.set(virtualModel.id, virtualModel)
    this.models = next
    this.providerMap = nextProviders
    this.virtualModelMap = nextVirtualModels
    this.currentGeneration = options.generation ?? `gen-${Number(this.currentGeneration.slice(4)) + 1}`
    return this.snapshot()
  }

  /**
   * The models that belong to one tier.
   * @param tier - the tier name.
   * @returns the descriptors, in registration order.
   */
  inTier(tier: string): readonly ModelDescriptor[] {
    // Iterate the map directly: `all` spreads it, and this runs on the route
    // path for every model selection.
    const models: ModelDescriptor[] = []
    for (const model of this.models.values()) {
      if (model.tiers?.includes(tier) === true) models.push(model)
    }
    return models
  }

  /**
   * Whether a model supports a capability.
   * @param id - the model id.
   * @param capability - the capability.
   * @returns whether the model supports it.
   */
  supports(id: string, capability: ModelCapability): boolean {
    return this.models.get(id)?.capabilities.includes(capability) ?? false
  }

  /**
   * Whether a caller may see a model.
   *
   * A model is visible when the tenant is in its `tenants` list (or the list
   * is omitted) and the instant is inside its availability window. An empty
   * `tenants` array means no tenant may use it.
   * @param model - the descriptor.
   * @param context - the caller.
   * @returns whether the model is visible.
   */
  isVisible(model: ModelDescriptor, context: VisibilityContext): boolean {
    const at = context.at ?? this.now()
    if (model.tenants !== undefined && !model.tenants.includes(context.tenant)) return false
    if (model.availableFrom !== undefined && at < new Date(model.availableFrom)) return false
    if (model.availableUntil !== undefined && at >= new Date(model.availableUntil)) return false
    return true
  }

  /**
   * The models a caller may see.
   * @param context - the caller.
   * @returns the visible descriptors, in registration order.
   */
  visible(context: VisibilityContext): readonly ModelDescriptor[] {
    // Iterate the map directly rather than copying via `all`.
    const models: ModelDescriptor[] = []
    for (const model of this.models.values()) {
      if (this.isVisible(model, context)) models.push(model)
    }
    return models
  }

  /**
   * The models grouped by canonical identity (D71).
   *
   * The key is `canonicalId` when declared and the model id otherwise, so a
   * model with no canonical identity is a group of one rather than silently
   * joining every other unlabelled model.
   * @returns the groups, in registration order.
   */
  canonicalGroups(): ReadonlyMap<string, readonly ModelDescriptor[]> {
    const groups = new Map<string, ModelDescriptor[]>()
    for (const model of this.models.values()) {
      const key = model.canonicalId ?? model.id
      const group = groups.get(key)
      if (group === undefined) groups.set(key, [model])
      else group.push(model)
    }
    return groups
  }

  /**
   * The effective residency region of a target.
   *
   * The target's own region wins; otherwise the provider's default applies.
   * An unregioned target has no region at all — it is not a wildcard.
   * @param target - the target.
   * @returns the region, or `undefined`.
   */
  regionOf(target: ModelTarget): string | undefined {
    return target.region ?? this.providerMap.get(target.provider)?.region
  }

  /**
   * A model's targets, ordered for selection (D49, D71).
   *
   * The comparator is total and built from {@link DEPLOYMENT_ORDER}: weight ↓,
   * health, in-flight ↑, then declaration order, so two runs over one snapshot
   * produce the same answer, and a new shared signal is added in one place. A
   * residency constraint is a **filter**, not a tiebreak — an out-of-region
   * target is removed, because a data-residency rule is not a preference.
   * @param model - the descriptor.
   * @param constraints - the required region, when any.
   * @returns the eligible targets, best first; the descriptor's own array when
   * the eligible list has at most one entry, so the common single-target model
   * allocates nothing.
   */
  orderedTargets(model: ModelDescriptor, constraints: TargetConstraints = {}): readonly ModelTarget[] {
    const targets = model.targets ?? []
    const eligible = constraints.region === undefined
      ? targets
      : targets.filter(target => this.regionOf(target) === constraints.region)
    // The common case is one target: ordering it cannot change anything, so
    // skip the map/sort allocation entirely. The residency filter above
    // still applies first.
    if (eligible.length <= 1) return eligible
    return eligible
      .map((target, declaration) => ({ target, declaration }))
      .sort((left, right) => compareByOrder(DEPLOYMENT_ORDER, left, right))
      .map(entry => entry.target)
  }

  /**
   * Resolve a request's model to a route.
   *
   * The route is the registry's decision: the model must exist, must be
   * visible to the tenant, and (for a chat request) must support `chat`. A
   * model that is registered but not visible is reported as not found, so a
   * tenant cannot probe another tenant's catalogue.
   * @param id - the requested model id.
   * @param context - the caller.
   * @param capability - the capability the caller needs; defaults to `chat`.
   * @returns the route decision, naming the best target.
   * @throws {GatewayError} when the model is unknown, invisible, or incapable.
   */
  resolve(id: string, context: VisibilityContext, capability: ModelCapability = 'chat'): RouteDecision {
    const [first] = this.resolveCandidates(id, context, capability)
    if (first === undefined) {
      // A model with no eligible target cannot be dialled; saying so is
      // better than returning a route that would fail at dispatch.
      throw new GatewayError('invalid_request', `model "${id}" has no target in this deployment`, { model: id })
    }
    return first
  }

  /**
   * Resolve a request's model to **every** target, best first (D71).
   *
   * This is the ordered candidate list a failover hop or a cooldown filters;
   * `resolve()` is its head. The same visibility and capability rules apply.
   * @param id - the requested model id.
   * @param context - the caller.
   * @param capability - the capability the caller needs; defaults to `chat`.
   * @param constraints - the required residency region, when any.
   * @returns the route decisions, best first; empty when no target is eligible.
   * @throws {GatewayError} when the model is unknown, invisible, or incapable.
   */
  resolveCandidates(
    id: string,
    context: VisibilityContext,
    capability: ModelCapability = 'chat',
    constraints: TargetConstraints = {},
  ): readonly RouteDecision[] {
    const model = this.models.get(id)
    if (model === undefined || !this.isVisible(model, context)) {
      throw new GatewayError('not_found', `model "${id}" is not available to this tenant`, { model: id })
    }
    if (!model.capabilities.includes(capability)) {
      // Capability metadata is explicit, so an embeddings model is
      // never routed for chat just because it appears in the catalogue.
      throw new GatewayError('invalid_request', `model "${id}" does not support ${capability}`, { model: id })
    }
    const ordered = this.orderedTargets(model, constraints)
    const eligible = eligibleByHealth(ordered, target => target.health?.state)
    if (eligible.length === 0 && ordered.length > 0) {
      throw providerUnavailable(id, ordered.map(target => target.health?.state ?? 'unknown'))
    }
    return eligible.map(target => this.decisionFor(model, target))
  }

  /**
   * Classify a model address against this generation.
   *
   * One segment must name a **virtual model**; a bare model id, a bare provider
   * and an unknown token are all `not_found`. Two segments must be
   * `<provider>/<model>`: a virtual-model first segment followed by a model is
   * not an address, and neither is an unknown provider or a provider that does
   * not serve the model.
   *
   * The classification deliberately does **not** refuse a disabled VM: the
   * policy phase checks the key's ref first, so a missing ref is
   * `403 no_covering_grant` and a held disabled VM is `403
   * virtual_model_disabled`.
   * @param address - the requested model address.
   * @returns what the address names.
   * @throws {GatewayError} `not_found` with the one discovery body.
   */
  classifyAddress(address: string): AddressClassification {
    const parsed = parseModelAddress(address)
    if (parsed === undefined) throw this.addressNotFound(address)
    if (parsed.segments.length === 2) {
      const [provider, model] = parsed.segments
      const descriptor = this.models.get(model)
      if (descriptor === undefined || !descriptor.targets.some(target => target.provider === provider)) {
        throw this.addressNotFound(address)
      }
      return { kind: 'provider', provider, model }
    }
    const id = parsed.segments[0]
    if (this.virtualModelMap.has(id)) return { kind: 'virtual_model', id }
    throw this.addressNotFound(address)
  }

  /** The one discovery refusal: it echoes the caller's text and nothing else. */
  private addressNotFound(address: string): GatewayError {
    return new GatewayError(
      'not_found',
      `model "${address}" is not available to this tenant`,
      { model: address },
    )
  }

  /**
   * Resolve a **model address** to its ordered pairs.
   *
   * `<provider>/<model>` is a list of one: the caller pinned one provider, so
   * no other provider of the model is attempted. `<virtual_model>` is the
   * VM's **ring**: every model entry in admin order, each entry's providers in
   * admin order (or every target when the entry omits them). Cross-model
   * failover exists on this address only.
   *
   * Capability is deliberately not checked here: it is an entitlement concern,
   * and the policy phase must refuse a missing operation before a capability
   * (`403 role_lacks_permission` before `400`). Cooldown is not consulted here:
   * it **skips** a pair at the route plugin, never reorders the list. Declared
   * health is a hard eligibility filter — `unhealthy` targets are removed
   * while a usable target exists, and an all-unhealthy ring is refused as
   * `503 provider_unavailable`. Residency is a hard filter too.
   * @param address - the requested address.
   * @param context - the caller.
   * @param constraints - the required residency region, when any.
   * @returns the ordered route decisions; empty when the region filter removes
   * every pair.
   * @throws {GatewayError} `not_found` for anything that is not an address;
   * `forbidden` with `code: "virtual_model_disabled"` for a disabled VM.
   */
  resolveAddress(
    address: string,
    context: VisibilityContext,
    constraints: TargetConstraints = {},
  ): readonly RouteDecision[] {
    const classified = this.classifyAddress(address)
    if (classified.kind === 'provider') {
      const model = this.models.get(classified.model)
      if (model === undefined || !this.isVisible(model, context)) throw this.addressNotFound(address)
      return this.providerRoutes(classified, model, constraints)
    }
    const virtualModel = this.virtualModelMap.get(classified.id)
    if (virtualModel === undefined) throw this.addressNotFound(address)
    if (virtualModel.disabled === true) {
      throw new GatewayError('forbidden', `the virtual model "${virtualModel.id}" is disabled`, {
        code: 'virtual_model_disabled',
        virtualModel: virtualModel.id,
      })
    }
    return this.virtualModelRoutes(virtualModel, context, constraints)
  }

  /**
   * The pairs a provider address names: exactly one.
   * @param address - the classified provider address.
   * @param model - the address's model.
   * @param constraints - the required residency region, when any.
   * @returns the single route, or an empty list when the region filter removes
   * every target.
   */
  private providerRoutes(
    address: Extract<AddressClassification, { kind: 'provider' }>,
    model: ModelDescriptor,
    constraints: TargetConstraints,
  ): readonly RouteDecision[] {
    const target = this.orderedTargets(model, constraints)
      .find(candidate => candidate.provider === address.provider)
    if (target === undefined) return []
    // A provider pin names one pair, so there is nowhere to fail over: a pin
    // to a declared-unhealthy target is the "all candidates unhealthy" case
    // and refuses by name rather than dialling a known-bad target.
    if (isUnhealthy(target.health?.state)) {
      throw providerUnavailable(`${address.provider}/${address.model}`, [target.health?.state ?? 'unknown'])
    }
    return [this.decisionFor(model, target, `registry:${address.provider}/${address.model}`)]
  }

  /**
   * The pairs a virtual-model address names, in the VM's ring order.
   *
   * The expansion rule — visibility, residency, target existence and pair
   * dedupe — lives once in {@link virtualModelPairs}; this method only renders
   * each returned pair as the `route` phase's `RouteDecision`. Keeping the
   * emptiness guard and the ring on the same predicate is what v3's per-VM
   * `|M_vm|` rule relies on.
   * @param virtualModel - the VM.
   * @param context - the caller.
   * @param constraints - the required residency region, when any.
   * @returns the ring, model by model, provider by provider.
   */
  private virtualModelRoutes(
    virtualModel: VirtualModel,
    context: VisibilityContext,
    constraints: TargetConstraints,
  ): readonly RouteDecision[] {
    const pairs = virtualModelPairs(this, virtualModel, {
      visibility: context,
      ...(constraints.region !== undefined ? { region: constraints.region } : {}),
    })
    const states = pairs.map(pair => pair.target.health?.state ?? 'unknown')
    const eligible = eligibleByHealth(pairs, pair => pair.target.health?.state)
    if (eligible.length === 0 && pairs.length > 0) {
      throw providerUnavailable(virtualModel.id, states)
    }
    return eligible.map(pair => this.decisionFor(pair.descriptor, pair.target, `registry:${virtualModel.id}`))
  }

  /** Render one target of one model as the route the `route` phase publishes. */
  private decisionFor(model: ModelDescriptor, target: ModelTarget, reason = `registry:${model.id}`): RouteDecision {
    const provider = this.providerMap.get(target.provider)
    const served = servedModelOf(model, target)
    const region = this.regionOf(target)
    const baseUrl = provider?.baseUrl
    return {
      model: served,
      gatewayModel: model.id,
      provider: target.provider,
      ...(baseUrl !== undefined && baseUrl.length > 0 ? { upstream: baseUrl } : {}),
      ...(provider?.credentialRef !== undefined ? { credentialRef: provider.credentialRef } : {}),
      ...(region !== undefined ? { region } : {}),
      targetId: targetIdOf(model, target),
      reason,
    }
  }
}

// The signed registry bundle: the producer, the wire
// envelope, and the consumer that verifies before calling `applyBundle`.
export {
  buildRegistryBundle,
  buildRegistryDocument,
  checkRegistryDocument,
  exportRegistryBundle,
  isRegistryBundle,
  isRegistryBundleDocument,
  REGISTRY_BUNDLE_ALG,
  REGISTRY_BUNDLE_FORMAT,
  RegistryBundleError,
  RegistryBundleInstaller,
  registryBundlePayload,
  registryDocumentDigest,
  signRegistryBundle,
  validateRegistryBundleSource,
  verifyRegistryBundle,
} from './bundle.ts'
export { cachePolicyProblem } from './bundle.ts'

export type {
  BuildRegistryBundleOptions,
  CheckRegistryDocumentOptions,
  RegistryBundle,
  RegistryBundleCheck,
  RegistryBundleDocument,
  RegistryBundleInstallResult,
  RegistryBundleInstallerOptions,
  RegistryBundleRejection,
  RegistryBundleRejectionCode,
  RegistryBundleSigner,
  RegistryBundleSource,
  RegistryBundleStatus,
  RegistryBundleVerifier,
  RegistryDocumentCheck,
  UnsignedRegistryBundle,
  VerifyRegistryBundleOptions,
} from './bundle.ts'

// The price authority a descriptor declares (D-BILL-1). The bundle validator
// and the composition root read this one rule.
export { priceAuthorityOf } from './price-authority.ts'
export type { PriceAuthority } from './price-authority.ts'

// The one normalizer for the two authored pricing forms.
export { isRegistryCurrency, parseModelPricing, pricingFormProblem, ratesOf, roundDecimal, toAuthored } from './pricing.ts'
