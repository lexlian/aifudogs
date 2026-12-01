// SPDX-License-Identifier: Apache-2.0
/**
 * The one key-entitlement expansion (v3 entitlements §3.1, §3.2, Q10).
 *
 * The effective model set — the direct refs the catalogue still carries, plus
 * the virtual models expanded from the current generation — was written three
 * times: in the key service's validation, in the migration and in the
 * virtual-model impact. This file drives all three paths from **one fixture**
 * and asserts they read the same key the same way, so a preview, a validation
 * and a migration cannot come to disagree about the same record.
 *
 * The properties proved here:
 *
 * - a virtual model expands to its admin-ordered pairs — the entry's
 *   providers, or every target of the model when the entry omits `providers`;
 * - a direct ref the catalogue no longer carries is **dropped** and reported,
 *   never silently counted;
 * - `All` expands through the policy package, and a VM edit never widens a
 *   key's grant (§3.3, decided 2026-11-14);
 * - a key-scoped operation (`models:list`, `files:*`, `batches:*`) survives an
 *   empty pair set, while the zero-model guard does not;
 * - a pair-scoped operation no remaining model supports is not an operation
 *   the key can still perform.
 */

import { describe, expect, it } from 'vitest'
import {
  ControlKeyService,
  ControlPlaneStore,
  SqliteAdminAudit,
  SqliteDatabase,
  capabilityFilter,
  capabilityModels,
  catalogueFacts,
  effectiveEntitlement,
  effectiveOperations,
  migrateKeyEntitlements,
  operationCoverage,
  virtualModelConsequences,
  virtualModelImpact,
  virtualModelPairs,
} from '@aifudogs/gateway-control'
import type {
  EntitlementCatalogue,
  TenantScope,
  VirtualModelCataloguePort,
  VirtualModelImpactInput,
  VirtualModelImpactKeyRecord,
} from '@aifudogs/gateway-control'
import type { KeyHasher, VirtualKeyRecord } from '@aifudogs/gateway-identity'

const scope: TenantScope = { orgId: 'acme' }
const NOW = '2026-11-15T00:00:00.000Z'

/** A cheap deterministic hasher for tests. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

/**
 * The registry facts the composition root injects.
 *
 * `grp_chat` names its providers in admin order, `grp_embed` omits them and so
 * takes every target of `embed-1`. `azure-jp` serves `gpt-4o` but no virtual
 * model declares it, so `azure-jp/gpt-4o` is outside the catalogue ceiling
 *  and is the direct ref the ceiling drops.
 */
const CATALOGUE: EntitlementCatalogue = {
  virtualModels: [
    { id: 'grp_chat', models: [{ model: 'gpt-4o', providers: ['azure-us', 'azure-eu'] }] },
    { id: 'grp_embed', models: [{ model: 'embed-1' }] },
  ],
  models: [
    { id: 'gpt-4o', targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }, { provider: 'azure-jp' }] },
    { id: 'embed-1', targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }] },
  ],
}

/** The same catalogue as the virtual-model routes read it, with the capabilities. */
const VM_CATALOGUE: VirtualModelCataloguePort = {
  virtualModels: (CATALOGUE.virtualModels ?? []).map(virtualModel => ({
    id: virtualModel.id,
    models: virtualModel.models.map(entry => ({
      model: entry.model,
      ...(entry.providers === undefined ? {} : { providers: entry.providers }),
    })),
  })),
  models: CATALOGUE.models.map(model => ({
    id: model.id,
    targets: model.targets,
    capabilities: model.id === 'gpt-4o' ? ['chat'] : ['embedding'],
  })),
}

/**
 * The previous generation: it still carried `grp_jp`, the last virtual model
 * that declared `azure-jp/gpt-4o`. The edit that removes it is what drops a
 * direct ref from the ceiling.
 */
const PREVIOUS_VIRTUAL_MODELS = [
  ...(VM_CATALOGUE.virtualModels ?? []),
  { id: 'grp_jp', models: [{ model: 'gpt-4o', providers: ['azure-jp'] }] },
]

/** The key the three paths read: one legal direct ref, one live VM, `All`. */
const SHARED: VirtualModelImpactKeyRecord = {
  keyId: 'key_shared',
  models: ['azure-us/gpt-4o'],
  virtualModels: ['grp_chat'],
  operations: ['All'],
}

