// SPDX-License-Identifier: Apache-2.0
/**
 * The model registry file (`registry.yaml`, D69/D71).
 *
 * Models are a registry fact, not a deployment fact: the registry is the
 * artifact the control plane signs, the generation counter tracks, and
 * `ModelRegistry.applyBundle` installs. `gateway.config.yaml` therefore does
 * not carry `models[]`, and this module is the only reader of the file that
 * does.
 *
 * The file has **three levels** (D71):
 *
 * ```yaml
 * version: 1
 * providers:
 *   - id: omlx
 *     protocol: openai
 *     baseUrl: http://127.0.0.1:8000/v1
 *     credentialRef: OMLX_API_KEY
 * models:
 *   - id: mock-chat
 *     canonicalId: mock/chat
 *     capabilities: [chat]
 *     tiers: [balanced]
 *     pricing: { inputPer1k: 0.00015, outputPer1k: 0.0006 }
 *     targets:
 *       - provider: omlx
 *         model: gemma-4-e4b-it-4bit
 *         weight: 1
 *         region: local
 *         health: { state: healthy }
 * virtualModels:
 *   - id: v_chat
 *     upstreamRouting:
 *       strategy: disabled            # disabled (default) | round_robin
 *     models:
 *       - model: mock-chat
 * ```
 *
 * `canonicalId` is the **reporting identity** (vendor/model) only: it is never
 * parsed and never callable, and it may contain `/`. The callable strings are
 * the two **model addresses** — `<provider>/<model>` and
 * `<virtual_model>` — derived from the provider and the model's slash-free
 * `id`.
 *
 * A provider holds the endpoint and the credential reference once, so two
 * models on one endpoint share both. A target names a provider by id; a target
 * naming a provider the file does not declare fails the whole registry.
 *
 * `virtualModels:` is the v3 section; `groups:` is read as a **deprecated
 * alias** for one release. A file that declares both is refused rather
 * than silently preferring one: the two sections would be one generation with
 * two spellings, and a reader that picked one would hide the other's entries.
 *
 * Two failures are kept apart on purpose:
 *
 * - a **parse or shape** failure is a `StartupError` from {@link loadRegistry};
 * - a **descriptor or virtual-model** failure — including an unknown provider —
 *   is the registry's own validate-then-commit swap ({@link applyRegistry}), so
 *   a single bad entry leaves the previous generation fully intact.
 *
 * The virtual-model checks run in both places on purpose: `loadRegistry`
 * reports a VM the file could never install (so `registry validate` cannot say
 * "the registry would install" and be wrong), and `applyBundle` re-checks at
 * the generation boundary, where a swap must be refused before any mutation.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { CORE_SCHEMA, load } from 'js-yaml'
import { ModelRegistry, MAX_MAX_ATTEMPTS, UPSTREAM_ROUTING_STRATEGIES, cachePolicyProblem, isRegistryCurrency, modelNotesProblem, validateVirtualModels } from '@aifudogs/gateway-registry'
import type {
  ModelCachePolicy,
  ModelCapability,
  ModelDescriptor,
  ModelHealth,
  ModelHealthState,
  ModelPricing,
  ModelPricingTier,
  ModelProtocol,
  ModelProvider,
  ModelTarget,
  UpstreamRouting,
  UpstreamRoutingStrategy,
  VirtualModel,
  VirtualModelEntry,
} from '@aifudogs/gateway-registry'
import { t } from '@aifudogs/gateway-i18n'
import { StartupError } from './diagnostics.ts'
import { isRecord } from './record.ts'

/** The registry file's default name, beside the deployment config. */
export const DEFAULT_REGISTRY_PATH = 'registry.yaml'

/** The schema version this reader understands. */
const REGISTRY_VERSION = 1

/** The capabilities a descriptor may declare. */
export const REGISTRY_CAPABILITIES: readonly ModelCapability[] = [
  'chat',
  'embedding',
  'vision',
  'tools',
  'reasoning',
  // The operation vocabulary's capability names; a model that
  // declares none of them can never serve its operation.
  'rerank',
  'image',
  'audio',
  'video',
  'moderation',
]

/** The health states a descriptor may declare. */
const HEALTH_STATES: readonly string[] = ['healthy', 'degraded', 'unknown', 'unhealthy']

/** The wire protocols a provider may declare (D71). */
const PROTOCOLS: readonly string[] = ['openai']

/** The fields a provider may declare. */
const PROVIDER_KEYS: ReadonlySet<string> = new Set([
  'id', 'protocol', 'baseUrl', 'credentialRef', 'region', 'headers', 'probe',
])

/** The fields a provider probe may declare. */
const PROVIDER_PROBE_KEYS: ReadonlySet<string> = new Set(['enabled', 'healthPath', 'required', 'timeoutMs'])

/** The fields a model may declare. */
const MODEL_KEYS: ReadonlySet<string> = new Set([
  'id', 'canonicalId', 'capabilities', 'tenants', 'tiers', 'targets', 'pricing', 'priceSource',
  'availableFrom', 'availableUntil', 'latencyMs', 'cache', 'notes',
])

/** The fields a model's L0 cache block may declare. */
const MODEL_CACHE_KEYS: ReadonlySet<string> = new Set(['minPrefixTokens', 'increment', 'style'])

/** The fields a target may declare. */
const TARGET_KEYS: ReadonlySet<string> = new Set([
  'provider', 'model', 'snapshot', 'region', 'weight', 'health',
])

/** The fields a pricing block may declare. */
const PRICING_KEYS: ReadonlySet<string> = new Set([
  'inputPer1k', 'outputPer1k', 'cacheReadPer1k', 'cacheWritePer1k',
  'cacheWrite5mPer1k', 'cacheWrite30mPer1k', 'cacheWrite1hPer1k', 'cacheWrite12hPer1k',
  'reasoningPer1k', 'tiers', 'currency', 'billingCurrency',
])

