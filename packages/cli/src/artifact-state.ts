// SPDX-License-Identifier: Apache-2.0
/**
 * Publication state for authored artifacts.
 *
 * The six-key design makes the signed `GatewayConfigBundle` the only
 * distribution truth: a key, budget row, provider, model, virtual model or
 * price SKU is in force only when the active envelope carries it. Editors write
 * their stores immediately (that is the authoring surface), so a read that
 * answers from the store cannot tell "just saved" from "deployed" without
 * comparing against the active bundle. This module does that comparison.
 *
 * A state is derived, never stored: an artifact is `active` when its content
 * matches the active section byte for byte and `drafted` otherwise. That keeps
 * one truth (the envelope), makes activation the only transition, and cannot
 * drift the way a second `state` column would.
 */

import { canonicalHash } from '@aifudogs/gateway-audit'
import type {
  ArtifactPublicationState,
  ArtifactStateProvider,
  BudgetArtifactStates,
  RegistryArtifactStates,
} from '@aifudogs/gateway-control'
import { isRecord } from './record.ts'

/** The subset of `GatewayBundleService` this module needs. */
export interface ActiveSectionReader {
  effectiveSection(
    key: 'accessPolicy' | 'budget' | 'modelRegistry' | 'priceCatalog',
  ): Promise<{ readonly status: string; readonly document?: unknown } | undefined>
}

/** The live authoring sources the state maps are computed from. */
export interface ArtifactStateSources {
  /** Resolves a section at the active bundle version. */
  readonly active: ActiveSectionReader
  /** The secret-bearing key records the bundle compiler embeds. */
  readonly keys: () => Promise<readonly unknown[]>
  /** The budget snapshot the bundle compiler embeds. */
  readonly budget: () => Promise<unknown>
  /** The registry document the bundle compiler embeds. */
  readonly registry: () => unknown
  /** The reported catalog (its `rateCard.skus` is the price source). */
  readonly catalog: () => Promise<unknown>
}

/** A stable digest of one artifact, with the algorithm named for readers. */
function digestOf(value: unknown): string {
  return `sha256:${canonicalHash(value)}`
}

/** Index one document array by its `id`, keeping the content digest. */
function activeById(document: Record<string, unknown> | undefined, field: string): Map<string, string> {
  const map = new Map<string, string>()
  const items = document?.[field]
  if (!Array.isArray(items)) return map
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    map.set(item.id, digestOf(item))
  }
  return map
}

/** Compare live artifacts with their active digests. */
function statesOf(live: readonly unknown[], active: ReadonlyMap<string, string>): Map<string, ArtifactPublicationState> {
  const states = new Map<string, ArtifactPublicationState>()
  for (const item of live) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    states.set(item.id, active.get(item.id) === digestOf(item) ? 'active' : 'drafted')
  }
  return states
}

/**
 * Compare one live artifact list with the active bundle section that carries it.
 *
 * Exported for the offline CLI paths (`keys list --offline`): the admin API
 * derives the same states from the same two inputs, so a direct read must not
 * invent a second rule. `document` is the section's `document` and `field` the
 * array inside it (`keys`, `tags`, …).
 * @param live - the artifact rows the authoring store holds.
 * @param document - the effective active section's document, when one exists.
 * @param field - the array inside the section document.
 * @returns a state per artifact id; absent ids were never published.
 */
export function publicationStatesOf(
  live: readonly unknown[],
  document: Record<string, unknown> | undefined,
  field: string,
): ReadonlyMap<string, ArtifactPublicationState> {
  return statesOf(live, activeById(document, field))
}

/** The active section document, or `undefined` for absent/no active version. */
async function documentOf(
  sources: ArtifactStateSources,
  key: 'accessPolicy' | 'budget' | 'modelRegistry' | 'priceCatalog',
): Promise<Record<string, unknown> | undefined> {
  const section = await sources.active.effectiveSection(key)
  return section?.status === 'present' && isRecord(section.document) ? section.document : undefined
}

/**
 * Build the publication-state provider the control API reads.
 * @param sources - the active bundle reader and the live authoring sources.
 * @returns the provider; every map is keyed by the artifact's own id.
 */
export function createArtifactStateProvider(sources: ArtifactStateSources): ArtifactStateProvider {
  return {
    async keys(): Promise<ReadonlyMap<string, ArtifactPublicationState>> {
      const document = await documentOf(sources, 'accessPolicy')
      return statesOf(await sources.keys(), activeById(document, 'keys'))
    },

    async budget(): Promise<BudgetArtifactStates> {
      const document = await documentOf(sources, 'budget')
      const snapshot = await sources.budget()
      const record = isRecord(snapshot) ? snapshot : {}
      const list = (field: string): readonly unknown[] => (Array.isArray(record[field]) ? record[field] as readonly unknown[] : [])
      return {
        tags: statesOf(list('tags'), activeById(document, 'tags')),
        limits: statesOf(list('limits'), activeById(document, 'limits')),
        rateLimits: statesOf(list('rateLimits'), activeById(document, 'rateLimits')),
        exceptions: statesOf(list('exceptions'), activeById(document, 'exceptions')),
      }
    },

    async registry(): Promise<RegistryArtifactStates> {
      const document = await documentOf(sources, 'modelRegistry')
      const live = sources.registry()
      const record = isRecord(live) ? live : {}
      const list = (field: string): readonly unknown[] => (Array.isArray(record[field]) ? record[field] as readonly unknown[] : [])
      return {
        providers: statesOf(list('providers'), activeById(document, 'providers')),
        models: statesOf(list('models'), activeById(document, 'models')),
        virtualModels: statesOf(list('virtualModels'), activeById(document, 'virtualModels')),
      }
    },

    async priceCatalog(): Promise<ReadonlyMap<string, ArtifactPublicationState>> {
      const document = await documentOf(sources, 'priceCatalog')
      const activeSkus = isRecord(document?.['skus']) ? document['skus'] as Record<string, unknown> : {}
      const live = await sources.catalog()
      const record = isRecord(live) ? live : {}
      const card = isRecord(record['rateCard']) ? record['rateCard'] : record
      const liveSkus = isRecord(card['skus']) ? card['skus'] as Record<string, unknown> : {}
      const activeDigests = new Map<string, string>()
      for (const [sku, rate] of Object.entries(activeSkus)) activeDigests.set(sku, digestOf(rate))
      const states = new Map<string, ArtifactPublicationState>()
      for (const [sku, rate] of Object.entries(liveSkus)) {
        states.set(sku, activeDigests.get(sku) === digestOf(rate) ? 'active' : 'drafted')
      }
      return states
    },
  }
}
