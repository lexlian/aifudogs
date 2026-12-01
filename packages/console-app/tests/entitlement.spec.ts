// SPDX-License-Identifier: Apache-2.0
/**
 * The entitlement resolver and the virtual-model impact preview.
 *
 * These mirror the control plane's rules, so the properties asserted here are
 * the ones the dialog and the editor rely on: virtual-model expansion, the live
 * catalogue ceiling, the two separate grants, the operation grant, the two
 * empty-key refusals and the per-virtual-model guard.
 */

import { describe, expect, it } from 'vitest'
import { createTranslate } from '../src/lib/translate.ts'
import {
  ALL_OPERATIONS,
  DIRECT_PAIR_GRANT_NOTE,
  GATEWAY_OPERATIONS,
  VIRTUAL_MODEL_LIVE_NOTE,
  expandAll,
  modelAddresses,
  previewVirtualModelImpact,
  resolveEntitlement,
  virtualModelAlternates,
  virtualModelRefs,
  virtualModelStrategy,
} from '../src/lib/entitlement.ts'
import type { CatalogModel } from '../src/lib/api.ts'
import type { EntitlementVirtualModel } from '../src/lib/entitlement.ts'

const catalog: readonly CatalogModel[] = [
  {
    id: 'gpt-4o',
    capabilities: ['chat'],
    targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }],
  },
  {
    id: 'deepseek-v4-flash',
    capabilities: ['chat'],
    targets: [{ provider: 'volc-ark' }, { provider: 'volc-ark-eu' }],
  },
  {
    id: 'embed-small',
    capabilities: ['embedding'],
    targets: [{ provider: 'openai' }],
  },
]

const virtualModels: readonly EntitlementVirtualModel[] = [
  {
    id: 'v_chat',
    upstreamRouting: { strategy: 'round_robin' },
    models: [
      { model: 'gpt-4o', providers: ['azure-eu', 'azure-us'] },
      { model: 'deepseek-v4-flash' },
    ],
  },
  { id: 'v_embed', models: [{ model: 'embed-small' }] },
]

