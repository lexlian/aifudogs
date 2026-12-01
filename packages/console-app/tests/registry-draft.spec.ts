// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { CatalogModel } from '../src/lib/api.ts'
import {
  addModel,
  draftFromCatalog,
  draftFromRegistryDocument,
  draftFromStored,
  draftProviders,
  emitRegistryYaml,
  groupDraft,
  setTargetHealth,
  setTargetRegion,
  setTargetWeight,
  validateDraft,
} from '../src/lib/registry-draft.ts'

/**
 * The Routing screen's draft registry.
 *
 * The screen's honesty lives in this module: a draft is a copy, validation is
 * the registry's own rule set, and the download says it is not published.
 */

/** Two reported models, one with a second target. */
const catalog: readonly CatalogModel[] = [
  {
    id: 'gpt-4o',
    canonicalId: 'openai/gpt-4o',
    capabilities: ['chat', 'vision'],
    tiers: ['balanced'],
    targets: [
      { provider: 'openai', model: 'gpt-4o-2024-08-06', weight: 2, region: 'us-east-1', health: { state: 'healthy' } },
      { provider: 'azure', weight: 1 },
    ],
  },
  {
    id: 'mystery',
    capabilities: ['chat', 'telepathy'],
    targets: [{ provider: 'omlx' }],
  },
]

describe('seeding a draft from the catalog', () => {
  it('copies the catalog, keeping every target and the weight default', () => {
    const draft = draftFromCatalog(catalog)
    expect(draft.models.map(model => model.id)).toEqual(['gpt-4o', 'mystery'])
    expect(draft.models[0]?.targets).toHaveLength(2)
    expect(draft.models[0]?.targets[0]?.health).toBe('healthy')
    // A target with no weight routes at 1; the draft states the registry default.
    expect(draft.models[1]?.targets[0]?.weight).toBe(1)
  })

  it('does not carry an unknown capability string through', () => {
    const draft = draftFromCatalog(catalog)
    expect(draft.models[1]?.capabilities).toEqual(['chat'])
  })

  it('lists the providers the targets name once, in order', () => {
    expect(draftProviders(draftFromCatalog(catalog))).toEqual(['openai', 'azure', 'omlx'])
  })

  it('carries the model’s L0 cache block through the draft and the YAML', () => {
    // A console publish must not silently drop a registry field it does not
    // edit: the block reaches the draft and the emitted file unchanged.
    const withCache: readonly CatalogModel[] = [{
      id: 'local-chat',
      capabilities: ['chat'],
      cache: { minPrefixTokens: 256, increment: 64, style: 'openai' },
      targets: [{ provider: 'omlx' }],
    }]
    const draft = draftFromCatalog(withCache)
    expect(draft.models[0]?.cache).toEqual({ minPrefixTokens: 256, increment: 64, style: 'openai' })
    const yaml = emitRegistryYaml(draft)
    expect(yaml).toContain('    cache:\n      minPrefixTokens: 256\n      increment: 64\n      style: openai')
  })

  it('refuses a cache block the registry would reject', () => {
    const draft = draftFromCatalog([{
      id: 'local-chat',
      capabilities: ['chat'],
      cache: { minPrefixTokens: -1, increment: 0 },
      targets: [{ provider: 'omlx' }],
    }])
    const fields = validateDraft(draft).map(problem => problem.field)
    expect(fields).toContain('cache.minPrefixTokens')
    expect(fields).toContain('cache.increment')
  })
})