/** The fields one long-context rate tier may declare. */
const PRICING_TIER_KEYS: ReadonlySet<string> = new Set([
  'fromInputTokens', 'inputPer1k', 'outputPer1k', 'cacheReadPer1k', 'cacheWritePer1k',
  'cacheWrite5mPer1k', 'cacheWrite30mPer1k', 'cacheWrite1hPer1k', 'cacheWrite12hPer1k',
  'reasoningPer1k',
])

/** The fields a health block may declare. */
const HEALTH_KEYS: ReadonlySet<string> = new Set(['state', 'inFlight', 'observedAt'])

/** The fields a virtual model may declare. */
const VIRTUAL_MODEL_KEYS: ReadonlySet<string> = new Set([
  'id', 'models', 'upstreamRouting', 'disabled', 'maxAttempts',
])

/** The fields one virtual-model entry may declare. */
const VIRTUAL_MODEL_ENTRY_KEYS: ReadonlySet<string> = new Set(['model', 'providers'])

/** The fields an `upstreamRouting` section may declare. */
const UPSTREAM_ROUTING_KEYS: ReadonlySet<string> = new Set(['strategy'])

/** A loaded registry and where it came from. */
export interface LoadedRegistry {
  /** The descriptors, in file order. */
  readonly models: readonly ModelDescriptor[]
  /** The providers their targets name, in file order. */
  readonly providers: readonly ModelProvider[]
  /** The virtual models, in file order. */
  readonly virtualModels: readonly VirtualModel[]
  /** @deprecated Use {@link virtualModels}; alias kept for one release. */
  readonly groups: readonly VirtualModel[]
  /** The resolved path. */
  readonly path: string
  /** Whether the file existed. */
  readonly found: boolean
}

/**
 * The providers a fresh checkout serves.
 *
 * The in-process mock has no HTTP endpoint and needs no credential: it answers
 * deterministically, so `aifudogs serve` works before an operator has written
 * `registry.yaml` or started a model server (the mock is visible as a
 * mock, never a silent stand-in for a real provider).
 * @returns the built-in providers.
 */
export function defaultRegistryProviders(): ModelProvider[] {
  return [{ id: 'mock', protocol: 'openai' }]
}

/**
 * The models a fresh checkout serves.
 *
 * One logical model on the built-in mock provider, priced at nothing (unpriced
 * is not free) and routable without an upstream.
 * @returns the built-in descriptors.
 */
export function defaultRegistryModels(): ModelDescriptor[] {
  return [{
    id: 'mock-chat',
    capabilities: ['chat'],
    tiers: ['balanced'],
    targets: [{ provider: 'mock', weight: 1 }],
  }]
}

/**
 * The registry path a deployment config implies.
 *
 * The two files travel together: `--config /etc/aifudogs/gateway.config.yaml`
 * reads `/etc/aifudogs/registry.yaml`, not whatever `registry.yaml` the
 * current directory happens to hold.
 * @param configPath - the resolved deployment-config path.
 * @returns the registry path beside it.
 */
export function registryPathFor(configPath: string, seed = DEFAULT_REGISTRY_PATH): string {
  // The seed is a file reference beside the config, the same rule the guardrail
  // `file:` references follow. An absolute path is taken as written. Resolving
  // against the CWD made `seed: registry-embed.yaml` find nothing and fall back
  // silently.
  return isAbsolute(seed) ? resolve(seed) : resolve(dirname(resolve(configPath)), seed)
}

/** Whether a value is a finite, non-negative number. */
function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** A structured failure naming the registry file. */
function registryError(path: string, cause: string, expected: string, received: string): StartupError {
  return new StartupError({
    stage: 'config',
    cause,
    path,
    expected,
    received,
    resolvedConfig: path,
    next: `aifudogs registry validate --registry ${path}`,
  })
}

/**
 * Validate one descriptor, as `ModelRegistry.applyBundle` calls it.
 *
 * Returning a message rejects the **whole** bundle, which is the point: a
 * registry is one artifact, and a half-installed registry is a gateway whose
 * `/v1/models` and route disagree. Provider references are checked by the
 * registry itself, which holds the provider map; this check is descriptor-only.
 * @param model - the descriptor.
 * @returns why it is invalid, or `undefined` when it is valid.
 */