describe('the entitlement resolver', () => {
  it('expands a virtual model to its pairs, an omitted providers list meaning every target in registry order', () => {
    const effective = resolveEntitlement({ virtualModels: ['v_chat'], operations: ['chat:complete'] }, { virtualModels, models: catalog })
    expect(effective.pairs).toEqual([
      'azure-eu/gpt-4o',
      'azure-us/gpt-4o',
      'volc-ark/deepseek-v4-flash',
      'volc-ark-eu/deepseek-v4-flash',
    ])
    expect(effective.operations).toEqual(['chat:complete'])
    expect(effective.unmigrated).toBe(false)
  })

  it('counts a direct ref only while a virtual model carries its pair', () => {
    const inside = resolveEntitlement(
      { models: ['volc-ark/deepseek-v4-flash'], operations: ['chat:complete'] },
      { virtualModels, models: catalog },
    )
    expect(inside.pairs).toEqual(['volc-ark/deepseek-v4-flash'])

    const outside = resolveEntitlement(
      { models: ['openai/embed-small'], operations: ['chat:complete'] },
      { virtualModels, models: catalog },
    )
    // v_embed pins openai/embed-small, so that one is inside; a pair no
    // virtual model carries is dropped by the ceiling.
    expect(outside.pairs).toEqual(['openai/embed-small'])
    const absent = resolveEntitlement(
      { models: ['azure-eu/gpt-4o'], operations: ['chat:complete'] },
      { virtualModels: [virtualModels[1]!], models: catalog },
    )
    expect(absent.pairs).toEqual([])
    expect(absent.unmigrated).toBe(true)
  })

  it('keeps the two grants separate: a direct pair never grants the virtual-model address', () => {
    const directOnly = resolveEntitlement(
      { models: ['azure-us/gpt-4o'], operations: ['chat:complete'] },
      { virtualModels, models: catalog },
    )
    // The pair is callable, but the VM address is not: holding the reference is
    // the grant.
    expect(directOnly.pairs).toEqual(['azure-us/gpt-4o'])
    expect(directOnly.virtualModels).toEqual([])

    const withRef = resolveEntitlement(
      { models: ['azure-us/gpt-4o'], virtualModels: ['v_chat'], operations: ['chat:complete'] },
      { virtualModels, models: catalog },
    )
    expect(withRef.virtualModels).toEqual(['v_chat'])
  })

  it('reads the legacy `groups` alias only as a fallback', () => {
    expect(virtualModelRefs({ groups: ['grp_chat'] })).toEqual(['grp_chat'])
    expect(virtualModelRefs({ virtualModels: ['v_chat'], groups: ['grp_chat'] })).toEqual(['v_chat'])
    expect(virtualModelRefs({ virtualModels: [] })).toEqual([])

    const legacy = resolveEntitlement({ groups: ['v_chat'], operations: ['chat:complete'] }, { virtualModels, models: catalog })
    expect(legacy.pairs).toHaveLength(4)
    expect(legacy.virtualModels).toEqual(['v_chat'])
  })

  it('never widens the operation grant when a virtual model is added', () => {
    const effective = resolveEntitlement({ virtualModels: ['v_embed'], operations: ['embeddings:create'] }, { virtualModels, models: catalog })
    expect(effective.operations).toEqual(['embeddings:create'])
    expect(effective.operations).not.toContain('chat:complete')
  })

  it('keeps All as the single literal and reports the empty cases', () => {
    const all = resolveEntitlement({ virtualModels: ['v_chat'], operations: [ALL_OPERATIONS] }, { virtualModels, models: catalog })
    expect(all.operations).toEqual([ALL_OPERATIONS])
    expect(all.unmigrated).toBe(false)

    expect(resolveEntitlement({}, { virtualModels, models: catalog }).unmigrated).toBe(true)
    expect(resolveEntitlement({ virtualModels: ['v_chat'] }, { virtualModels, models: catalog }).unmigrated).toBe(true)
    expect(resolveEntitlement({ operations: ['chat:complete'] }, { virtualModels, models: catalog }).unmigrated).toBe(true)
  })

  it('expands All to the model-supported operations and discovery', () => {
    expect(expandAll()).toContain('models:list')
    for (const operation of GATEWAY_OPERATIONS) expect(expandAll()).not.toContain(operation)
  })

  it('offers one address per provider target and never a <virtual_model>/<model> form', () => {
    expect(modelAddresses(catalog)).toContain('azure-eu/gpt-4o')
    expect(modelAddresses(catalog)).toContain('azure-us/gpt-4o')
    expect(modelAddresses(catalog)).not.toContain('gpt-4o')
    expect(modelAddresses(catalog).some(address => address.startsWith('v_chat/'))).toBe(false)

    const alternates = virtualModelAlternates(virtualModels[0]!, catalog)
    expect(alternates).toEqual([
      'azure-eu/gpt-4o',
      'azure-us/gpt-4o',
      'volc-ark/deepseek-v4-flash',
      'volc-ark-eu/deepseek-v4-flash',
    ])
    expect(alternates.some(address => address.startsWith('v_chat/'))).toBe(false)
  })

  it('names an absent strategy as disabled and an unknown one as unknown', () => {
    expect(virtualModelStrategy({ id: 'v_a', models: [] })).toBe('disabled')
    expect(virtualModelStrategy({ id: 'v_a', models: [], upstreamRouting: { strategy: 'round_robin' } })).toBe('round_robin')
    expect(virtualModelStrategy({ id: 'v_a', models: [], upstreamRouting: { strategy: 'least_busy' } })).toBe('unknown')
  })

  it('states the two-grant and live-reference notes', () => {
    const en = createTranslate('en')
    expect(en(DIRECT_PAIR_GRANT_NOTE)).toMatch(/never grants the virtual-model address/)
    expect(en(VIRTUAL_MODEL_LIVE_NOTE)).toMatch(/cannot be emptied/)
  })
})