/** A key whose only entitlement is a pair no virtual model carries any more. */
const DANGLING: VirtualModelImpactKeyRecord = {
  keyId: 'key_dangling',
  models: ['azure-jp/gpt-4o'],
  virtualModels: [],
  operations: ['models:list'],
}

/** A key whose VM grants an embedding model, and a chat operation it cannot perform. */
const EMBED_ONLY: VirtualModelImpactKeyRecord = {
  keyId: 'key_embed_only',
  models: [],
  virtualModels: ['grp_embed'],
  operations: ['embeddings:create', 'chat:complete'],
}

/** The three keys, as the impact reads them. */
const KEYS: readonly VirtualModelImpactKeyRecord[] = [SHARED, DANGLING, EMBED_ONLY]

/** A read of the live catalogue: no VM changes, so nothing is dropped. */
const LIVE: VirtualModelImpactInput = {
  keys: KEYS,
  virtualModels: VM_CATALOGUE.virtualModels,
  models: VM_CATALOGUE.models,
  changed: ['grp_chat', 'grp_embed'],
}

/** The edit that removes the last virtual model carrying `azure-jp/gpt-4o`. */
const DROP: VirtualModelImpactInput = {
  keys: KEYS,
  virtualModels: VM_CATALOGUE.virtualModels,
  models: VM_CATALOGUE.models,
  changed: ['grp_jp'],
  previousVirtualModels: PREVIOUS_VIRTUAL_MODELS,
}

interface Harness {
  readonly store: ControlPlaneStore
  readonly keys: ControlKeyService
  readonly audit: SqliteAdminAudit
}

/** A service, store and audit over one fresh in-memory database. */
async function build(): Promise<Harness> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const keys = new ControlKeyService(store, { hasher, entitlements: CATALOGUE })
  const audit = new SqliteAdminAudit(database)
  return { store, keys, audit }
}

/** A key record as the database holds it, with the given entitlement lists. */
function record(id: string, overrides: Partial<VirtualKeyRecord> = {}): VirtualKeyRecord {
  return {
    id,
    name: id,
    environment: 'live',
    principalId: `svc_${id}`,
    principalType: 'service_account',
    orgId: scope.orgId,
    disabled: false,
    createdAt: NOW,
    updatedAt: NOW,
    secrets: [],
    ...overrides,
  }
}

describe('the expansion of one virtual model (§2, rule 2)', () => {
  it('takes the entry providers in admin order', () => {
    const facts = catalogueFacts(CATALOGUE)

    expect([...virtualModelPairs((CATALOGUE.virtualModels ?? [])[0]!, facts)]).toEqual([
      'azure-us/gpt-4o',
      'azure-eu/gpt-4o',
    ])
  })

  it('takes every target of the model when the entry omits its providers', () => {
    const facts = catalogueFacts(CATALOGUE)

    expect([...virtualModelPairs((CATALOGUE.virtualModels ?? [])[1]!, facts)]).toEqual([
      'azure-us/embed-1',
      'azure-eu/embed-1',
    ])
  })

  it('grants a stale virtual model no pair, rather than a silent grant', () => {
    const facts = catalogueFacts({
      virtualModels: [{ id: 'grp_stale', models: [{ model: 'ghost-model' }] }],
      models: CATALOGUE.models,
    })

    expect(virtualModelPairs({ id: 'grp_stale', models: [{ model: 'ghost-model' }] }, facts).size).toBe(0)
  })
})