export function validateRegistryModel(model: ModelDescriptor): string | undefined {
  if (typeof model.id !== 'string' || model.id.length === 0) return 'a model needs a non-empty "id"'
  if (typeof model.canonicalId === 'string' && model.canonicalId.length === 0) {
    return `the model "${model.id}" has an empty "canonicalId"`
  }
  if (!Array.isArray(model.capabilities) || model.capabilities.length === 0) {
    return `the model "${model.id}" needs at least one capability`
  }
  for (const capability of model.capabilities) {
    if (!REGISTRY_CAPABILITIES.includes(capability)) {
      return `the model "${model.id}" declares the unknown capability "${String(capability)}"`
    }
  }
  if (!Array.isArray(model.targets) || model.targets.length === 0) {
    return `the model "${model.id}" needs at least one target`
  }
  for (const [index, target] of model.targets.entries()) {
    if (typeof target.provider !== 'string' || target.provider.length === 0) {
      return `the model "${model.id}" needs targets[${index}].provider`
    }
    if (target.weight !== undefined && !isRate(target.weight)) {
      return `the model "${model.id}" has an invalid targets[${index}].weight`
    }
    if (target.health !== undefined && !HEALTH_STATES.includes(target.health.state)) {
      return `the model "${model.id}" has the unknown health state "${String(target.health.state)}"`
    }
  }
  if (model.latencyMs !== undefined && !isRate(model.latencyMs)) {
    return `the model "${model.id}" has an invalid "latencyMs"`
  }
  // The signed-bundle path runs the same rule (`modelNotesProblem`), so a file
  // that validates here cannot fail to install there.
  const notesProblem = modelNotesProblem(model.notes)
  if (notesProblem !== undefined) return `the model "${model.id}" ${notesProblem}`
  // The signed-bundle path runs the same rule (`cachePolicyProblem`), so a file
  // that validates here cannot fail to install there.
  if (model.cache !== undefined) {
    const problem = cachePolicyProblem(model.cache)
    if (problem !== undefined) return `the model "${model.id}" ${problem}`
  }
  const source = model.priceSource ?? (model.pricing !== undefined ? 'auto' : 'catalog')
  if (source !== 'catalog' && source !== 'registry' && source !== 'auto') {
    return `the model "${model.id}" has the unknown priceSource "${String(source)}"`
  }
  if (source === 'registry' && model.pricing === undefined) {
    return `the model "${model.id}" selects the registry price source but has no pricing block`
  }
  if (source === 'catalog' && model.pricing !== undefined) {
    return `the model "${model.id}" selects the catalog price source and must not carry a shadow pricing block`
  }
  if (model.pricing !== undefined) {
    for (const field of ['currency', 'billingCurrency'] as const) {
      const value = model.pricing[field]
      if (value !== undefined && !isRegistryCurrency(value)) {
        return `the model "${model.id}" has an invalid "pricing.${field}"; expected "USD" or "CNY"`
      }
    }
    const hasInput = model.pricing.inputPer1k !== undefined
    const hasOutput = model.pricing.outputPer1k !== undefined
    if (hasInput !== hasOutput) {
      return `the model "${model.id}" needs pricing.inputPer1k and pricing.outputPer1k together`
    }
    if (hasInput && (!isRate(model.pricing.inputPer1k) || !isRate(model.pricing.outputPer1k))) {
      return `the model "${model.id}" needs pricing.inputPer1k and pricing.outputPer1k`
    }
    // A currency-only block labels the list a catalog edit will use; it is
    // unpriced, not free. A block states either rates or a currency label.
    if (!hasInput && model.pricing.currency === undefined) {
      return `the model "${model.id}" needs pricing.inputPer1k and pricing.outputPer1k, or a currency-only pricing block`
    }
    for (const field of ['cacheReadPer1k', 'cacheWritePer1k', 'cacheWrite5mPer1k', 'cacheWrite30mPer1k', 'cacheWrite1hPer1k', 'cacheWrite12hPer1k', 'reasoningPer1k'] as const) {
      const value = model.pricing[field]
      if (value !== undefined && !isRate(value)) {
        return `the model "${model.id}" has an invalid "pricing.${field}"`
      }
    }
    for (const [index, tier] of (model.pricing.tiers ?? []).entries()) {
      if (!isRate(tier.fromInputTokens) || !isRate(tier.inputPer1k) || !isRate(tier.outputPer1k)) {
        return `the model "${model.id}" has an invalid pricing.tiers[${index}] rate`
      }
    }
  }
  return undefined
}

/**
 * Parse one model's L0 cache block.
 *
 * Unknown keys are refused like every other block: a misspelled
 * `minPrefixTokens` would silently fall back to the family default and the
 * operator would see markers appear where their model cannot use them.
 * @param value - the raw block.
 * @param where - the model's location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the block.
 * @throws {StartupError} when the block is not a well-shaped cache policy.
 */
function cachePolicyOf(value: unknown, where: string, path: string): ModelCachePolicy {
  const at = `${where}.cache`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a "cache" mapping', at)
  }
  for (const key of Object.keys(value)) {
    if (!MODEL_CACHE_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known cache field', `${at}.${key}`)
    }
  }
  const minPrefixTokens = value.minPrefixTokens
  if (minPrefixTokens !== undefined
    && (typeof minPrefixTokens !== 'number' || !Number.isInteger(minPrefixTokens) || minPrefixTokens < 0)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-negative integer "cache.minPrefixTokens"', `${at}.minPrefixTokens`)
  }
  const increment = value.increment
  if (increment !== undefined
    && (typeof increment !== 'number' || !Number.isInteger(increment) || increment <= 0)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a positive integer "cache.increment"', `${at}.increment`)
  }
  const style = value.style
  if (style !== undefined && style !== 'anthropic' && style !== 'openai' && style !== 'none') {
    throw registryError(path, t('cli.registry.modelShape'), 'cache.style: anthropic | openai | none', `${at}.style`)
  }
  return {
    ...(typeof minPrefixTokens === 'number' ? { minPrefixTokens } : {}),
    ...(typeof increment === 'number' ? { increment } : {}),
    ...(style === 'anthropic' || style === 'openai' || style === 'none' ? { style } : {}),
  }
}

/**
 * Parse one provider entry.
 * @param value - the raw entry.
 * @param index - its position, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the provider.
 * @throws {StartupError} when the entry is not a well-shaped provider.
 */