describe('the virtual-model impact preview', () => {
  const key = {
    keyId: 'key_1',
    models: [],
    virtualModels: ['v_chat'],
    operations: ['chat:complete'],
  }

  it('reports the pairs a key keeps and the operations that survive', () => {
    const next = virtualModels.map(virtualModel => (virtualModel.id === 'v_chat'
      ? { ...virtualModel, models: [{ model: 'gpt-4o', providers: ['azure-us'] }] }
      : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [key], live: virtualModels, next, changed: ['v_chat'], models: catalog })
    expect(preview.referencingKeys).toBe(1)
    expect(preview.rows[0]).toMatchObject({
      keyId: 'key_1',
      pairsBefore: [
        'azure-eu/gpt-4o',
        'azure-us/gpt-4o',
        'volc-ark/deepseek-v4-flash',
        'volc-ark-eu/deepseek-v4-flash',
      ],
      pairsAfter: ['azure-us/gpt-4o'],
      operationsAfter: ['chat:complete'],
    })
    expect(preview.emptyModels).toEqual([])
    expect(preview.emptyOperations).toEqual([])
    expect(preview.emptyVirtualModels).toEqual([])
    expect(preview.emptyVirtualModelOperations).toEqual([])
  })

  it('names a key the edit would newly leave with no model', () => {
    const next = virtualModels.map(virtualModel => (virtualModel.id === 'v_chat' ? { ...virtualModel, models: [] } : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [key], live: virtualModels, next, changed: ['v_chat'], models: catalog })
    expect(preview.emptyModels).toEqual(['key_1'])
    expect(preview.emptyVirtualModels).toEqual(['key_1 · v_chat'])
  })

  it('names a key whose remaining pairs support none of its operations', () => {
    const next = virtualModels.map(virtualModel => (virtualModel.id === 'v_chat' ? { ...virtualModel, models: [{ model: 'embed-small' }] } : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [key], live: virtualModels, next, changed: ['v_chat'], models: catalog })
    expect(preview.emptyModels).toEqual([])
    expect(preview.emptyOperations).toEqual(['key_1'])
    expect(preview.emptyVirtualModelOperations).toEqual(['key_1 · v_chat'])
    expect(preview.rows[0]?.operationsAfter).toEqual([])
  })

  it('refuses to empty a referenced virtual model even when the key keeps another one', () => {
    // The per-VM guard is structural: a key holding v_chat and v_other keeps a
    // non-zero total M, so only the per-VM check catches the emptied v_chat.
    const twoVmKey = { keyId: 'key_2', models: [], virtualModels: ['v_chat', 'v_other'], operations: ['files:read'] }
    const live: readonly EntitlementVirtualModel[] = [
      ...virtualModels,
      { id: 'v_other', models: [{ model: 'embed-small' }] },
    ]
    const next = live.map(virtualModel => (virtualModel.id === 'v_chat' ? { ...virtualModel, models: [] } : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [twoVmKey], live, next, changed: ['v_chat'], models: catalog })
    expect(preview.emptyModels).toEqual([])
    expect(preview.emptyOperations).toEqual([])
    expect(preview.emptyVirtualModels).toEqual(['key_2 · v_chat'])
  })

  it('does not count a direct-pair holder as a referencing key', () => {
    const direct = { keyId: 'key_3', models: ['azure-us/gpt-4o'], virtualModels: [], operations: ['chat:complete'] }
    const next = virtualModels.map(virtualModel => (virtualModel.id === 'v_chat' ? { ...virtualModel, models: [] } : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [direct], live: virtualModels, next, changed: ['v_chat'], models: catalog })
    expect(preview.referencingKeys).toBe(0)
    expect(preview.emptyVirtualModels).toEqual([])
  })

  it('reports a direct ref the catalogue drops, without rewriting the key', () => {
    const direct = { keyId: 'key_4', models: ['volc-ark-eu/deepseek-v4-flash'], virtualModels: ['v_chat'], operations: ['chat:complete'] }
    const next = virtualModels.map(virtualModel => (virtualModel.id === 'v_chat' ? { ...virtualModel, models: [{ model: 'gpt-4o' }] } : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [direct], live: virtualModels, next, changed: ['v_chat'], models: catalog })
    expect(preview.rows[0]?.droppedDirectRefs).toEqual(['volc-ark-eu/deepseek-v4-flash'])
    expect(preview.rows[0]?.pairsAfter).toEqual(['azure-us/gpt-4o', 'azure-eu/gpt-4o'])
  })

  it('does not block a repair because a key was already empty', () => {
    const legacy = { keyId: 'key_legacy', models: [], virtualModels: ['v_chat'], operations: [] }
    // The edit keeps at least one pair, so the key's *pre-existing* absence of
    // an operation is shown in the rows but does not block the repair.
    const next = virtualModels.map(virtualModel => (virtualModel.id === 'v_chat' ? { ...virtualModel, models: [{ model: 'gpt-4o' }] } : virtualModel))
    const preview = previewVirtualModelImpact({ keys: [legacy], live: virtualModels, next, changed: ['v_chat'], models: catalog })
    expect(preview.rows.map(row => row.keyId)).toEqual(['key_legacy'])
    expect(preview.emptyModels).toEqual([])
    expect(preview.emptyOperations).toEqual([])
    expect(preview.emptyVirtualModelOperations).toEqual([])
  })
})
