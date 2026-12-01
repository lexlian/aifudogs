// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  ControlKeyService,
  ControlPlaneStore,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type {
  EntitlementCatalogue,
  IssueControlKeyInput,
  TenantScope,
} from '@aifudogs/gateway-control'
import type { KeyHasher } from '@aifudogs/gateway-identity'

/**
 * The key entitlement record, its validation, and its projection.
 *
 * The catalogue is the reviewed artefact: a direct ref is only legal when its
 * pair appears in a group, every group exists and is non-empty, and the union
 * must still reach one model and one operation. The `key_entitlement` rows are
 * what the delete guards and the blast-radius count will read, so they are
 * replaced with the payload, never written beside it.
 */

const scope: TenantScope = { orgId: 'acme' }

/** A cheap deterministic hasher for tests. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

/** The registry facts the composition root would inject. */
const CATALOGUE: EntitlementCatalogue = {
  virtualModels: [
    {
      id: 'grp_chat',
      models: [
        { model: 'gpt-4o', providers: ['azure-us', 'azure-eu'] },
        { model: 'deepseek-v4-flash', providers: ['volc-ark'] },
      ],
    },
    {
      id: 'grp_coding',
      models: [{ model: 'gpt-4o', providers: ['openai'] }],
    },
    { id: 'grp_empty', models: [] },
  ],
  models: [
    {
      id: 'gpt-4o',
      // `azure-jp` is served but no virtual model declares it, so a direct ref
      // to it is outside the catalogue ceiling.
      targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }, { provider: 'openai' }, { provider: 'azure-jp' }],
      capabilities: ['chat'],
    },
    { id: 'deepseek-v4-flash', targets: [{ provider: 'volc-ark' }], capabilities: ['chat'] },
  ],
}

/** A service over a fresh in-memory database with the fixture catalogue. */
async function build(options: {
  readonly catalogue?: EntitlementCatalogue
  readonly isOperation?: (name: string) => boolean
} = {}): Promise<{ readonly store: ControlPlaneStore; readonly keys: ControlKeyService }> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  await store.createBudgetTag(scope, { id: 'bt_prod', name: 'Production' })
  await store.createBudgetTag(scope, { id: 'bt_team_mlops', name: 'Team MLOps' })
  const keys = new ControlKeyService(store, {
    hasher,
    ...(options.catalogue !== undefined ? { entitlements: options.catalogue } : {}),
    ...(options.isOperation !== undefined ? { isOperation: options.isOperation } : {}),
  })
  return { store, keys }
}

/** A legal issue input, with per-test overrides. */
function facts(overrides: Partial<IssueControlKeyInput> = {}): IssueControlKeyInput {
  return {
    name: 'ci',
    models: ['azure-us/gpt-4o'],
    operations: ['chat:complete'],
    ...overrides,
  }
}

describe('the key entitlement record (§3.1)', () => {
  it('issues, normalises, and reads back the four lists', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({
      models: ['AZURE-US/GPT-4O', 'azure-us/gpt-4o'],
      virtualModels: ['GRP_CHAT'],
      operations: ['CHAT:COMPLETE', 'models:list'],
      budgetTags: ['bt_prod', 'bt_team_mlops'],
    }))
    expect(issued.record.models).toEqual(['azure-us/gpt-4o'])
    expect(issued.record.virtualModels).toEqual(['grp_chat'])
    expect(issued.record.operations).toEqual(['chat:complete', 'models:list'])
    expect(issued.record.budgetTags).toEqual(['bt_prod', 'bt_team_mlops'])
    // The singular field stays a first-tag alias.
    expect(issued.record.budgetTagId).toBe('bt_prod')

    expect(await store.entitlementsOf(scope, issued.record.id)).toEqual({
      models: ['azure-us/gpt-4o'],
      virtualModels: ['grp_chat'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: ['bt_prod', 'bt_team_mlops'],
    })
  })

  it('stores a legacy singular tag as a one-element budgetTags list', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ budgetTagId: 'bt_prod' }))
    expect(issued.record.budgetTags).toEqual(['bt_prod'])
    expect(issued.record.budgetTagId).toBe('bt_prod')
  })

  it('keeps a record with no budget tag valid', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts())
    expect(issued.record.budgetTags).toBeUndefined()
    expect(issued.record.budgetTagId).toBeUndefined()
    expect((await store.entitlementsOf(scope, issued.record.id))?.budgetTags).toEqual([])
  })
})