function providerOf(value: unknown, index: number, path: string): ModelProvider {
  const where = `providers[${index}]`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.providerShape'), 'a mapping per provider', `${where} is ${typeof value}`)
  }
  for (const key of Object.keys(value)) {
    if (!PROVIDER_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known provider field', `${where}.${key}`)
    }
  }
  const id = value.id
  if (typeof id !== 'string' || id.length === 0) {
    throw registryError(path, t('cli.registry.providerShape'), 'a non-empty "id"', `${where} has no id`)
  }
  const protocol = value.protocol ?? 'openai'
  if (typeof protocol !== 'string' || !PROTOCOLS.includes(protocol)) {
    throw registryError(path, t('cli.registry.providerShape'), 'protocol: openai', `${where}.protocol`)
  }
  const baseUrl = value.baseUrl
  if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.length === 0)) {
    throw registryError(path, t('cli.registry.providerShape'), 'a non-empty "baseUrl"', `${where}.baseUrl`)
  }
  const credentialRef = value.credentialRef
  if (credentialRef !== undefined && (typeof credentialRef !== 'string' || credentialRef.length === 0)) {
    throw registryError(path, t('cli.registry.providerShape'), 'a non-empty "credentialRef"', `${where}.credentialRef`)
  }
  if (value.region !== undefined && typeof value.region !== 'string') {
    throw registryError(path, t('cli.registry.providerShape'), 'a "region" string', `${where}.region`)
  }
  const headers = value.headers
  if (headers !== undefined && (!isRecord(headers) || Object.values(headers).some(entry => typeof entry !== 'string'))) {
    throw registryError(path, t('cli.registry.providerShape'), 'a "headers" mapping of strings', `${where}.headers`)
  }
  const probe = value.probe
  if (probe !== undefined && !isRecord(probe)) {
    throw registryError(path, t('cli.registry.providerShape'), 'a "probe" mapping', `${where}.probe`)
  }
  if (probe !== undefined) {
    for (const key of Object.keys(probe)) {
      if (!PROVIDER_PROBE_KEYS.has(key)) {
        throw registryError(path, t('cli.registry.unknownKey'), 'a known probe field', `${where}.probe.${key}`)
      }
    }
    if (probe.enabled !== undefined && typeof probe.enabled !== 'boolean') {
      throw registryError(path, t('cli.registry.providerShape'), 'a boolean "probe.enabled"', `${where}.probe.enabled`)
    }
    if (probe.required !== undefined && typeof probe.required !== 'boolean') {
      throw registryError(path, t('cli.registry.providerShape'), 'a boolean "probe.required"', `${where}.probe.required`)
    }
    if (probe.healthPath !== undefined && (typeof probe.healthPath !== 'string' || probe.healthPath.length === 0)) {
      throw registryError(path, t('cli.registry.providerShape'), 'a non-empty "probe.healthPath"', `${where}.probe.healthPath`)
    }
    const timeoutMs = probe.timeoutMs
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      throw registryError(path, t('cli.registry.providerShape'), 'a positive integer "probe.timeoutMs"', `${where}.probe.timeoutMs`)
    }
  }
  return {
    id,
    protocol: protocol as ModelProtocol,
    ...(typeof baseUrl === 'string' ? { baseUrl } : {}),
    ...(typeof credentialRef === 'string' ? { credentialRef } : {}),
    ...(typeof value.region === 'string' ? { region: value.region } : {}),
    ...(headers !== undefined ? { headers: headers as Readonly<Record<string, string>> } : {}),
    ...(probe !== undefined
      ? {
        probe: {
          ...(typeof probe.enabled === 'boolean' ? { enabled: probe.enabled } : {}),
          ...(typeof probe.healthPath === 'string' ? { healthPath: probe.healthPath } : {}),
          ...(typeof probe.required === 'boolean' ? { required: probe.required } : {}),
          ...(typeof probe.timeoutMs === 'number' ? { timeoutMs: probe.timeoutMs } : {}),
        },
      }
      : {}),
  }
}

/**
 * Parse one health block.
 * @param value - the raw block.
 * @param where - its location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the health facts.
 * @throws {StartupError} when the block is malformed.
 */
function healthOf(value: unknown, where: string, path: string): ModelHealth {
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a "health" mapping', where)
  }
  for (const key of Object.keys(value)) {
    if (!HEALTH_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known health field', `${where}.${key}`)
    }
  }
  const state = value.state
  if (typeof state !== 'string' || !HEALTH_STATES.includes(state)) {
    throw registryError(path, t('cli.registry.modelShape'), 'health.state: healthy|degraded|unknown|unhealthy', `${where}.state`)
  }
  if (value.inFlight !== undefined && (typeof value.inFlight !== 'number' || !Number.isFinite(value.inFlight) || value.inFlight < 0)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-negative "health.inFlight"', `${where}.inFlight`)
  }
  if (value.observedAt !== undefined && typeof value.observedAt !== 'string') {
    throw registryError(path, t('cli.registry.modelShape'), 'an ISO-8601 "health.observedAt"', `${where}.observedAt`)
  }
  return {
    state: state as ModelHealthState,
    ...(typeof value.inFlight === 'number' ? { inFlight: value.inFlight } : {}),
    ...(typeof value.observedAt === 'string' ? { observedAt: value.observedAt } : {}),
  }
}

/**
 * Parse one target entry.
 * @param value - the raw entry.
 * @param index - its position, for the diagnostic.
 * @param where - its parent's location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the target.
 * @throws {StartupError} when the entry is not a well-shaped target.
 */
function targetOf(value: unknown, index: number, where: string, path: string): ModelTarget {
  const at = `${where}.targets[${index}]`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a target mapping', `${at} is ${typeof value}`)
  }
  for (const key of Object.keys(value)) {
    if (!TARGET_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known target field', `${at}.${key}`)
    }
  }
  const provider = value.provider
  if (typeof provider !== 'string' || provider.length === 0) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "provider"', `${at} has no provider`)
  }
  for (const field of ['model', 'snapshot', 'region'] as const) {
    if (value[field] !== undefined && (typeof value[field] !== 'string' || (value[field] as string).length === 0)) {
      throw registryError(path, t('cli.registry.modelShape'), `a non-empty "${field}"`, `${at}.${field}`)
    }
  }
  if (value.weight !== undefined && !isRate(value.weight)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-negative "weight"', `${at}.weight`)
  }
  return {
    provider,
    // A target with no weight routes at 1, the same default as the old flat
    // descriptor, so a deployment that omits it is still pickable.
    weight: typeof value.weight === 'number' ? value.weight : 1,
    ...(typeof value.model === 'string' ? { model: value.model } : {}),
    ...(typeof value.snapshot === 'string' ? { snapshot: value.snapshot } : {}),
    ...(typeof value.region === 'string' ? { region: value.region } : {}),
    ...(value.health !== undefined ? { health: healthOf(value.health, `${at}.health`, path) } : {}),
  }
}

