/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The registry publish payload, built in one place.
 *
 * Routing and Pricing both replace the whole registry generation: a publish is
 * a replacement, not a merge, so a field this builder drops is a field the
 * other screen silently clears. The screens own their inputs — membership on
 * Routing, rates on Pricing — and this module owns the shape sent to
 * `POST /admin/registry/bundle`.
 *
 * A pending deletion is simply a model the draft does not contain, so it never
 * reaches the payload; the publish is what removes it from the generation.
 */

import type { RegistryPublishInput, RegistryPublishProvider, RegistryPublishVirtualModel } from './api.ts'
import type { DraftRegistry } from './registry-draft.ts'

/**
 * Build the publish payload for a draft registry.
 * @param draft - the effective draft; its models are exactly what publishes.
 * @param providers - the provider records to publish, already mapped.
 * @param virtualModels - the virtual models to carry over unchanged.
 * @param latencyOf - the reported target latency per model id, when known.
 * @returns the payload `publishRegistry` sends.
 */
export function registryPublishInput(
  draft: DraftRegistry,
  providers: readonly RegistryPublishProvider[],
  virtualModels: readonly RegistryPublishVirtualModel[],
  latencyOf?: (modelId: string) => number | undefined,
): RegistryPublishInput {
  return {
    providers,
    virtualModels,
    models: draft.models.map((model) => {
      const latencyMs = latencyOf?.(model.id)
      return {
        id: model.id,
        ...(model.canonicalId !== undefined ? { canonicalId: model.canonicalId } : {}),
        capabilities: model.capabilities,
        tiers: model.tiers,
        ...(model.notes !== undefined ? { notes: model.notes } : {}),
        ...(model.priceSource !== undefined ? { priceSource: model.priceSource } : {}),
        ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(model.cache !== undefined ? { cache: model.cache } : {}),
        ...(model.tenants !== undefined ? { tenants: [...model.tenants] } : {}),
        ...(model.availableFrom !== undefined ? { availableFrom: model.availableFrom } : {}),
        ...(model.availableUntil !== undefined ? { availableUntil: model.availableUntil } : {}),
        targets: model.targets.map(target => ({
          provider: target.provider,
          ...(target.model !== undefined ? { model: target.model } : {}),
          ...(target.snapshot !== undefined ? { snapshot: target.snapshot } : {}),
          ...(target.region !== undefined ? { region: target.region } : {}),
          weight: target.weight,
          ...(target.health !== undefined ? { health: { state: target.health } } : {}),
        })),
      }
    }),
  }
}