describe('editing a target', () => {
  it('changes weight immutably', () => {
    const draft = draftFromCatalog(catalog)
    const next = setTargetWeight(draft, 'gpt-4o', 0, 5)
    expect(next.models[0]?.targets[0]?.weight).toBe(5)
    expect(draft.models[0]?.targets[0]?.weight).toBe(2)
  })

  it('sets, keeps, and clears a region', () => {
    const draft = draftFromCatalog(catalog)
    const typed = setTargetRegion(draft, 'gpt-4o', 1, 'eu west')
    expect(typed.models[0]?.targets[1]?.region).toBe('eu west')
    const cleared = setTargetRegion(typed, 'gpt-4o', 1, '   ')
    expect(cleared.models[0]?.targets[1]).not.toHaveProperty('region')
  })

  it('sets and clears a health state', () => {
    const draft = draftFromCatalog(catalog)
    const degraded = setTargetHealth(draft, 'gpt-4o', 1, 'degraded')
    expect(degraded.models[0]?.targets[1]?.health).toBe('degraded')
    const cleared = setTargetHealth(degraded, 'gpt-4o', 1, undefined)
    expect(cleared.models[0]?.targets[1]).not.toHaveProperty('health')
  })
})

describe('adding a model', () => {
  const added = { id: 'local-chat', capabilities: ['chat'] as const, tiers: [], targets: [{ provider: 'omlx', weight: 1 }] }

  it('appends a new model', () => {
    const draft = addModel(draftFromCatalog(catalog), added)
    expect(draft.models.map(model => model.id)).toContain('local-chat')
  })

  it('refuses a duplicate id rather than shadowing the reported model', () => {
    const draft = addModel(draftFromCatalog(catalog), added)
    const again = addModel(draft, { ...added, capabilities: ['chat'], targets: [{ provider: 'other', weight: 1 }] })
    expect(again.models.filter(model => model.id === 'local-chat')).toHaveLength(1)
    expect(again.models.find(model => model.id === 'local-chat')?.targets[0]?.provider).toBe('omlx')
  })
})

describe('validation', () => {
  it('accepts a draft copied from a valid catalog', () => {
    expect(validateDraft(draftFromCatalog(catalog))).toEqual([])
  })

  it('refuses a model with no capability instead of defaulting one', () => {
    const problems = validateDraft({ models: [{ id: 'silent', capabilities: [], tiers: [], targets: [{ provider: 'omlx', weight: 1 }] }] })
    expect(problems).toHaveLength(1)
    expect(problems[0]?.field).toBe('capabilities')
    expect(problems[0]?.reason).toContain('never guessed')
  })

  it('flags a duplicate id, a missing provider and a negative weight', () => {
    const problems = validateDraft({
      models: [
        { id: 'm', capabilities: ['chat'], tiers: [], targets: [{ provider: '', weight: 1 }] },
        { id: 'm', capabilities: ['chat'], tiers: [], targets: [{ provider: 'omlx', weight: -1 }] },
      ],
    })
    expect(problems.map(problem => problem.field)).toEqual(['targets[0].provider', 'id', 'targets[0].weight'])
  })

  it('flags an empty canonicalId', () => {
    const problems = validateDraft({ models: [{ id: 'm', canonicalId: ' ', capabilities: ['chat'], tiers: [], targets: [{ provider: 'omlx', weight: 1 }] }] })
    expect(problems[0]?.field).toBe('canonicalId')
  })
})