/**
 * Parse one long-context rate tier.
 * @param value - the raw entry.
 * @param index - its position, for the diagnostic.
 * @param where - its parent's location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the tier.
 * @throws {StartupError} when the entry is malformed.
 */
function pricingTierOf(value: unknown, index: number, where: string, path: string): ModelPricingTier {
  const at = `${where}.tiers[${index}]`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a pricing-tier mapping', at)
  }
  for (const key of Object.keys(value)) {
    if (!PRICING_TIER_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known pricing-tier field', `${at}.${key}`)
    }
  }
  for (const field of ['fromInputTokens', 'inputPer1k', 'outputPer1k'] as const) {
    if (!isRate(value[field])) {
      throw registryError(path, t('cli.registry.modelShape'), `a non-negative "${field}"`, `${at}.${field}`)
    }
  }
  for (const field of ['cacheReadPer1k', 'cacheWritePer1k', 'cacheWrite5mPer1k', 'cacheWrite30mPer1k', 'cacheWrite1hPer1k', 'cacheWrite12hPer1k', 'reasoningPer1k'] as const) {
    if (value[field] !== undefined && !isRate(value[field])) {
      throw registryError(path, t('cli.registry.modelShape'), `a non-negative "${field}"`, `${at}.${field}`)
    }
  }
  return {
    fromInputTokens: value.fromInputTokens as number,
    inputPer1k: value.inputPer1k as number,
    outputPer1k: value.outputPer1k as number,
    ...(typeof value.cacheReadPer1k === 'number' ? { cacheReadPer1k: value.cacheReadPer1k } : {}),
    ...(typeof value.cacheWritePer1k === 'number' ? { cacheWritePer1k: value.cacheWritePer1k } : {}),
    ...(typeof value.cacheWrite5mPer1k === 'number' ? { cacheWrite5mPer1k: value.cacheWrite5mPer1k } : {}),
    ...(typeof value.cacheWrite30mPer1k === 'number' ? { cacheWrite30mPer1k: value.cacheWrite30mPer1k } : {}),
    ...(typeof value.cacheWrite1hPer1k === 'number' ? { cacheWrite1hPer1k: value.cacheWrite1hPer1k } : {}),
    ...(typeof value.cacheWrite12hPer1k === 'number' ? { cacheWrite12hPer1k: value.cacheWrite12hPer1k } : {}),
    ...(typeof value.reasoningPer1k === 'number' ? { reasoningPer1k: value.reasoningPer1k } : {}),
  }
}

/**
 * Parse one pricing block.
 * @param value - the raw block.
 * @param where - its parent's location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the pricing facts.
 * @throws {StartupError} when the block is malformed.
 */
function pricingOf(value: unknown, where: string, path: string): ModelPricing {
  const at = `${where}.pricing`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a "pricing" mapping', at)
  }
  for (const key of Object.keys(value)) {
    if (!PRICING_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known pricing field', `${at}.${key}`)
    }
  }
  for (const field of ['currency', 'billingCurrency'] as const) {
    const currency = value[field]
    if (currency !== undefined && !isRegistryCurrency(currency)) {
      throw registryError(path, t('cli.registry.modelShape'), '"USD" or "CNY"', `${at}.${field}`)
    }
  }
  const hasInput = value.inputPer1k !== undefined
  const hasOutput = value.outputPer1k !== undefined
  if (hasInput !== hasOutput) {
    const missing = hasInput ? 'outputPer1k' : 'inputPer1k'
    throw registryError(path, t('cli.registry.modelShape'), `a non-negative "${missing}"`, `${at}.${missing}`)
  }
  if (hasInput && hasOutput) {
    for (const field of ['inputPer1k', 'outputPer1k'] as const) {
      if (!isRate(value[field])) {
        throw registryError(path, t('cli.registry.modelShape'), `a non-negative "${field}"`, `${at}.${field}`)
      }
    }
  } else if (value.currency === undefined) {
    // No rates and no currency label is a half-written price block, not an
    // unpriced model: an unpriced model omits `pricing` entirely.
    throw registryError(path, t('cli.registry.modelShape'), 'a non-negative "inputPer1k"', `${at}.inputPer1k`)
  }
  for (const field of ['cacheReadPer1k', 'cacheWritePer1k', 'cacheWrite5mPer1k', 'cacheWrite30mPer1k', 'cacheWrite1hPer1k', 'cacheWrite12hPer1k', 'reasoningPer1k'] as const) {
    if (value[field] !== undefined && !isRate(value[field])) {
      throw registryError(path, t('cli.registry.modelShape'), `a non-negative "${field}"`, `${at}.${field}`)
    }
  }
  const tiers = value.tiers
  if (tiers !== undefined && (!Array.isArray(tiers) || tiers.length === 0)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "tiers" list', `${at}.tiers`)
  }
  return {
    ...(typeof value.inputPer1k === 'number' ? { inputPer1k: value.inputPer1k } : {}),
    ...(typeof value.outputPer1k === 'number' ? { outputPer1k: value.outputPer1k } : {}),
    ...(typeof value.currency === 'string' ? { currency: value.currency } : {}),
    ...(typeof value.billingCurrency === 'string' ? { billingCurrency: value.billingCurrency } : {}),
    ...(typeof value.cacheReadPer1k === 'number' ? { cacheReadPer1k: value.cacheReadPer1k } : {}),
    ...(typeof value.cacheWritePer1k === 'number' ? { cacheWritePer1k: value.cacheWritePer1k } : {}),
    ...(typeof value.cacheWrite5mPer1k === 'number' ? { cacheWrite5mPer1k: value.cacheWrite5mPer1k } : {}),
    ...(typeof value.cacheWrite30mPer1k === 'number' ? { cacheWrite30mPer1k: value.cacheWrite30mPer1k } : {}),
    ...(typeof value.cacheWrite1hPer1k === 'number' ? { cacheWrite1hPer1k: value.cacheWrite1hPer1k } : {}),
    ...(typeof value.cacheWrite12hPer1k === 'number' ? { cacheWrite12hPer1k: value.cacheWrite12hPer1k } : {}),
    ...(typeof value.reasoningPer1k === 'number' ? { reasoningPer1k: value.reasoningPer1k } : {}),
    ...(Array.isArray(tiers)
      ? { tiers: tiers.map((tier, index) => pricingTierOf(tier, index, at, path)) }
      : {}),
  }
}