describe('the key_entitlement projection (§6.2)', () => {
  it('writes the rows with the key and answers reference queries', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({
      virtualModels: ['grp_chat'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: ['bt_prod'],
    }))
    expect(await store.keysReferencingValue(scope, 'virtual_model', 'grp_chat')).toEqual([issued.record.id])
    expect(await store.keysReferencingValue(scope, 'budget_tag', 'bt_prod')).toEqual([issued.record.id])
    expect(await store.keysReferencingValue(scope, 'model', 'azure-us/gpt-4o')).toEqual([issued.record.id])
    expect(await store.keysReferencingValue(scope, 'operation', 'models:list')).toEqual([issued.record.id])
    expect(await store.entitlementValues(scope, 'virtual_model')).toEqual(['grp_chat'])
    // The two tags are distinct rows; a key with an unlisted value is not found.
    expect(await store.keysReferencingValue(scope, 'budget_tag', 'bt_team_mlops')).toEqual([])
  })

  it('replaces the rows on update instead of accumulating them', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ virtualModels: ['grp_chat'], budgetTags: ['bt_prod'] }))
    await keys.update(scope, issued.record.id, { virtualModels: null, budgetTags: null })
    expect(await store.keysReferencingValue(scope, 'virtual_model', 'grp_chat')).toEqual([])
    expect(await store.keysReferencingValue(scope, 'budget_tag', 'bt_prod')).toEqual([])
    expect((await store.entitlementsOf(scope, issued.record.id))?.virtualModels).toEqual([])
  })

  it('projects a legacy payload that carries only the singular tag', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ budgetTags: ['bt_prod', 'bt_team_mlops'] }))
    const record = (await store.getKeyRecord(scope, issued.record.id))!
    const { budgetTags: _tags, ...legacy } = record
    await store.saveKeyRecord(scope, legacy)
    expect(await store.keysReferencingValue(scope, 'budget_tag', 'bt_prod')).toEqual([issued.record.id])
    expect(await store.keysReferencingValue(scope, 'budget_tag', 'bt_team_mlops')).toEqual([])
    expect((await store.entitlementsOf(scope, issued.record.id))?.budgetTags).toEqual(['bt_prod'])
  })
})

describe('entitlement validation on issue', () => {
  it('refuses a ref that is not exactly <provider>/<model>', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    for (const ref of ['gpt-4o', 'azure-us/gpt-4o/extra', 'azure-us/']) {
      await expect(keys.issue(scope, facts({ models: [ref] })))
        .rejects.toThrow('is not a "<provider>/<model>" address')
    }
  })

  it('refuses an unknown model, an unserved provider, and a pair outside the catalogue', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({ models: ['azure-us/ghost'] })))
      .rejects.toThrow('the model "ghost" does not exist')
    await expect(keys.issue(scope, facts({ models: ['aws/gpt-4o'] })))
      .rejects.toThrow('the provider "aws" does not serve the model "gpt-4o"')
    await expect(keys.issue(scope, facts({ models: ['azure-jp/gpt-4o'] })))
      .rejects.toThrow('the model ref "azure-jp/gpt-4o" is not declared by any virtual model')
  })

  it('refuses an unknown or empty virtual model', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({ models: [], virtualModels: ['grp_missing'] })))
      .rejects.toThrow('the virtual model "grp_missing" does not exist')
    await expect(keys.issue(scope, facts({ models: [], virtualModels: ['grp_empty'] })))
      .rejects.toThrow('the virtual model "grp_empty" has no models')
  })

  it('accepts the deprecated groups alias and stores virtualModels only (v3 §3.1)', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ models: [], groups: ['grp_chat'] }))
    expect(issued.record.virtualModels).toEqual(['grp_chat'])
    expect(issued.record.groups).toBeUndefined()
    expect(await store.keysReferencingValue(scope, 'virtual_model', 'grp_chat')).toEqual([issued.record.id])
  })

  it('refuses two disagreeing spellings of the same list', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({ virtualModels: ['grp_chat'], groups: ['grp_coding'] })))
      .rejects.toThrow('they disagree')
  })

  it('refuses a pair-scoped operation no reachable model supports (Q26)', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({
      models: ['azure-us/gpt-4o'],
      operations: ['embeddings:create'],
    }))).rejects.toThrow('a key must grant at least one operation a reachable model can perform')
  })

  it('treats a key-scoped-only grant as vacuous for the operation guard (Q26)', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({
      models: ['azure-us/gpt-4o'],
      operations: ['models:list'],
    }))
    expect(issued.record.operations).toEqual(['models:list'])
  })

  it('refuses a key that resolves to no model or grants no operation (Q6, Q26)', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({ models: [], virtualModels: [] })))
      .rejects.toThrow('a key must resolve to at least one model')
    await expect(keys.issue(scope, facts({ operations: [] })))
      .rejects.toThrow('a key must grant at least one operation')
  })

  it('refuses All beside an operation it implies, and an unknown operation', async () => {
    const mixed = await build({ catalogue: CATALOGUE })
    await expect(mixed.keys.issue(scope, facts({ operations: ['All', 'chat:complete'] })))
      .rejects.toThrow('the operation "All" already covers "chat:complete"')
    const known = await build({
      catalogue: CATALOGUE,
      isOperation: name => name === 'chat:complete',
    })
    await expect(known.keys.issue(scope, facts({ operations: ['ghost:do'] })))
      .rejects.toThrow('"ghost:do" is not a known operation')
  })

  it('accepts All beside a gateway-owned operation it does not imply', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ operations: ['All', 'files:read'] }))
    expect(issued.record.operations).toEqual(['All', 'files:read'])
  })

  it('refuses All beside discovery, because All now implies it', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({ operations: ['All', 'models:list'] })))
      .rejects.toThrow('the operation "All" already covers "models:list"')
  })

  it('accepts All alone', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ operations: ['all'] }))
    expect(issued.record.operations).toEqual(['All'])
  })

  it('refuses an unknown budget tag and two disagreeing tag forms', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    await expect(keys.issue(scope, facts({ budgetTags: ['bt_ghost'] })))
      .rejects.toThrow('the budget tag "bt_ghost" does not exist')
    await expect(keys.issue(scope, facts({ budgetTags: ['bt_prod'], budgetTagId: 'bt_team_mlops' })))
      .rejects.toThrow('agree')
  })
})

