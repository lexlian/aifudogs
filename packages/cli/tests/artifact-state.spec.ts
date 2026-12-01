// SPDX-License-Identifier: Apache-2.0
/**
 * Artifact publication state: `active` only when the active signed bundle
 * carries the artifact byte for byte, `drafted` otherwise.
 */

import { describe, expect, it } from 'vitest'
import { createArtifactStateProvider } from '../src/artifact-state.ts'
import type { ArtifactStateSources } from '../src/artifact-state.ts'

type SectionKey = 'accessPolicy' | 'budget' | 'modelRegistry' | 'priceCatalog'
type Sections = Partial<Record<SectionKey, { readonly status: string; readonly document?: unknown }>>

function provider(sections: Sections, sources: Omit<ArtifactStateSources, 'active'>): ReturnType<typeof createArtifactStateProvider> {
  return createArtifactStateProvider({
    active: { effectiveSection: async (key: SectionKey) => sections[key] },
    ...sources,
  })
}

const liveKey = { id: 'k1', name: 'one', disabled: false }
const changedKey = { ...liveKey, name: 'renamed' }
const liveBudget = {
  tags: [{ id: 't1', name: 'team' }],
  limits: [{ id: 'l1', hardMicros: 1 }],
  rateLimits: [{ id: 'r1', rpm: 10 }],
  exceptions: [{ id: 'e1', extraMicros: 5 }],
}
const liveRegistry = {
  providers: [{ id: 'openai', baseUrl: 'https://api.openai.com/v1' }],
  models: [{ id: 'gpt-4o', capabilities: ['chat'] }],
  virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
}
const liveCatalog = { rateCard: { skus: { 'openai:gpt-4o:-:-:text': { inputPer1M: 1 } } } }

function sources(overrides: Partial<Omit<ArtifactStateSources, 'active'>> = {}): Omit<ArtifactStateSources, 'active'> {
  return {
    keys: async () => [liveKey],
    budget: async () => liveBudget,
    registry: () => liveRegistry,
    catalog: async () => liveCatalog,
    ...overrides,
  }
}

describe('artifact publication state', () => {
  it('marks a key active only when the active access policy carries the same content', async () => {
    const active = provider({ accessPolicy: { status: 'present', document: { keys: [liveKey] } } }, sources())
    expect((await active.keys()).get('k1')).toBe('active')

    const changed = provider({ accessPolicy: { status: 'present', document: { keys: [liveKey] } } }, sources({ keys: async () => [changedKey] }))
    expect((await changed.keys()).get('k1')).toBe('drafted')

    const added = provider({ accessPolicy: { status: 'present', document: { keys: [] } } }, sources())
    expect((await added.keys()).get('k1')).toBe('drafted')
  })

  it('keeps every key drafted without an active bundle or section', async () => {
    const none = provider({}, sources())
    expect((await none.keys()).get('k1')).toBe('drafted')
    const absent = provider({ accessPolicy: { status: 'absent' } }, sources())
    expect((await absent.keys()).get('k1')).toBe('drafted')
  })

  it('keys each budget family by its own store id', async () => {
    const active = provider({
      budget: {
        status: 'present',
        document: {
          tags: liveBudget.tags,
          limits: [{ id: 'l1', hardMicros: 2 }],
          rateLimits: liveBudget.rateLimits,
          exceptions: [],
        },
      },
    }, sources())
    const states = await active.budget()
    expect(states.tags.get('t1')).toBe('active')
    expect(states.limits.get('l1')).toBe('drafted')
    expect(states.rateLimits.get('r1')).toBe('active')
    expect(states.exceptions.get('e1')).toBe('drafted')
  })

  it('keys registry providers, models and virtual models by id', async () => {
    const active = provider({
      modelRegistry: {
        status: 'present',
        document: {
          generation: 3,
          providers: liveRegistry.providers,
          models: [{ id: 'gpt-4o', capabilities: ['vision'] }],
          virtualModels: liveRegistry.virtualModels,
        },
      },
    }, sources())
    const states = await active.registry()
    expect(states.providers.get('openai')).toBe('active')
    expect(states.models.get('gpt-4o')).toBe('drafted')
    expect(states.virtualModels.get('v_chat')).toBe('active')
  })

  it('marks a price SKU drafted when the active card carries a different rate', async () => {
    const sku = 'openai:gpt-4o:-:-:text'
    const active = provider({
      priceCatalog: { status: 'present', document: { skus: { [sku]: { inputPer1M: 2 } } } },
    }, sources())
    expect((await active.priceCatalog()).get(sku)).toBe('drafted')

    const same = provider({
      priceCatalog: { status: 'present', document: { skus: { [sku]: { inputPer1M: 1 } } } },
    }, sources())
    expect((await same.priceCatalog()).get(sku)).toBe('active')
  })
})