/**
 * Parse one registry entry into a descriptor.
 *
 * Unknown keys are rejected rather than dropped: a misspelled `inputPer1K` in
 * the pricing block would otherwise price the model at nothing, silently.
 * @param value - the raw entry.
 * @param index - its position, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the descriptor.
 * @throws {StartupError} when the entry is not a well-shaped descriptor.
 */
function descriptorOf(value: unknown, index: number, path: string): ModelDescriptor {
  const where = `models[${index}]`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a mapping per model', `${where} is ${typeof value}`)
  }
  for (const key of Object.keys(value)) {
    if (!MODEL_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known descriptor field', `${where}.${key}`)
    }
  }
  const id = value.id
  if (typeof id !== 'string' || id.length === 0) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "id"', `${where} has no id`)
  }
  const canonicalId = value.canonicalId
  if (canonicalId !== undefined && (typeof canonicalId !== 'string' || canonicalId.length === 0)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "canonicalId"', `${where}.canonicalId`)
  }
  const capabilities = value.capabilities ?? ['chat']
  if (!Array.isArray(capabilities) || capabilities.some(entry => typeof entry !== 'string')) {
    throw registryError(path, t('cli.registry.modelShape'), 'a "capabilities" list', `${where}.capabilities`)
  }
  const tiers = value.tiers ?? ['balanced']
  if (!Array.isArray(tiers) || tiers.some(entry => typeof entry !== 'string')) {
    throw registryError(path, t('cli.registry.modelShape'), 'a "tiers" list', `${where}.tiers`)
  }
  if (value.tenants !== undefined && (!Array.isArray(value.tenants) || value.tenants.some(entry => typeof entry !== 'string'))) {
    throw registryError(path, t('cli.registry.modelShape'), 'a "tenants" list', `${where}.tenants`)
  }
  const targets = value.targets
  if (!Array.isArray(targets) || targets.length === 0) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "targets" list', `${where}.targets`)
  }
  if (value.latencyMs !== undefined && !isRate(value.latencyMs)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-negative "latencyMs"', `${where}.latencyMs`)
  }
  const notes = value.notes
  const notesProblem = modelNotesProblem(notes)
  if (notesProblem !== undefined) {
    throw registryError(path, t('cli.registry.modelShape'), 'a short "notes" string', `${where}.notes`)
  }
  return {
    id,
    capabilities: capabilities as readonly ModelCapability[],
    tiers: tiers as readonly string[],
    targets: targets.map((target, at) => targetOf(target, at, where, path)),
    ...(typeof canonicalId === 'string' ? { canonicalId } : {}),
    ...(Array.isArray(value.tenants) ? { tenants: value.tenants as readonly string[] } : {}),
    ...(typeof value.priceSource === 'string' ? { priceSource: value.priceSource as 'catalog' | 'registry' | 'auto' } : {}),
    ...(value.pricing !== undefined ? { pricing: pricingOf(value.pricing, where, path) } : {}),
    ...(typeof value.availableFrom === 'string' ? { availableFrom: value.availableFrom } : {}),
    ...(typeof value.availableUntil === 'string' ? { availableUntil: value.availableUntil } : {}),
    ...(typeof value.latencyMs === 'number' ? { latencyMs: value.latencyMs } : {}),
    ...(value.cache !== undefined ? { cache: cachePolicyOf(value.cache, where, path) } : {}),
    ...(typeof notes === 'string' ? { notes } : {}),
  }
}

/**
 * Parse one virtual-model entry.
 * @param value - the raw entry.
 * @param index - its position, for the diagnostic.
 * @param where - its parent's location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the entry.
 * @throws {StartupError} when the entry is not a well-shaped VM entry.
 */
function virtualModelEntryOf(value: unknown, index: number, where: string, path: string): VirtualModelEntry {
  const at = `${where}.models[${index}]`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a virtual-model entry mapping', `${at} is ${typeof value}`)
  }
  for (const key of Object.keys(value)) {
    if (!VIRTUAL_MODEL_ENTRY_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known virtual-model entry field', `${at}.${key}`)
    }
  }
  const model = value.model
  if (typeof model !== 'string' || model.length === 0) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "model"', `${at} has no model`)
  }
  const providers = value.providers
  if (providers !== undefined) {
    if (!Array.isArray(providers)) {
      throw registryError(path, t('cli.registry.modelShape'), 'a "providers" list', `${at}.providers`)
    }
    for (const [position, provider] of providers.entries()) {
      if (typeof provider !== 'string' || provider.length === 0) {
        throw registryError(path, t('cli.registry.modelShape'), 'one provider id per entry', `${at}.providers[${position}]`)
      }
    }
  }
  return {
    model,
    ...(Array.isArray(providers) ? { providers: providers as readonly string[] } : {}),
  }
}