describe('the effective model set of a key (§3.1, Q10)', () => {
  it('unites the direct refs the ceiling carries with the VMs pairs', () => {
    const facts = catalogueFacts(CATALOGUE)

    const expansion = effectiveEntitlement({ models: SHARED.models, virtualModels: SHARED.virtualModels }, facts)

    expect([...expansion.pairs].sort()).toEqual(['azure-eu/gpt-4o', 'azure-us/gpt-4o'])
    expect(expansion.droppedDirectRefs).toEqual([])
  })

  it('drops a direct ref the catalogue no longer carries, and reports it', () => {
    const facts = catalogueFacts(CATALOGUE)

    const expansion = effectiveEntitlement({ models: DANGLING.models, virtualModels: DANGLING.virtualModels }, facts)

    expect([...expansion.pairs]).toEqual([])
    expect(expansion.droppedDirectRefs).toEqual(['azure-jp/gpt-4o'])
  })

  it('grants a virtual model the catalogue does not declare no pair', () => {
    const facts = catalogueFacts(CATALOGUE)

    const expansion = effectiveEntitlement({ models: [], virtualModels: ['grp_gone'] }, facts)

    expect([...expansion.pairs]).toEqual([])
    expect(expansion.droppedDirectRefs).toEqual([])
  })

  it('reads the deprecated `groups` alias and an absent list the same way', () => {
    // A catalogue projected by a composition root that predates the rename
    // carries the list as `groups`; the expansion must not lose it.
    const aliased = catalogueFacts({ groups: CATALOGUE.virtualModels, models: CATALOGUE.models })
    expect([...effectiveEntitlement({ models: [], groups: ['grp_chat'] }, aliased).pairs].sort())
      .toEqual(['azure-eu/gpt-4o', 'azure-us/gpt-4o'])

    // Neither spelling is "no virtual models", not an error.
    const absent = catalogueFacts({ models: CATALOGUE.models })
    expect([...effectiveEntitlement({ models: ['azure-us/gpt-4o'], virtualModels: ['grp_chat'] }, absent).pairs])
      .toEqual([])

    // The ref carrier has the same alias rule.
    expect([...effectiveEntitlement({ models: [], groups: ['grp_embed'] }, aliased).pairs].sort())
      .toEqual(['azure-eu/embed-1', 'azure-us/embed-1'])
    expect([...effectiveEntitlement({ models: ['azure-us/gpt-4o'] }, absent).pairs])
      .toEqual([])
  })

  it('reads a model that declares no capabilities as declaring none', () => {
    const models = capabilityModels({
      models: [{ id: 'plain', targets: [{ provider: 'azure-us' }] }],
    })
    expect(models.get('plain')).toEqual({ id: 'plain', capabilities: [] })
  })
})

describe('the effective operation set (§3.3, Q8, Q26)', () => {
  it('expands All through the policy package', () => {
    const expanded = effectiveOperations(['All'])

    expect(expanded).toContain('chat:complete')
    expect(expanded).toContain('embeddings:create')
    // `All` is every pair-scoped, non-gateway operation plus discovery; it
    // implies none of the gateway-owned families.
    expect(expanded).toContain('models:list')
    expect(expanded).not.toContain('files:write')
    expect(expanded).not.toContain('fine_tuning:create')
  })

  it('leaves a named grant exactly as the key stores it', () => {
    expect(effectiveOperations(['chat:complete', 'models:list'])).toEqual(['chat:complete', 'models:list'])
  })

  it('keeps a key-scoped operation alive when no pair is left', () => {
    const models = new Map(VM_CATALOGUE.models.map(model => [model.id, model]))

    expect(capabilityFilter(new Set<string>(), models)('models:list')).toBe(true)
    expect(capabilityFilter(new Set<string>(), models)('files:read')).toBe(true)
    expect(capabilityFilter(new Set<string>(), models)('batches:create')).toBe(true)
  })

  it('drops a pair-scoped operation no remaining model supports', () => {
    const models = new Map(VM_CATALOGUE.models.map(model => [model.id, model]))
    const chat = new Set(['azure-us/gpt-4o'])

    expect(capabilityFilter(chat, models)('chat:complete')).toBe(true)
    expect(capabilityFilter(chat, models)('embeddings:create')).toBe(false)
    // A pair-scoped operation with no capability requirement needs a pair, but
    // no particular capability.
    expect(capabilityFilter(chat, models)('fine_tuning:create')).toBe(true)
    expect(capabilityFilter(new Set<string>(), models)('fine_tuning:create')).toBe(false)
  })
})