describe('the downloaded registry.yaml', () => {
  it('is a portable copy and stubs providers with a TODO', () => {
    const yaml = emitRegistryYaml(draftFromCatalog(catalog))
    expect(yaml).toContain('this file is a portable copy')
    expect(yaml).toContain('providers:')
    expect(yaml).toContain('  - id: openai')
    expect(yaml).toContain('    # baseUrl:')
    expect(yaml).toContain('    # credentialRef:')
  })

  it('emits one entry per model, grouped by canonicalId, with explicit capabilities', () => {
    const yaml = emitRegistryYaml(draftFromCatalog(catalog))
    expect(yaml).toMatch(/^ {2}# ── openai\/gpt-4o ──$/m)
    expect(yaml).toMatch(/^ {2}- id: gpt-4o$/m)
    expect(yaml).toMatch(/^ {2}# ── no canonicalId — declare one \(D71\) ──$/m)
    expect(yaml).toMatch(/^ {6}- chat$/m)
    expect(yaml).toMatch(/^ {6}- vision$/m)
    expect(yaml).toContain('      - provider: azure\n        weight: 1')
    expect(yaml.endsWith('\n')).toBe(true)
  })

  it('emits an edited region and health, and never an empty region line', () => {
    let draft = draftFromCatalog(catalog)
    draft = setTargetRegion(draft, 'mystery', 0, 'eu-central-1')
    draft = setTargetHealth(draft, 'mystery', 0, 'degraded')
    const yaml = emitRegistryYaml(draft)
    expect(yaml).toContain('        region: eu-central-1')
    expect(yaml).toContain('        health:\n          state: degraded')
    expect(yaml).not.toMatch(/region: *$/m)
  })

  it('groups in first-appearance order without merging', () => {
    const groups = groupDraft(draftFromCatalog(catalog))
    expect(groups.map(group => group.canonicalId)).toEqual(['openai/gpt-4o', undefined])
    expect(groups.flatMap(group => group.models).map(model => model.id)).toEqual(['gpt-4o', 'mystery'])
  })
})

/**
 * A whole-registry publish must not erase fields the screen does not
 * edit. The draft is the seam — whichever read seeded it, every descriptor
 * field reaches both the publish payload and the emitted YAML.
 */
describe('descriptor round-trip fidelity', () => {
  const descriptor = {
    cache: { minPrefixTokens: 256, increment: 64, style: 'openai' },
    tenants: ['acme', 'beta'],
    availableFrom: '2026-01-01T00:00:00Z',
    availableUntil: '2026-12-31T00:00:00Z',
  } as const

  it('carries every field from the catalog through the draft and the YAML', () => {
    const draft = draftFromCatalog([{
      id: 'local-chat',
      capabilities: ['chat'],
      tiers: ['balanced'],
      ...descriptor,
      targets: [{ provider: 'omlx', snapshot: 'snap-1', region: 'us-east-1', weight: 2 }],
    }])
    expect(draft.models[0]).toMatchObject({
      ...descriptor,
      targets: [expect.objectContaining({ snapshot: 'snap-1', region: 'us-east-1', weight: 2 })],
    })
    const yaml = emitRegistryYaml(draft)
    expect(yaml).toContain('    cache:\n      minPrefixTokens: 256\n      increment: 64\n      style: openai')
    expect(yaml).toContain('    tenants:\n      - acme\n      - beta')
    expect(yaml).toContain('    availableFrom: "2026-01-01T00:00:00Z"')
    expect(yaml).toContain('    availableUntil: "2026-12-31T00:00:00Z"')
    expect(yaml).toContain('        snapshot: snap-1')
    expect(yaml).toContain('        region: us-east-1')
  })

  it('reloads the active generation with its tenancy, cache and snapshot intact', () => {
    const draft = draftFromRegistryDocument({
      generation: 4,
      models: [{
        id: 'gpt-4o',
        capabilities: ['chat'],
        tiers: ['balanced'],
        ...descriptor,
        targets: [{ provider: 'openai', snapshot: 'snap-4', region: 'eu-west-1', weight: 1 }],
      }],
    }, [{ id: 'gpt-4o', pricing: { unit: 'per1m', input: 2, output: 10 } }])
    expect(draft.models[0]).toMatchObject({
      ...descriptor,
      pricing: { unit: 'per1m', input: 2, output: 10 },
      targets: [expect.objectContaining({ snapshot: 'snap-4', region: 'eu-west-1' })],
    })
    expect(emitRegistryYaml(draft)).toContain('        snapshot: snap-4')
  })

  it('reads the same fields back from a stored publish', () => {
    const draft = draftFromStored([{
      id: 'gpt-4o',
      capabilities: ['chat'],
      tiers: ['balanced'],
      ...descriptor,
      targets: [{ provider: 'openai', snapshot: 'snap-4', weight: 1 }],
    }])
    expect(draft.models[0]).toMatchObject({
      ...descriptor,
      targets: [expect.objectContaining({ snapshot: 'snap-4' })],
    })
  })
})