/**
 * Parse one `upstreamRouting` section.
 *
 * An unknown strategy is refused rather than read as `disabled`: silently
 * turning rotation off would make a load-balancing edit a no-op, and the
 * operator would only see it as a routing surprise.
 * @param value - the raw section.
 * @param id - the virtual model it belongs to, for the diagnostic.
 * @param where - its location, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the section.
 * @throws {StartupError} when the section is malformed.
 */
function upstreamRoutingOf(value: unknown, id: string, where: string, path: string): UpstreamRouting {
  const at = `${where}.upstreamRouting`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), `the virtual model "${id}" needs an "upstreamRouting" mapping`, `${at} is ${typeof value}`)
  }
  for (const key of Object.keys(value)) {
    if (!UPSTREAM_ROUTING_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), 'a known upstream-routing field', `${at}.${key}`)
    }
  }
  const strategy = value.strategy
  if (strategy !== undefined) {
    if (typeof strategy !== 'string' || !(UPSTREAM_ROUTING_STRATEGIES as readonly string[]).includes(strategy)) {
      throw registryError(
        path,
        `the virtual model "${id}" declares the unknown upstream-routing strategy ${JSON.stringify(strategy)}`,
        `strategy: ${UPSTREAM_ROUTING_STRATEGIES.join('|')}`,
        `${at}.strategy`,
      )
    }
  }
  return typeof strategy === 'string' ? { strategy: strategy as UpstreamRoutingStrategy } : {}
}

/**
 * Parse one virtual model.
 *
 * Only the **shape** is checked here: the id grammar, the first-segment
 * collision with a provider, membership, provider references, the strategy and
 * the `maxAttempts` range belong to `ModelRegistry.applyBundle` /
 * `validateVirtualModels`, which the caller runs against the file's own models
 * and providers. The `maxAttempts` range is checked here too so the diagnostic
 * names the virtual model rather than a bare array index.
 * @param value - the raw entry.
 * @param index - its position, for the diagnostic.
 * @param section - the section name the entry was read from, for the diagnostic.
 * @param path - the file, for the diagnostic.
 * @returns the virtual model.
 * @throws {StartupError} when the entry is not a well-shaped virtual model.
 */
function virtualModelOf(value: unknown, index: number, section: string, path: string): VirtualModel {
  const where = `${section}[${index}]`
  if (!isRecord(value)) {
    throw registryError(path, t('cli.registry.modelShape'), 'a mapping per virtual model', `${where} is ${typeof value}`)
  }
  const id = value.id
  if (typeof id !== 'string' || id.length === 0) {
    throw registryError(path, t('cli.registry.modelShape'), 'a non-empty "id"', `${where} has no id`)
  }
  const named = `the virtual model "${id}"`
  for (const key of Object.keys(value)) {
    if (!VIRTUAL_MODEL_KEYS.has(key)) {
      throw registryError(path, t('cli.registry.unknownKey'), `a known virtual-model field (${named})`, `${where}.${key}`)
    }
  }
  const models = value.models
  if (!Array.isArray(models) || models.length === 0) {
    throw registryError(path, t('cli.registry.modelShape'), `${named} needs a non-empty "models" list`, `${where}.models`)
  }
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') {
    throw registryError(path, t('cli.registry.modelShape'), `a boolean "disabled" for ${named}`, `${where}.disabled`)
  }
  const maxAttempts = value.maxAttempts
  if (
    maxAttempts !== undefined
    && (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_MAX_ATTEMPTS)
  ) {
    throw registryError(
      path,
      `${named} declares an invalid "maxAttempts"`,
      `an integer "maxAttempts" 1..${MAX_MAX_ATTEMPTS}`,
      `${where}.maxAttempts`,
    )
  }
  return {
    id,
    models: models.map((entry, at) => virtualModelEntryOf(entry, at, where, path)),
    ...(value.upstreamRouting !== undefined
      ? { upstreamRouting: upstreamRoutingOf(value.upstreamRouting, id, where, path) }
      : {}),
    ...(typeof value.disabled === 'boolean' ? { disabled: value.disabled } : {}),
    ...(typeof maxAttempts === 'number' ? { maxAttempts } : {}),
  }
}

/** How {@link loadRegistry} treats a missing file. */
export interface LoadRegistryOptions {
  /**
   * Whether the file must exist.
   *
   * The default seed is optional: a fresh checkout serves the built-in mock
   * until an operator writes `registry.yaml`. A seed the deployment names is a
   * fact the operator asked for, so its absence is a startup failure rather
   * than a silent fallback to a catalogue nobody chose.
   */
  readonly required?: boolean
}

/**
 * Load `registry.yaml`.
 *
 * A missing default file is not an error: a fresh checkout falls back to the
 * built-in mock so `aifudogs serve` works before an operator writes one. A file
 * the deployment named through `modelRegistry.seed` must exist unless the caller
 * says otherwise ({@link LoadRegistryOptions.required}).
 * @param path - the registry path; defaults to `registry.yaml`.
 * @param options - whether a missing file is a failure.
 * @returns the descriptors, the providers they name, the virtual models, and
 *   their source.
 * @throws {StartupError} when the file exists but is not a YAML document — the
 *   hard cut has no dual parser — or is not a well-shaped registry, or when a
 *   required seed is absent.
 */