describe('the three call sites read the same fixture the same way', () => {
  it('the validation accepts the shared key and refuses the dangling ref', async () => {
    const { keys } = await build()

    const issued = await keys.issue(scope, {
      name: 'shared',
      models: SHARED.models,
      virtualModels: SHARED.virtualModels,
      operations: SHARED.operations,
    })
    expect(issued.record.models).toEqual(['azure-us/gpt-4o'])
    expect(issued.record.virtualModels).toEqual(['grp_chat'])
    expect(issued.record.operations).toEqual(['All'])

    // The ceiling carries no `azure-jp/gpt-4o`, so the ref is not legal.
    await expect(keys.issue(scope, {
      name: 'dangling',
      models: DANGLING.models,
      operations: DANGLING.operations,
    })).rejects.toThrow('the model ref "azure-jp/gpt-4o" is not declared by any virtual model')
  })

  it('the impact reports the same pairs and operations the expansion does', () => {
    const facts = catalogueFacts(CATALOGUE)
    const expansion = effectiveEntitlement({ models: SHARED.models, virtualModels: SHARED.virtualModels }, facts)
    const models = new Map(VM_CATALOGUE.models.map(model => [model.id, model]))

    const rows = virtualModelConsequences(LIVE)
    const shared = rows.find(row => row.keyId === SHARED.keyId)!

    expect(shared.pairsAfter).toEqual([...expansion.pairs].sort())
    expect(shared.operationsAfter).toEqual(
      operationCoverage(SHARED.operations, expansion.pairs, models).supported,
    )
    expect(shared.operationsAfter).toContain('chat:complete')
    // No remaining model serves the embedding capability.
    expect(shared.operationsAfter).not.toContain('embeddings:create')
    expect(shared.droppedDirectRefs).toEqual([])
  })

  it('the impact reports a pair-scoped operation no remaining model supports', () => {
    const facts = catalogueFacts(CATALOGUE)
    const expansion = effectiveEntitlement({ models: EMBED_ONLY.models, virtualModels: EMBED_ONLY.virtualModels }, facts)
    const models = new Map(VM_CATALOGUE.models.map(model => [model.id, model]))

    const rows = virtualModelConsequences(LIVE)
    const embed = rows.find(row => row.keyId === EMBED_ONLY.keyId)!

    expect(embed.pairsAfter).toEqual([...expansion.pairs].sort())
    expect(embed.operationsAfter).toEqual(
      operationCoverage(EMBED_ONLY.operations, expansion.pairs, models).supported,
    )
    expect(embed.operationsAfter).toEqual(['embeddings:create'])
  })

  it('the impact reports the dropped ref, and the empty key it leaves', () => {
    const rows = virtualModelConsequences(DROP)
    const dangling = rows.find(row => row.keyId === DANGLING.keyId)!

    expect(dangling.droppedDirectRefs).toEqual(['azure-jp/gpt-4o'])
    expect(dangling.pairsBefore).toEqual(['azure-jp/gpt-4o'])
    expect(dangling.pairsAfter).toEqual([])

    const impact = virtualModelImpact(DROP)
    expect(impact.emptyModels).toEqual([DANGLING.keyId])
    // `models:list` is key-scoped, so the operation half of the coverage guard
    // is vacuous; the zero-model guard is what refuses.
    expect(impact.emptyOperations).toEqual([])
  })

  it('the migration leaves a covered key alone and repairs an empty one', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, record('key_shared', {
      models: SHARED.models,
      virtualModels: SHARED.virtualModels,
      operations: SHARED.operations,
    }))
    await harness.store.saveKeyRecord(scope, record('key_legacy'))

    const result = await migrateKeyEntitlements({
      keys: harness.keys,
      catalogue: CATALOGUE,
      scope,
      virtualModel: 'grp_chat',
      operations: ['chat:complete'],
      actor: 'ops@acme',
      audit: harness.audit,
      requestId: () => 'req-1',
      now: () => new Date(NOW),
    })

    expect(result.keys.map(entry => entry.keyId)).toEqual(['key_legacy'])
    expect(result.keys[0]?.proposed).toEqual({
      models: [],
      virtualModels: ['grp_chat'],
      groups: ['grp_chat'],
      operations: ['chat:complete'],
    })
    expect(await harness.audit.count(scope)).toBe(0)
  })

  it('the migration leaves a stored direct ref alone, even a dropped one', async () => {
    const harness = await build()
    await harness.store.saveKeyRecord(scope, record('key_dangling', {
      models: DANGLING.models,
      operations: DANGLING.operations,
    }))

    const result = await migrateKeyEntitlements({
      keys: harness.keys,
      catalogue: CATALOGUE,
      scope,
      virtualModel: 'grp_chat',
      operations: ['chat:complete'],
      actor: 'ops@acme',
      audit: harness.audit,
      requestId: () => 'req-1',
      now: () => new Date(NOW),
    })

    // The migration repairs a key that carries no entitlement at all. A stored
    // direct ref is an entitlement the operator reviewed, even when the
    // ceiling has since dropped its pair: that is a live-reference problem
    //and the virtual-model edit that caused it answers on its own.
    expect(result.keys).toEqual([])
    expect(result.migrated).toBe(0)
    expect(await harness.audit.count(scope)).toBe(0)
  })
})
