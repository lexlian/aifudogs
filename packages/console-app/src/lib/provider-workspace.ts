/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The provider-onboarding workspace (bead: console provider onboarding).
 *
 * Routing and `/console/providers/<id>` are two routes over one local draft.
 * React route state dies on navigation, so the provider facts and the models
 * imported from discovery live in this tiny external store instead. Nothing
 * here publishes: the operator still presses Publish on Routing.
 *
 * The catalog is a *report*. It seeds the store once; a later refetch never
 * overwrites a field the operator has edited. Only `reset()` (the Reset button
 * on Routing) deliberately restores the reported facts.
 */

import { useSyncExternalStore } from 'react'
import type { CatalogModel, CatalogProvider } from './api.ts'
import type { DraftModel, DraftRegistry } from './registry-draft.ts'

/** A first-class provider record, not one derived from a model target. */
export interface ProviderRecord {
  readonly id: string
  readonly baseUrl: string
  /** A secret-manager reference name — never a secret value. */
  readonly credentialRef: string
  /** The display protocol; the dispatch adapter is OpenAI-compatible today. */
  readonly protocol?: 'openai' | 'anthropic'
  readonly region?: string
}

/** The part of the catalog snapshot the store needs to seed itself. */
export interface ProviderSeedCatalog {
  readonly providers?: readonly CatalogProvider[]
  readonly models?: readonly CatalogModel[]
}

/** One immutable snapshot; every action publishes a new object. */
export interface ProviderWorkspaceState {
  readonly providers: readonly ProviderRecord[]
  readonly importedModels: readonly DraftModel[]
}

const EMPTY: ProviderWorkspaceState = { providers: [], importedModels: [] }

/**
 * The operator-facing family of an endpoint.
 *
 * The registry's wire protocol is `openai` for every provider — Anthropic and
 * local endpoints are reached through the OpenAI-compatible adapter — so this
 * is a display category, not a second publishable protocol value.
 */
export function protocolOf(id: string, reported?: string): 'openai' | 'anthropic' {
  return reported === 'anthropic' || id.toLowerCase().includes('anthropic') ? 'anthropic' : 'openai'
}

/** The label the Providers table shows. */
export function protocolLabel(record: ProviderRecord): string {
  return record.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'
}

let state: ProviderWorkspaceState = EMPTY
const listeners = new Set<() => void>()

function set(next: ProviderWorkspaceState): void {
  state = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): ProviderWorkspaceState {
  return state
}

/** Subscribe Routing and the detail page to the same draft. */
export function useProviderWorkspace(): ProviderWorkspaceState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Seed provider facts from a reported catalog, once per record.
 *
 * Existing records win: a background catalog refetch must not erase an edit.
 * A catalog older than the `providers[]` field still names endpoints in its
 * model targets, so those become empty records that local validation names
 * rather than silently dropping.
 */
export function seed(catalog: ProviderSeedCatalog): void {
  const reported: ProviderRecord[] = []
  for (const provider of catalog.providers ?? []) {
    if (provider.id.trim().length === 0) continue
    reported.push({
      id: provider.id,
      baseUrl: provider.baseUrl ?? '',
      credentialRef: provider.credentialRef ?? '',
      protocol: protocolOf(provider.id, provider.protocol),
      ...(provider.region !== undefined ? { region: provider.region } : {}),
    })
  }
  for (const model of catalog.models ?? []) {
    for (const target of model.targets ?? []) {
      const id = target.provider
      if (id.trim().length === 0) continue
      if (reported.some(provider => provider.id === id)) continue
      reported.push({ id, baseUrl: '', credentialRef: '' })
    }
  }
  const known = new Set(state.providers.map(provider => provider.id))
  const added = reported.filter(provider => !known.has(provider.id))
  if (added.length === 0) return
  set({ ...state, providers: [...state.providers, ...added] })
}

/** Add or replace one provider record — the operator's explicit edit. */
export function upsertProvider(record: ProviderRecord): void {
  const index = state.providers.findIndex(provider => provider.id === record.id)
  if (index < 0) {
    set({ ...state, providers: [...state.providers, record] })
    return
  }
  const current = state.providers[index]!
  if (current.baseUrl === record.baseUrl && current.credentialRef === record.credentialRef
    && current.protocol === record.protocol && current.region === record.region) return
  const providers = [...state.providers]
  providers[index] = record
  set({ ...state, providers })
}

/** Append imported draft models, refusing an id already in the workspace. */
export function addImportedModels(models: readonly DraftModel[]): void {
  const seen = new Set(state.importedModels.map(model => model.id))
  const added = models.filter((model) => {
    if (model.id.trim().length === 0 || seen.has(model.id)) return false
    seen.add(model.id)
    return true
  })
  if (added.length === 0) return
  set({ ...state, importedModels: [...state.importedModels, ...added] })
}

/**
 * Drop one imported model from the workspace.
 *
 * Deleting a model from the Routing draft is not enough for an imported one:
 * the draft is merged with this store on every render, so the copy would come
 * back immediately. The delete removes both homes.
 */
export function removeImportedModel(modelId: string): void {
  if (!state.importedModels.some(model => model.id === modelId)) return
  set({ ...state, importedModels: state.importedModels.filter(model => model.id !== modelId) })
}

/**
 * The providers a publish has to state.
 *
 * A reported provider with no endpoint and no reference (the `mock` provider
 * in a default registry) is not an incomplete provider: it needs no HTTP
 * dispatch, so it is omitted from the payload rather than blocking publish.
 * Once an operator fills either field, or a model target names it, the provider
 * is active and both facts are required — the server validates the same rule.
 */
export function publishableProviders(providers: readonly ProviderRecord[], draft: DraftRegistry): readonly ProviderRecord[] {
  const referenced = new Set(draft.models.flatMap(model => model.targets.map(target => target.provider)))
  return providers.filter(provider => referenced.has(provider.id)
    || provider.baseUrl.trim().length > 0
    || provider.credentialRef.trim().length > 0)
}

/**
 * Join workspace imports into a draft without duplicating an id.
 *
 * Routing and Pricing both publish the *whole* registry, so both need the same
 * set of models: a price publish must not drop a model imported on the detail
 * page any more than a routing publish may drop a price edit.
 */
export function mergeImported(draft: DraftRegistry, imported: readonly DraftModel[]): DraftRegistry {
  const seen = new Set(draft.models.map(model => model.id))
  const extras = imported.filter(model => {
    if (seen.has(model.id)) return false
    seen.add(model.id)
    return true
  })
  return extras.length === 0 ? draft : { models: [...draft.models, ...extras] }
}

/** Clear the draft. Routing calls `seed()` again for the Reset button; tests call it between cases. */
export function reset(): void {
  if (state === EMPTY) return
  set(EMPTY)
}
