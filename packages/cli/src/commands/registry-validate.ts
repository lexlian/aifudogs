// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs registry validate` — the checks `applyBundle` will run.
 *
 * `loadRegistry` answers the **shape** question and throws on a malformed
 * document. This module answers the **descriptor** question the same way the
 * registry's validate-then-commit swap does, and reports *every*
 * problem rather than the first, because an operator fixing a registry wants
 * the whole list in one pass.
 *
 * The three rules that live here and not in the loader are the ones the
 * registry enforces at the bundle boundary: no duplicate logical id, at least
 * one capability, and every target naming a declared provider.
 *
 * Two groupings are reported and they are **not** the same thing:
 *
 * - `virtualModels` is the v3 virtual-model catalogue, the callable addresses
 *   and provider orders;
 * - `canonicalGroups` is the `canonicalId` reporting view — vendor/model —
 *   which is never parsed and never callable. It was `groups` before
 *   virtual models existed, so the field has a new name and a new neighbour.
 */

import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import type { StartupDiagnostic } from '../diagnostics.ts'
import { validateRegistryModel } from '../registry-config.ts'
import type { LoadedRegistry } from '../registry-config.ts'
import { groupByCanonicalId } from './registry-generate.ts'

/** One descriptor problem. */
export interface RegistryProblem {
  /** The logical model id. */
  readonly model: string
  /** Why the registry would reject it. */
  readonly reason: string
}

/** One `canonicalId` reporting group. */
export interface CanonicalGroup {
  /** The reporting identity, `vendor/model`; never parsed, never callable. */
  readonly canonicalId: string
  /** The logical model ids in the group, in file order. */
  readonly models: readonly string[]
}

/** The validation result, and the `--json` document. */
export interface RegistryValidation {
  /** Whether the registry would install. */
  readonly ok: boolean
  /** The resolved registry path. */
  readonly path: string
  /** Whether the file existed. */
  readonly found: boolean
  /** The declared provider ids. */
  readonly providers: readonly string[]
  /** The descriptor count. */
  readonly models: number
  /**
   * The **virtual-model ids**, in file order.
   *
   * The catalogue itself is reported by `registry virtual-models list`; here
   * the count and the ids are enough to see that the file declares addresses.
   */
  readonly virtualModels: readonly string[]
  /** The `canonicalId` reporting groups, in first-appearance order. */
  readonly canonicalGroups: readonly CanonicalGroup[]
  /** The models with no `canonicalId` (D71: declare one). */
  readonly unresolvedCanonical: readonly string[]
  /** Every descriptor problem; empty when `ok`. */
  readonly problems: readonly RegistryProblem[]
  /** The structured loader diagnostic, when the document itself was refused. */
  readonly error?: StartupDiagnostic
}

/**
 * Check every descriptor of a loaded registry.
 * @param loaded - the registry `loadRegistry` returned.
 * @returns the structured verdict.
 */
export function validateLoadedRegistry(loaded: LoadedRegistry): RegistryValidation {
  const providers = loaded.providers.map(provider => provider.id)
  const problems: RegistryProblem[] = []
  const seen = new Set<string>()
  for (const model of loaded.models) {
    const reason = validateRegistryModel(model) ?? unknownProviderOf(model, providers) ?? duplicateOf(model, seen)
    if (reason !== undefined) problems.push({ model: model.id, reason })
    seen.add(model.id)
  }
  const canonicalGroups = groupByCanonicalId(loaded.models)
    .filter((group): group is { canonicalId: string; models: readonly ModelDescriptor[] } => group.canonicalId !== undefined)
    .map(group => ({ canonicalId: group.canonicalId, models: group.models.map(model => model.id) }))
  return {
    ok: problems.length === 0,
    path: loaded.path,
    found: loaded.found,
    providers,
    models: loaded.models.length,
    virtualModels: loaded.virtualModels.map(virtualModel => virtualModel.id),
    canonicalGroups,
    unresolvedCanonical: loaded.models.filter(model => model.canonicalId === undefined).map(model => model.id),
    problems,
  }
}

/** The reason a target names a provider the file does not declare. */
function unknownProviderOf(model: ModelDescriptor, providers: readonly string[]): string | undefined {
  for (const target of model.targets) {
    if (!providers.includes(target.provider)) {
      return `the target names the unknown provider "${target.provider}"`
    }
  }
  return undefined
}

/** The reason a logical id repeats. */
function duplicateOf(model: ModelDescriptor, seen: ReadonlySet<string>): string | undefined {
  return seen.has(model.id) ? `the model id "${model.id}" is declared more than once` : undefined
}
