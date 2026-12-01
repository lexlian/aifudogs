// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  VirtualKeyStore,
  budgetTagList,
  normaliseEntitlementList,
  resolvePrincipal,
  toPrincipal,
} from '@aifudogs/gateway-identity'
import type { KeyHasher, VirtualKeyRecord } from '@aifudogs/gateway-identity'

/**
 * The key entitlement on the identity side.
 *
 * The record owns the four lists; `budgetTagList` is the single reading of the
 * plural field and its deprecated singular alias, so every reader applies one
 * rule; and the chain that admission resolves copies the lists onto the
 * principal without recomputing them. A key stores the **virtual-model ref**,
 * not its pairs: the pairs are expanded from the live registry generation.
 */

/** A cheap deterministic hasher for tests. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

const ENTITLEMENT = {
  models: ['azure-us/gpt-4o'],
  virtualModels: ['v_chat'],
  operations: ['chat:complete', 'models:list'],
  budgetTags: ['bt_prod', 'bt_team_mlops'],
} as const

describe('the entitlement list normaliser', () => {
  it('folds case, trims, de-duplicates, and preserves the All literal', () => {
    expect(normaliseEntitlementList(undefined)).toEqual([])
    expect(normaliseEntitlementList([' V_CHAT ', 'v_chat', ''])).toEqual(['v_chat'])
    expect(normaliseEntitlementList(['CHAT:COMPLETE', 'chat:complete'])).toEqual(['chat:complete'])
    expect(normaliseEntitlementList(['all'])).toEqual(['All'])
    expect(normaliseEntitlementList(['ALL', 'chat:complete'])).toEqual(['All', 'chat:complete'])
  })
})

describe('reading a record’s budget tags', () => {
  it('prefers the plural list, falls back to the legacy alias, and accepts none', () => {
    expect(budgetTagList({ budgetTags: ['bt_prod', 'bt_team_mlops'], budgetTagId: 'bt_prod' }))
      .toEqual(['bt_prod', 'bt_team_mlops'])
    expect(budgetTagList({ budgetTagId: 'bt_prod' })).toEqual(['bt_prod'])
    expect(budgetTagList({ budgetTags: [] })).toEqual([])
    expect(budgetTagList({})).toEqual([])
    // A legacy record that also carries an empty plural list still reads its
    // alias: the projection must not lose the only tag it has.
    expect(budgetTagList({ budgetTags: [], budgetTagId: 'bt_prod' })).toEqual(['bt_prod'])
  })
})

describe('issuing an entitled key', () => {
  it('normalises the lists and writes the singular tag as budgetTags[0]', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({
      name: 'entitled',
      orgId: 'acme',
      models: ['AZURE-US/GPT-4O'],
      virtualModels: ['V_CHAT'],
      operations: ['Chat:Complete'],
      budgetTags: ['bt_prod', 'bt_team_mlops'],
    })
    expect(issued.record.models).toEqual(['azure-us/gpt-4o'])
    expect(issued.record.virtualModels).toEqual(['v_chat'])
    expect(issued.record.groups).toBeUndefined()
    expect(issued.record.operations).toEqual(['chat:complete'])
    expect(issued.record.budgetTags).toEqual(['bt_prod', 'bt_team_mlops'])
    expect(issued.record.budgetTagId).toBe('bt_prod')
  })

  it('accepts `groups` as a one-release write alias and stores `virtualModels`', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'legacy', orgId: 'acme', groups: ['GRP_CHAT'] })
    expect(issued.record.virtualModels).toEqual(['grp_chat'])
    // The alias is a read/write convenience, not a second stored field.
    expect(issued.record.groups).toBeUndefined()
  })

  it('prefers the new list when a caller sends both spellings', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({
      name: 'both',
      orgId: 'acme',
      virtualModels: ['v_chat'],
      groups: ['v_other'],
    })
    expect(issued.record.virtualModels).toEqual(['v_chat'])
  })

  it('turns a legacy budgetTagId into a one-element list and refuses a disagreement', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'legacy', orgId: 'acme', budgetTagId: 'bt_prod' })
    expect(issued.record.budgetTags).toEqual(['bt_prod'])
    expect(issued.record.budgetTagId).toBe('bt_prod')

    await expect(store.issue({
      name: 'conflict',
      orgId: 'acme',
      budgetTags: ['bt_prod'],
      budgetTagId: 'bt_team_mlops',
    })).rejects.toThrow(/budgetTagId is "bt_team_mlops"/)
  })
})

describe('the principal chain', () => {
  it('carries a verified key’s four entitlement lists unchanged', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'entitled', orgId: 'acme', ...ENTITLEMENT })
    const resolution = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      { keys: store, tree: { orgId: 'acme' } },
    )
    expect(resolution).toBeDefined()
    const chain = resolution!.chain
    expect(chain.models).toEqual(ENTITLEMENT.models)
    expect(chain.virtualModels).toEqual(ENTITLEMENT.virtualModels)
    expect(chain.operations).toEqual(ENTITLEMENT.operations)
    expect(chain.budgetTags).toEqual(ENTITLEMENT.budgetTags)
    expect(chain.budgetTagId).toBe('bt_prod')
    // The projection onto the canonical principal copies them, not just the chain.
    expect(toPrincipal(chain)).toMatchObject({
      models: ENTITLEMENT.models,
      virtualModels: ENTITLEMENT.virtualModels,
      operations: ENTITLEMENT.operations,
      budgetTags: ENTITLEMENT.budgetTags,
      budgetTagId: 'bt_prod',
    })
  })

  it('omits the fields a key does not declare rather than inventing empty lists', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'plain', orgId: 'acme' })
    const resolution = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      { keys: store, tree: { orgId: 'acme' } },
    )
    const principal = toPrincipal(resolution!.chain)
    const record: VirtualKeyRecord = issued.record
    expect(record.models).toBeUndefined()
    expect(record.virtualModels).toBeUndefined()
    expect(principal.models).toBeUndefined()
    expect(principal.virtualModels).toBeUndefined()
    expect(principal.groups).toBeUndefined()
    expect(principal.operations).toBeUndefined()
    expect(principal.budgetTags).toBeUndefined()
  })
})