export function loadRegistry(path = DEFAULT_REGISTRY_PATH, options: LoadRegistryOptions = {}): LoadedRegistry {
  const resolved = resolve(path)
  if (/\.json$/i.test(resolved)) {
    throw registryError(
      resolved,
      t('cli.registry.retired'),
      DEFAULT_REGISTRY_PATH,
      'a .json path',
    )
  }
  if (!existsSync(resolved)) {
    if (options.required === true) {
      throw new StartupError({
        stage: 'config',
        cause: t('cli.registry.seedMissing'),
        path: resolved,
        expected: 'an existing registry file at the path modelRegistry.seed names',
        received: 'no file at the resolved path',
        resolvedConfig: resolved,
        next: `create ${resolved} or remove modelRegistry.seed so the built-in mock is served`,
      })
    }
    return {
      models: defaultRegistryModels(),
      providers: defaultRegistryProviders(),
      virtualModels: [],
      groups: [],
      path: resolved,
      found: false,
    }
  }
  const text = readFileSync(resolved, 'utf8')
  let parsed: unknown
  try {
    parsed = load(text, { schema: CORE_SCHEMA, filename: resolved })
  } catch (error) {
    throw registryError(
      resolved,
      t('cli.registry.invalidYaml'),
      'a YAML document',
      error instanceof Error ? error.message : String(error),
    )
  }
  if (parsed === undefined || parsed === null) {
    throw registryError(resolved, t('cli.registry.noModels'), 'a "models" list', 'an empty document')
  }
  if (!isRecord(parsed)) {
    throw registryError(resolved, t('cli.registry.modelShape'), 'a YAML mapping', typeof parsed)
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'version' && key !== 'providers' && key !== 'models' && key !== 'virtualModels' && key !== 'groups') {
      throw registryError(resolved, t('cli.registry.unknownKey'), 'a known registry section', key)
    }
  }
  if (parsed.version !== undefined && parsed.version !== REGISTRY_VERSION) {
    throw registryError(
      resolved,
      t('cli.registry.version'),
      `version: ${REGISTRY_VERSION}`,
      `version: ${String(parsed.version)}`,
    )
  }
  const providers = parsed.providers ?? []
  if (!Array.isArray(providers)) {
    throw registryError(resolved, t('cli.registry.providerShape'), 'a "providers" list', typeof parsed.providers)
  }
  const parsedProviders = providers.map((provider, index) => providerOf(provider, index, resolved))
  const seen = new Set<string>()
  for (const provider of parsedProviders) {
    if (seen.has(provider.id)) {
      throw registryError(resolved, t('cli.registry.providerShape'), 'one provider per id', `providers.${provider.id}`)
    }
    seen.add(provider.id)
  }
  const models = parsed.models
  if (!Array.isArray(models) || models.length === 0) {
    throw registryError(resolved, t('cli.registry.noModels'), 'a non-empty "models" list', typeof models)
  }
  const parsedModels = models.map((model, index) => descriptorOf(model, index, resolved))
  // `virtualModels:` is the section; `groups:` is the deprecated alias.
  // Both at once is refused rather than merged: one generation with two
  // spellings is a file whose reader silently ignores half of it.
  if (parsed.virtualModels !== undefined && parsed.groups !== undefined) {
    throw registryError(
      resolved,
      t('cli.registry.modelShape'),
      'one of "virtualModels" (v3) or its deprecated alias "groups"',
      'both "virtualModels" and "groups"',
    )
  }
  const section = parsed.virtualModels !== undefined ? 'virtualModels' : 'groups'
  const rawVirtualModels = parsed.virtualModels ?? parsed.groups ?? []
  if (!Array.isArray(rawVirtualModels)) {
    throw registryError(resolved, t('cli.registry.modelShape'), `a "${section}" list`, typeof rawVirtualModels)
  }
  const virtualModels = rawVirtualModels.map((virtualModel, index) => virtualModelOf(virtualModel, index, section, resolved))
  // The cross-reference checks cannot live in the per-entry parser: a virtual
  // model names models and providers, so it needs the whole file. Running the
  // same validator `applyBundle` runs is what keeps `registry validate` honest.
  const problem = validateVirtualModels(virtualModels, parsedModels, parsedProviders)
  if (problem !== undefined) {
    throw registryError(
      resolved,
      t('cli.registry.modelInvalid'),
      'a valid virtual model',
      `${problem.virtualModel}: ${problem.reason}`,
    )
  }
  return {
    models: parsedModels,
    providers: parsedProviders,
    virtualModels,
    groups: virtualModels,
    path: resolved,
    found: true,
  }
}

/**
 * Install a loaded registry into a live `ModelRegistry`.
 *
 * The swap is validate-then-commit: `ModelRegistry.applyBundle` checks every
 * descriptor, every target, every provider reference and every virtual model
 * first, and a rejection leaves the generation already in place — providers and
 * virtual models included — untouched.
 * @param registry - the registry to swap into.
 * @param models - the descriptors to install.
 * @param path - the registry file, for diagnostics.
 * @param providers - the providers the targets may name.
 * @param virtualModels - the virtual models to install; defaults to none.
 * @throws {StartupError} when a descriptor, a provider reference or a virtual
 *   model is invalid.
 */
export function applyRegistry(
  registry: ModelRegistry,
  models: readonly ModelDescriptor[],
  path: string,
  providers: readonly ModelProvider[] = [],
  virtualModels: readonly VirtualModel[] = [],
): void {
  try {
    registry.applyBundle(models, { validate: validateRegistryModel, providers, virtualModels })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw registryError(path, t('cli.registry.modelInvalid'), 'a valid model descriptor or virtual model', reason)
  }
}