describe('the Q22/Q26 update guards', () => {
  it('refuses an update that would empty the model set', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ virtualModels: ['grp_chat'] }))
    await expect(keys.update(scope, issued.record.id, { models: null, virtualModels: null }))
      .rejects.toThrow('a key must resolve to at least one model')
  })

  it('refuses an update that would empty the operation set', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts())
    await expect(keys.update(scope, issued.record.id, { operations: null }))
      .rejects.toThrow('a key must grant at least one operation')
  })

  it('keeps a legacy key with an empty entitlement renameable', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts())
    const record = (await store.getKeyRecord(scope, issued.record.id))!
    const { models: _m, virtualModels: _g, operations: _o, ...legacy } = record
    await store.saveKeyRecord(scope, legacy)
    const renamed = await keys.update(scope, issued.record.id, { name: 'legacy-renamed' })
    expect(renamed?.name).toBe('legacy-renamed')
    expect(renamed?.models).toBeUndefined()
    expect(renamed?.operations).toBeUndefined()
  })

  it('allows clearing one axis while the other still covers a model', async () => {
    const { keys } = await build({ catalogue: CATALOGUE })
    const issued = await keys.issue(scope, facts({ virtualModels: ['grp_chat'] }))
    const updated = await keys.update(scope, issued.record.id, { models: null })
    expect(updated?.models).toBeUndefined()
    expect(updated?.virtualModels).toEqual(['grp_chat'])
  })
})

describe('the unit default budget tag at issuance (D83)', () => {
  /** A department and a team, the team nominating a default tag. */
  async function unitWithDefault(
    store: ControlPlaneStore,
    defaultBudgetTagId: string,
  ): Promise<{ readonly id: string; readonly path: string }> {
    const department = await store.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    const team = await store.createOrgUnit({ orgId: 'acme' }, {
      parentId: department.id,
      kind: 'team',
      name: 'Platform',
      defaultBudgetTagId,
    })
    return { id: team.id, path: team.path }
  }

  it('applies the default only when the key names no tag', async () => {
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const unit = await unitWithDefault(store, 'bt_prod')

    const inherited = await keys.issue(scope, facts({ orgUnitId: unit.id, path: unit.path }))
    expect(inherited.record.budgetTags).toEqual(['bt_prod'])

    // An explicit list **replaces** the default rather than adding to it.
    const explicit = await keys.issue(scope, facts({
      orgUnitId: unit.id,
      path: unit.path,
      budgetTags: ['bt_team_mlops'],
    }))
    expect(explicit.record.budgetTags).toEqual(['bt_team_mlops'])
  })

  it('does not re-apply the default when an update clears the tags', async () => {
    // The default is an issuance convenience; the key owns its tags from then
    // on. Clearing them is an explicit "no tag", not a reset to the unit's.
    const { store, keys } = await build({ catalogue: CATALOGUE })
    const unit = await unitWithDefault(store, 'bt_prod')
    const issued = await keys.issue(scope, facts({ orgUnitId: unit.id, path: unit.path }))
    expect(issued.record.budgetTags).toEqual(['bt_prod'])

    const cleared = await keys.update(scope, issued.record.id, { budgetTags: null })
    expect(cleared?.budgetTags).toBeUndefined()
    expect(cleared?.budgetTagId).toBeUndefined()
  })

  it('refuses a default that names a tag the tenant does not have', async () => {
    const { store } = await build({ catalogue: CATALOGUE })
    await store.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await expect(store.createOrgUnit({ orgId: 'acme' }, {
      parentId: 'eng',
      kind: 'team',
      name: 'Platform',
      defaultBudgetTagId: 'no-such-tag',
    })).rejects.toThrow(/no budget tag/)
  })
})
