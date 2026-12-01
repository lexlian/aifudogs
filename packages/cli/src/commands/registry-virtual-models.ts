// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs registry virtual-models list|show` — the virtual-model catalogue
 *
 * Distinct from `registry group` (singular), which groups models by
 * `canonicalId` for reporting. A virtual model here is a **callable address**
 * and a provider order: `<virtual_model>` names the whole set, while
 * `<provider>/<model>` pins one pair. A `canonicalId` group is not callable at
 * all.
 *
 * The report is read-only. A VM is registry data, signed with the generation
 * so the console or a bundle publish is the write path — the CLI
 * only reads the file.
 */

import { MAX_MAX_ATTEMPTS, strategyOf } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, VirtualModel, VirtualModelEntry } from '@aifudogs/gateway-registry'
import type { LoadedRegistry } from '../registry-config.ts'

/** One virtual model, as `registry virtual-models list` reports it. */
export interface VirtualModelReport {
  /** The virtual-model id; `v_` is the convention, not a rule. */
  readonly id: string
  /** The member model ids, in the VM's order. */
  readonly models: readonly string[]
  /**
   * The providers the VM resolves to, in first-appearance order.
   *
   * An entry that omits `providers` contributes every target of its model, so
   * this is the effective provider set, not only the explicitly named ones.
   */
  readonly providers: readonly string[]
  /** The upstream-routing strategy; `disabled` is the default. */
  readonly strategy: string
  /** The emergency stop: a disabled VM refuses at request time. */
  readonly disabled: boolean
  /**
   * The declared pair cap, or the default the route phase would compute.
   *
   * The default is the number of eligible pairs, capped at
   * {@link MAX_MAX_ATTEMPTS} — health and cooldown are request-time filters, so
   * this is the unfiltered count.
   */
  readonly maxAttempts: number
  /** Whether `maxAttempts` was declared in the file or derived here. */
  readonly maxAttemptsDeclared: boolean
}

/** One entry with its resolved provider order. */
export interface VirtualModelEntryReport {
  /** The gateway model id. */
  readonly model: string
  /** The providers to try, in admin order. */
  readonly providers: readonly string[]
}

/** One virtual model with its resolved pairs, for `registry virtual-models show`. */
export interface VirtualModelDetail extends VirtualModelReport {
  /** The entries in the VM's own order, never re-sorted. */
  readonly entries: readonly VirtualModelEntryReport[]
  /** The concrete `<provider>/<model>` pairs, in admin order. */
  readonly pairs: readonly string[]
}

/** The `registry virtual-models list` document. */
export interface VirtualModelList {
  /** Whether the catalogue was read (a valid registry has a list, possibly empty). */
  readonly ok: boolean
  /** The resolved registry path. */
  readonly path: string
  /** Whether the file existed. */
  readonly found: boolean
  /** The virtual models, in file order. */
  readonly virtualModels: readonly VirtualModelReport[]
}

/** The `registry virtual-models show` document. */
export interface VirtualModelShow {
  /** Whether the named VM exists; a missing VM is a refusal, not `ok: false`. */
  readonly ok: boolean
  /** The resolved registry path. */
  readonly path: string
  /** Whether the file existed. */
  readonly found: boolean
  /** The virtual model and its resolved pairs. */
  readonly virtualModel: VirtualModelDetail
}

/**
 * The providers one virtual-model entry resolves to.
 *
 * An omitted `providers` means every target of the model, in registry
 * declaration order; the VM never invents a provider.
 * @param entry - the entry.
 * @param models - the registry's models, by id.
 * @returns the provider ids, in admin order.
 */
function entryProviders(
  entry: VirtualModelEntry,
  models: ReadonlyMap<string, ModelDescriptor>,
): readonly string[] {
  return entry.providers ?? models.get(entry.model)?.targets.map(target => target.provider) ?? []
}

/** The entries of one VM with their resolved provider order. */
function entriesOf(
  virtualModel: VirtualModel,
  models: ReadonlyMap<string, ModelDescriptor>,
): readonly VirtualModelEntryReport[] {
  return virtualModel.models.map(entry => ({
    model: entry.model,
    providers: entryProviders(entry, models),
  }))
}

/** The pair cap a VM declares, or the one the route phase would derive. */
function maxAttemptsOf(virtualModel: VirtualModel, pairs: number): { readonly value: number; readonly declared: boolean } {
  if (virtualModel.maxAttempts !== undefined) {
    return { value: virtualModel.maxAttempts, declared: true }
  }
  return { value: Math.min(MAX_MAX_ATTEMPTS, pairs), declared: false }
}

/** Project one VM onto the list report. */
function reportOf(virtualModel: VirtualModel, models: ReadonlyMap<string, ModelDescriptor>): VirtualModelReport {
  const entries = entriesOf(virtualModel, models)
  const pairs = entries.flatMap(entry => entry.providers.map(provider => `${provider}/${entry.model}`))
  const maxAttempts = maxAttemptsOf(virtualModel, pairs.length)
  return {
    id: virtualModel.id,
    models: entries.map(entry => entry.model),
    providers: [...new Set(entries.flatMap(entry => entry.providers))],
    strategy: strategyOf(virtualModel),
    disabled: virtualModel.disabled === true,
    maxAttempts: maxAttempts.value,
    maxAttemptsDeclared: maxAttempts.declared,
  }
}

/**
 * Report every virtual model in the loaded registry.
 * @param loaded - the registry `loadRegistry` returned.
 * @returns the catalogue, in file order.
 */
export function listVirtualModels(loaded: LoadedRegistry): VirtualModelList {
  const models = new Map(loaded.models.map(model => [model.id, model]))
  return {
    ok: true,
    path: loaded.path,
    found: loaded.found,
    virtualModels: loaded.virtualModels.map(virtualModel => reportOf(virtualModel, models)),
  }
}

/**
 * Report one virtual model and its resolved pairs.
 * @param loaded - the registry `loadRegistry` returned.
 * @param id - the virtual-model id, folded to lower-case.
 * @returns the VM, or `undefined` when the registry declares none with that id.
 */
export function showVirtualModel(loaded: LoadedRegistry, id: string): VirtualModelShow | undefined {
  const virtualModel = loaded.virtualModels.find(entry => entry.id === id.trim().toLowerCase())
  if (virtualModel === undefined) return undefined
  const models = new Map(loaded.models.map(model => [model.id, model]))
  const entries = entriesOf(virtualModel, models)
  const pairs = entries.flatMap(entry => entry.providers.map(provider => `${provider}/${entry.model}`))
  const maxAttempts = maxAttemptsOf(virtualModel, pairs.length)
  return {
    ok: true,
    path: loaded.path,
    found: loaded.found,
    virtualModel: {
      id: virtualModel.id,
      models: entries.map(entry => entry.model),
      providers: [...new Set(entries.flatMap(entry => entry.providers))],
      strategy: strategyOf(virtualModel),
      disabled: virtualModel.disabled === true,
      maxAttempts: maxAttempts.value,
      maxAttemptsDeclared: maxAttempts.declared,
      entries,
      pairs,
    },
  }
}
