// SPDX-License-Identifier: Apache-2.0
/**
 * The virtual-model routes and the live-reference guards (v3 §2.3, §3.2.1,
 * §6.1–6.2, §7.1).
 *
 * A virtual model is registry data, so its edit routes publish a new signed
 * generation rather than writing a tenant row. The properties this file proves:
 *
 * - a read route answers from the injected catalogue and a missing catalogue is
 *   a named `501`, never an empty list;
 * - the preview and the commit are the *same* computation, so the key a preview
 *   says will be emptied is the key the commit refuses on;
 * - the **per-VM** guard refuses an edit that leaves a referencing key with no
 *   pair or no operation *from that VM*, even when the key's total pair set is
 *   still non-zero;
 * - the **total** guard still refuses an edit that leaves a key with no pair
 *   because a direct ref left the catalogue ceiling;
 * - a direct-pair holder is **not** a referencing key;
 * - `disabled` is the emergency stop and wins over the guards;
 * - a delete is refused while a key references the VM, and the budget-tag
 *   delete is refused while a key carries the tag;
 * - the retired v2 group paths answer `410 gone` naming the replacement;
 * - `groups` is accepted as a one-release input alias while every response uses
 *   `virtualModels`.
 */

import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ApiGoneError,
  ControlKeyService,
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  virtualModelConsequences,
  virtualModelImpact,
} from '@aifudogs/gateway-control'
import type {
  IssueControlKeyInput,
  RegistryPublicationPort,
  TenantScope,
  VirtualModelCataloguePort,
  VirtualModelImpact,
  VirtualModelImpactKeyRecord,
} from '@aifudogs/gateway-control'
import type { KeyHasher } from '@aifudogs/gateway-identity'
import { buildRegistryDocument } from '../../registry/src/bundle.ts'
import type { RegistryBundleDocument, RegistryBundleSource } from '../../registry/src/bundle.ts'

const scope: TenantScope = { orgId: 'acme' }

const policySigner = createHmacSigner('virtual-models-policy-test')
const policyDocument: PolicyDocument = {
  roles: [
    { name: 'admin', actions: ['*'], resources: ['*'] },
    { name: 'viewer', actions: ['policy:read'], resources: ['*'] },
    // Registry publication is a capability of its own: neither read-only nor
    // policy-writing authority implies it.
    { name: 'registrar', actions: ['registry:write'], resources: ['*'] },
    { name: 'policy-writer', actions: ['policy:write'], resources: ['*'] },
  ],
  grants: [
    { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
    { principalId: 'viewer@acme', role: 'viewer', scope: 'acme' },
    { principalId: 'registrar@acme', role: 'registrar', scope: 'acme' },
    { principalId: 'policy-writer@acme', role: 'policy-writer', scope: 'acme' },
    // A delegated admin: `registry:write` inside one subtree, not at the root.
    { principalId: 'manager@acme', role: 'admin', scope: 'acme/engineering' },
  ],
  denies: [],
  abac: [],
}

/** A cheap deterministic hasher for tests. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

const PROVIDERS = [
  { id: 'azure-us', protocol: 'openai' as const, baseUrl: 'https://us.example.test/v1', credentialRef: 'AZURE_US_KEY' },
  { id: 'azure-eu', protocol: 'openai' as const, baseUrl: 'https://eu.example.test/v1', credentialRef: 'AZURE_EU_KEY' },
  { id: 'volc-ark', protocol: 'openai' as const, baseUrl: 'https://volc.example.test/v1', credentialRef: 'VOLC_KEY' },
]

const MODELS = [
  {
    id: 'gpt-4o',
    canonicalId: 'openai/gpt-4o',
    capabilities: ['chat' as const],
    targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }],
  },
  {
    id: 'embed-1',
    canonicalId: 'openai/text-embedding-3-small',
    capabilities: ['embedding' as const],
    targets: [{ provider: 'azure-us' }],
  },
  {
    id: 'deepseek-v4-flash',
    canonicalId: 'deepseek/deepseek-v4-flash',
    capabilities: ['chat' as const],
    targets: [{ provider: 'volc-ark' }],
  },
  {
    // A capability neither the chat nor the embedding models declare: it lets a
    // VM edit leave a key's operations unsupported while its pairs survive.
    id: 'rerank-1',
    canonicalId: 'cohere/rerank-1',
    capabilities: ['rerank' as const],
    targets: [{ provider: 'azure-us' }],
  },
]

/**
 * The virtual models the seed generation declares.
 *
 * `v_coding` is deliberately referenced by no key: it is the deletable case.
 * `v_chat` declares only `azure-us` and `azure-eu`, so `openai` is served but
 * outside the catalogue ceiling.
 */
const VIRTUAL_MODELS = [
  { id: 'v_chat', models: [{ model: 'gpt-4o', providers: ['azure-us', 'azure-eu'] }] },
  { id: 'v_embed', models: [{ model: 'embed-1' }] },
  { id: 'v_coding', models: [{ model: 'deepseek-v4-flash' }] },
]

const SOURCE: RegistryBundleSource = {
  generation: 1,
  providers: PROVIDERS,
  models: MODELS,
  virtualModels: VIRTUAL_MODELS,
}

/** The read model the composition root projects from the loaded registry. */
const CATALOGUE: VirtualModelCataloguePort = {
  virtualModels: VIRTUAL_MODELS.map(virtualModel => ({
    id: virtualModel.id,
    models: virtualModel.models.map(entry => ({
      model: entry.model,
      ...(entry.providers === undefined ? {} : { providers: entry.providers }),
    })),
  })),
  models: MODELS.map(model => ({
    id: model.id,
    targets: model.targets.map(target => ({ provider: target.provider })),
    capabilities: model.capabilities,
  })),
}

/** A publication port that validates exactly as the root does, with no key. */
function publisher(): {
  readonly port: RegistryPublicationPort
  readonly current: () => RegistryBundleDocument
  readonly publishes: () => number
} {
  // The root seeds generation 1 from the registry file when nothing is stored,
  // so the API always has a generation to edit.
  let bundle = buildRegistryDocument(SOURCE)
  let publishes = 0
  return {
    port: {
      current: () => bundle,
      publish: (candidate) => {
        publishes += 1
        bundle = buildRegistryDocument(candidate as RegistryBundleSource)
        return bundle
      },
    },
    current: () => bundle,
    publishes: () => publishes,
  }
}

async function setup(options: {
  readonly catalogue?: VirtualModelCataloguePort | false
  readonly registry?: RegistryPublicationPort | false
} = {}): Promise<{
  readonly api: ControlPlaneApi
  readonly store: ControlPlaneStore
  readonly keys: ControlKeyService
  readonly audit: SqliteAdminAudit
  readonly sessions: MemorySessionStore
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policyBundle = compilePolicyBundle(1, policyDocument, policySigner)
  const policy = await PolicyEvaluator.create(policyBundle, { signer: policySigner })
  const keys = new ControlKeyService(store, { hasher, entitlements: CATALOGUE })
  const sessions = new MemorySessionStore()
  const publishing = publisher()
  const registry = options.registry === false ? undefined : options.registry ?? publishing.port
  const catalogue = options.catalogue === false ? undefined : options.catalogue ?? CATALOGUE
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    keys,
    ...(registry === undefined ? {} : { registry }),
    ...(catalogue === undefined ? {} : { catalogue }),
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, store, keys, audit, sessions }
}

async function tokenFor(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

/** A legal issue input, with per-test overrides. */
function facts(overrides: Partial<IssueControlKeyInput> = {}): IssueControlKeyInput {
  return { name: 'ci', virtualModels: ['v_chat'], operations: ['chat:complete'], ...overrides }
}

function request(
  token: string | undefined,
  spec: { readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; readonly path: string; readonly body?: unknown },
) {
  return {
    method: spec.method ?? 'GET',
    path: spec.path,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...(spec.body === undefined ? {} : { body: spec.body }),
  } as const
}

/** Read a response body's `error` member without casting at every call site. */
function errorOf(body: unknown): {
  readonly code: string
  readonly message: string
  readonly details?: Record<string, unknown>
} {
  return (body as { error: { code: string; message: string; details?: Record<string, unknown> } }).error
}

describe('the virtual-model impact primitive (§2.3, §3.2.1, Q10, Q47, Q48)', () => {
  // The candidate catalogue every case starts from: `v_chat` serves one chat
  // model on two providers, `v_embed` one embedding model on one.
  const current = [
    { id: 'v_chat', models: [{ model: 'gpt-4o' }] },
    { id: 'v_embed', models: [{ model: 'embed-1' }] },
  ]

  it('keeps an All grant alive while one remaining pair can perform a model operation', () => {
    const impact = virtualModelImpact({
      keys: [{ keyId: 'key_all', models: [], virtualModels: ['v_chat'], operations: ['All'] }],
      virtualModels: current,
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })

    expect(impact.referencingKeys).toBe(1)
    expect(impact.emptyOperations).toEqual([])
    expect(impact.emptyModels).toEqual([])
    expect(impact.emptyVirtualModelModels).toEqual([])
    expect(impact.emptyVirtualModelOperations).toEqual([])
    // Two providers serve `gpt-4o`; the chat operations survive, the embedding
    // one never could.
    expect(impact.keys[0]).toMatchObject({ pairsSize: 2 })
    const row = virtualModelConsequences({
      keys: [{ keyId: 'key_all', models: [], virtualModels: ['v_chat'], operations: ['All'] }],
      virtualModels: current,
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })[0]!
    expect(row.operationsAfter).toContain('chat:complete')
    expect(row.operationsAfter).not.toContain('embeddings:create')
  })

  it('does not blame an edit for a key that was already empty (the repair property)', () => {
    const impact = virtualModelImpact({
      keys: [{
        keyId: 'key_legacy',
        models: [],
        virtualModels: ['v_gone'],
        operations: ['chat:complete'],
      }],
      virtualModels: current,
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })

    // The legacy key resolves to nothing before *and* after, so this edit did
    // not empty it — and an operator can still repair the VM it holds.
    expect(impact.keys).toEqual([])
    expect(impact.emptyModels).toEqual([])
    expect(impact.emptyOperations).toEqual([])
  })

  it('lists a key whose only model is dropped, without inventing an operation failure', () => {
    const impact = virtualModelImpact({
      keys: [{
        keyId: 'key_list',
        models: ['azure-us/gpt-4o'],
        virtualModels: [],
        operations: ['models:list'],
      }],
      virtualModels: [{ id: 'v_embed', models: [{ model: 'embed-1' }] }],
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })

    expect(impact.emptyModels).toEqual(['key_list'])
    // `models:list` is key-scoped, so the operation half is vacuous; the
    // zero-model guard is what refuses.
    expect(impact.emptyOperations).toEqual([])
  })

  it('reports a per-VM pair emptiness even when the key total stays non-zero (Q48)', () => {
    const impact = virtualModelImpact({
      keys: [{
        keyId: 'key_two_vms',
        models: [],
        virtualModels: ['v_chat', 'v_embed'],
        operations: ['chat:complete', 'embeddings:create'],
      }],
      // `v_chat` now names a model the catalogue does not carry, so it grants no
      // pair; `v_embed` is untouched, so the key's total M is still one pair.
      virtualModels: [
        { id: 'v_chat', models: [{ model: 'ghost-model' }] },
        { id: 'v_embed', models: [{ model: 'embed-1' }] },
      ],
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })

    expect(impact.emptyModels).toEqual([])
    expect(impact.emptyOperations).toEqual([])
    expect(impact.emptyVirtualModelModels).toEqual([{ keyId: 'key_two_vms', virtualModel: 'v_chat' }])
    expect(impact.emptyVirtualModelOperations).toEqual([])
  })

  it('reports a per-VM operation emptiness when the VM keeps pairs but loses the capability', () => {
    const impact = virtualModelImpact({
      keys: [{
        keyId: 'key_two_vms',
        models: [],
        virtualModels: ['v_chat', 'v_embed'],
        operations: ['chat:complete', 'embeddings:create'],
      }],
      // `v_embed` becomes a rerank model: its pair survives, but neither of the
      // key's operations is supported by it. `v_chat` keeps the key's total
      // pair set *and* operation set non-zero.
      virtualModels: [
        { id: 'v_chat', models: [{ model: 'gpt-4o' }] },
        { id: 'v_embed', models: [{ model: 'rerank-1' }] },
      ],
      models: CATALOGUE.models,
      changed: ['v_embed'],
      previousVirtualModels: current,
    })

    expect(impact.emptyModels).toEqual([])
    expect(impact.emptyOperations).toEqual([])
    expect(impact.emptyVirtualModelModels).toEqual([])
    expect(impact.emptyVirtualModelOperations).toEqual([{ keyId: 'key_two_vms', virtualModel: 'v_embed' }])
  })

  it('does not count a direct-pair holder as a referencing key (Q46)', () => {
    const keys: readonly VirtualModelImpactKeyRecord[] = [{
      keyId: 'key_pinned',
      models: ['azure-us/gpt-4o'],
      virtualModels: [],
      operations: ['chat:complete'],
    }]
    const rows = virtualModelConsequences({
      keys,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'embed-1' }] }],
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })

    expect(rows[0]?.referencesChanged).toBe(false)
    expect(rows[0]?.virtualModelsAfter).toEqual([])
    // The pair left the ceiling, so the total guard still reports the key.
    const impact = virtualModelImpact({
      keys,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'embed-1' }] }],
      models: CATALOGUE.models,
      changed: ['v_chat'],
      previousVirtualModels: current,
    })
    expect(impact.referencingKeys).toBe(0)
    expect(impact.emptyModels).toEqual(['key_pinned'])
  })

  it('reads the deprecated catalogue aliases and an absent list as no virtual models', () => {
    const keys: readonly VirtualModelImpactKeyRecord[] = [{
      keyId: 'key_alias',
      models: [],
      virtualModels: ['v_gone'],
      operations: ['chat:complete'],
    }]
    // The candidate arrives on the v2 `groups` alias; the changed VM is absent
    // from both generations, so each per-VM lookup has to fall back to empty.
    const aliased = virtualModelConsequences({
      keys,
      groups: current,
      models: CATALOGUE.models,
      changed: ['v_gone'],
    })
    expect(aliased[0]?.referencesChanged).toBe(true)
    expect(aliased[0]?.virtualModelsAfter).toEqual([{
      id: 'v_gone',
      pairsBefore: [],
      pairsAfter: [],
      operationsBefore: [],
      operationsAfter: [],
    }])

    // No list at all is "the write removed every VM", not an error.
    const absent = virtualModelConsequences({
      keys,
      models: CATALOGUE.models,
      changed: ['v_gone'],
    })
    expect(absent[0]?.referencesChanged).toBe(true)
    expect(absent[0]?.pairsAfter).toEqual([])
  })
})

describe('the virtual-model read routes', () => {
  it('lists every VM with its live referencing-key count', async () => {
    const { api, keys, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')
    await keys.issue(scope, facts({ virtualModels: ['v_chat'] }))
    await keys.issue(scope, facts({ name: 'both', virtualModels: ['v_chat', 'v_embed'], operations: ['chat:complete', 'embeddings:create'] }))
    // A direct-pair holder is not a referencing key for the VM.
    await keys.issue(scope, facts({ name: 'pinned', models: ['azure-us/gpt-4o'], virtualModels: [], operations: ['chat:complete'] }))

    const response = await api.handle(request(admin, { path: '/admin/registry/virtual-models' }))

    expect(response.status).toBe(200)
    const virtualModels = (response.body as {
      virtualModels: Array<{ id: string; disabled: boolean; models: unknown[]; referencingKeys: number }>
    }).virtualModels
    expect(virtualModels.map(virtualModel => virtualModel.id)).toEqual(['v_chat', 'v_embed', 'v_coding'])
    expect(virtualModels.map(virtualModel => virtualModel.referencingKeys)).toEqual([2, 1, 0])
    expect(virtualModels[0]?.disabled).toBe(false)
    expect(virtualModels[0]?.models).toEqual([{ model: 'gpt-4o', providers: ['azure-us', 'azure-eu'] }])
    // The response never carries the v2 alias.
    expect(response.body).not.toHaveProperty('groups')
  })

  it('answers 501 when no catalogue is configured, never an empty list', async () => {
    const { api, sessions } = await setup({ catalogue: false })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, { path: '/admin/registry/virtual-models' }))

    expect(response.status).toBe(501)
    expect(errorOf(response.body).code).toBe('not_configured')
    expect(response.body).not.toHaveProperty('virtualModels')
  })

  it('reads one VM with the impact preview the write will judge it on', async () => {
    const { api, keys, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')
    const issued = await keys.issue(scope, facts())

    const response = await api.handle(request(admin, { path: '/admin/registry/virtual-models/v_chat' }))

    expect(response.status).toBe(200)
    const body = response.body as {
      virtualModel: { id: string; models: unknown[]; disabled: boolean }
      impact: VirtualModelImpact
      keys: Array<{ keyId: string; pairsAfter: string[]; operationsAfter: string[]; droppedDirectRefs: string[] }>
    }
    expect(body.virtualModel.id).toBe('v_chat')
    expect(body.impact.referencingKeys).toBe(1)
    expect(body.impact.emptyModels).toEqual([])
    expect(body.impact.emptyOperations).toEqual([])
    expect(body.impact.emptyVirtualModelModels).toEqual([])
    expect(body.impact.emptyVirtualModelOperations).toEqual([])
    expect(body.keys).toEqual([{
      keyId: issued.record.id,
      models: [],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
      pairsAfter: ['azure-eu/gpt-4o', 'azure-us/gpt-4o'],
      operationsAfter: ['chat:complete'],
      droppedDirectRefs: [],
    }])
  })

  it('answers 404 for a VM the catalogue does not declare', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')

    const read = await api.handle(request(admin, { path: '/admin/registry/virtual-models/v_ghost' }))
    expect(read.status).toBe(404)
    expect(errorOf(read.body).code).toBe('not_found')

    const write = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_ghost',
      body: { disabled: true },
    }))
    expect(write.status).toBe(404)
  })
})

describe('the retired group paths (§7.1)', () => {
  it('answers 410 and names the replacement, even without a credential', async () => {
    const { api } = await setup()
    const cases = [
      { method: 'GET' as const, path: '/admin/registry/groups', replacement: '/admin/registry/virtual-models' },
      { method: 'POST' as const, path: '/admin/registry/groups', replacement: '/admin/registry/virtual-models' },
      { method: 'GET' as const, path: '/admin/registry/groups/grp_chat', replacement: '/admin/registry/virtual-models/grp_chat' },
      { method: 'PUT' as const, path: '/admin/registry/groups/grp_chat', replacement: '/admin/registry/virtual-models/grp_chat' },
      { method: 'DELETE' as const, path: '/admin/registry/groups/grp_chat', replacement: '/admin/registry/virtual-models/grp_chat' },
    ]
    for (const entry of cases) {
      const response = await api.handle(request(undefined, { method: entry.method, path: entry.path }))
      expect(response.status, `${entry.method} ${entry.path}`).toBe(410)
      const error = errorOf(response.body)
      expect(error.code).toBe('gone')
      expect(error.message).toContain(entry.replacement)
      expect(error.details?.['replacement']).toBe(entry.replacement)
    }
  })

  it('keeps the retired routes in the table, so the 410 is explicit', async () => {
    const { api } = await setup()
    const retired = api.routeTable.filter(route => route.retired)
    expect(retired.map(route => `${route.method} ${route.template}`).sort()).toEqual([
      'DELETE /admin/registry/groups/:id',
      'GET /admin/registry/groups',
      'GET /admin/registry/groups/:id',
      'POST /admin/registry/groups',
      'PUT /admin/registry/groups/:id',
    ])
  })

  it('carries the replacement path and its own name when a handler raises it', () => {
    // The router answers the retired paths itself; this class is the handler's
    // own fallback, and it must name the replacement the client should use.
    const error = new ApiGoneError('/admin/registry/virtual-models/v_chat', 'the model-group API is gone')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ApiGoneError')
    expect(error.replacement).toBe('/admin/registry/virtual-models/v_chat')
    expect(error.message).toContain('model-group API is gone')
  })
})

describe('a virtual-model edit is a registry publish (§3.2.1)', () => {
  it('publishes the merged VM as the next signed generation and audits the delta', async () => {
    const signing = publisher()
    const { api, keys, audit, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    await keys.issue(scope, facts())

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [{ model: 'gpt-4o', providers: ['azure-eu'] }] },
    }))

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ accepted: true, generation: 2 })
    expect(signing.publishes()).toBe(1)
    expect(signing.current().generation).toBe(2)
    expect(signing.current().virtualModels).toEqual([
      { id: 'v_chat', models: [{ model: 'gpt-4o', providers: ['azure-eu'] }] },
      { id: 'v_embed', models: [{ model: 'embed-1' }] },
      { id: 'v_coding', models: [{ model: 'deepseek-v4-flash' }] },
    ])

    const entries = await audit.query(scope, { target: 'v_chat' })
    const change = entries.find(entry => entry.payload.includes('change=update'))
    expect(change).toBeDefined()
    expect(change?.action).toBe('registry:write:policy')
    const payload = JSON.parse(change!.payload) as { detail: string }
    expect(payload.detail).toContain('virtualModel=v_chat')
    expect(payload.detail).toContain('referencingKeys=1')
    expect(payload.detail).toContain('before={"id":"v_chat"')
    expect(payload.detail).toContain('after={"id":"v_chat","models":[{"model":"gpt-4o","providers":["azure-eu"]}]')
    expect(payload.detail).not.toContain('emergencyStop')
  })

  it('refuses an edit that empties a referenced VM even when the key total stays non-zero (Q47/Q48)', async () => {
    const signing = publisher()
    const { api, keys, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    // The key holds both VMs, so `v_chat` emptying cannot empty the key.
    const issued = await keys.issue(scope, facts({
      virtualModels: ['v_chat', 'v_embed'],
      operations: ['chat:complete', 'embeddings:create'],
    }))

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [{ model: 'rerank-1' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).code).toBe('invalid_request')
    expect(errorOf(response.body).details).toMatchObject({
      code: 'empty_virtual_model_operations',
      keyIds: [issued.record.id],
      virtualModels: ['v_chat'],
    })
    // The total guard is *not* what refused: the key still has pairs.
    expect(errorOf(response.body).details?.['code']).not.toBe('empty_key_models')
    expect(signing.publishes()).toBe(0)
    expect(signing.current().generation).toBe(1)
  })

  it('refuses an edit that leaves a referenced VM with no pair at all (Q47)', async () => {
    // A stale catalogue projection: the published snapshot still carries
    // `deepseek-v4-flash`, but the catalogue the guards read does not. A VM
    // edit onto that model grants no pair, so the per-VM pair guard must fire
    // even though the key's other VM keeps its total non-zero.
    const staleCatalogue: VirtualModelCataloguePort = {
      virtualModels: CATALOGUE.virtualModels,
      models: CATALOGUE.models.filter(model => model.id !== 'deepseek-v4-flash'),
    }
    const signing = publisher()
    const { api, keys, sessions } = await setup({ registry: signing.port, catalogue: staleCatalogue })
    const admin = await tokenFor(sessions, 'admin@acme')
    const issued = await keys.issue(scope, facts({
      virtualModels: ['v_chat', 'v_embed'],
      operations: ['chat:complete', 'embeddings:create'],
    }))

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [{ model: 'deepseek-v4-flash' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).details).toMatchObject({
      code: 'empty_virtual_model_models',
      keyIds: [issued.record.id],
      virtualModels: ['v_chat'],
    })
    expect(signing.publishes()).toBe(0)
  })

  it('refuses an edit that leaves a direct-pair key with no model (the total guard, Q10)', async () => {
    const signing = publisher()
    const { api, keys, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    // A direct ref is legal only while a VM declares its pair, so the
    // only way an edit empties this key is by dropping the pair under it.
    const issued = await keys.issue(scope, facts({ models: ['azure-us/gpt-4o'], virtualModels: [] }))

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [{ model: 'deepseek-v4-flash' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).code).toBe('invalid_request')
    expect(errorOf(response.body).details).toMatchObject({ code: 'empty_key_models' })
    expect(errorOf(response.body).details?.['keyIds']).toEqual([issued.record.id])
    expect(errorOf(response.body).message).toContain(issued.record.id)
    // Nothing was signed, and the old generation is intact.
    expect(signing.publishes()).toBe(0)
    expect(signing.current().generation).toBe(1)
  })

  it('reports a direct ref the change drops from the ceiling instead of refusing it (Q10)', async () => {
    const signing = publisher()
    const { api, keys, store, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    const issued = await keys.issue(scope, facts({
      models: ['azure-us/gpt-4o'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
    }))

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [{ model: 'gpt-4o', providers: ['azure-eu'] }] },
    }))

    expect(response.status).toBe(200)
    const impact = (response.body as { impact: VirtualModelImpact }).impact
    // `azure-us/gpt-4o` leaves the catalogue, so the direct ref stops resolving
    // — and it is previewed on the graph the commit used.
    expect(impact.keys).toEqual([{
      keyId: issued.record.id,
      pairsSize: 1,
      operationsSize: 1,
      droppedDirectRefs: ['azure-us/gpt-4o'],
    }])
    expect(impact.emptyModels).toEqual([])
    // The key record is *not* rewritten: the ceiling is live, the record fixed.
    expect((await store.entitlementsOf(scope, issued.record.id))?.models).toEqual(['azure-us/gpt-4o'])
  })

  it('lets the emergency stop win over the empty-key guards and says so (Q12)', async () => {
    const signing = publisher()
    const { api, keys, audit, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    const issued = await keys.issue(scope, facts({ virtualModels: ['v_embed'], operations: ['embeddings:create'] }))

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_embed',
      body: { models: [{ model: 'gpt-4o' }], disabled: true },
    }))

    expect(response.status).toBe(200)
    const body = response.body as { virtualModel: { disabled: boolean }; impact: VirtualModelImpact }
    expect(body.virtualModel.disabled).toBe(true)
    // The operator still sees the consequence, even though it was allowed.
    expect(body.impact.emptyVirtualModelOperations).toEqual([
      { keyId: issued.record.id, virtualModel: 'v_embed' },
    ])
    expect(signing.current().virtualModels?.find(virtualModel => virtualModel.id === 'v_embed')?.disabled).toBe(true)

    const entries = await audit.query(scope, { target: 'v_embed' })
    const change = entries.find(entry => entry.payload.includes('emergencyStop=true'))
    expect(change).toBeDefined()
  })

  it('refuses a caller without registry:write, before anything is published', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const viewer = await tokenFor(sessions, 'viewer@acme')
    // `policy:write` alone is no longer enough to publish a registry generation.
    const policyWriter = await tokenFor(sessions, 'policy-writer@acme')

    for (const [name, token] of [['viewer', viewer], ['policy-writer', policyWriter]] as const) {
      const response = await api.handle(request(token, {
        method: 'PUT',
        path: '/admin/registry/virtual-models/v_chat',
        body: { maxAttempts: 3 },
      }))

      expect(response.status, name).toBe(403)
      expect(errorOf(response.body).code, name).toBe('role_lacks_permission')
    }
    expect(signing.publishes()).toBe(0)
  })

  it('lets a caller holding only registry:write create and edit at the root, and keeps the wildcard (Q11)', async () => {
    const signing = publisher()
    const { api, audit, sessions } = await setup({ registry: signing.port })
    const registrar = await tokenFor(sessions, 'registrar@acme')
    const admin = await tokenFor(sessions, 'admin@acme')

    const created = await api.handle(request(registrar, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_registry', models: [{ model: 'gpt-4o' }] },
    }))
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ accepted: true, generation: 2 })

    const edited = await api.handle(request(registrar, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_registry',
      body: { models: [{ model: 'gpt-4o', providers: ['azure-eu'] }] },
    }))
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ accepted: true, generation: 3 })

    const entries = await audit.query(scope, { target: 'v_registry' })
    expect(entries.some(entry => entry.action === 'registry:write:policy' && entry.payload.includes('change=create'))).toBe(true)
    expect(entries.some(entry => entry.action === 'registry:write:policy' && entry.payload.includes('change=update'))).toBe(true)

    // The bootstrap wildcard still works: `admin`'s `*` covers the new
    // capability without a new role mapping or a policy-file rewrite.
    const wildcard = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_wildcard', models: [{ model: 'embed-1' }] },
    }))
    expect(wildcard.status).toBe(200)
    expect(wildcard.body).toMatchObject({ accepted: true, generation: 4 })
    expect(signing.publishes()).toBe(3)
  })

  it('refuses a delegated admin whose registry:write does not reach the org root (Q11)', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const manager = await tokenFor(sessions, 'manager@acme')

    const response = await api.handle(request(manager, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { maxAttempts: 3 },
    }))

    expect(response.status).toBe(403)
    expect(errorOf(response.body).message).toContain('a virtual-model write needs registry:write at the organization root')
    expect(errorOf(response.body).details).toMatchObject({ code: 'virtual_model_requires_org_root' })
    expect(signing.publishes()).toBe(0)
  })

  it('answers 501 when the publication port is not configured', async () => {
    const { api, sessions } = await setup({ registry: false })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { disabled: true },
    }))

    expect(response.status).toBe(501)
    expect(errorOf(response.body).code).toBe('not_configured')
  })

  it('refuses an empty entry list and an unknown field at the boundary', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const empty = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [] },
    }))
    expect(empty.status).toBe(400)
    expect(errorOf(empty.body).message).toContain('at least one model entry')

    const unknown = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { operations: ['chat:complete'] },
    }))
    expect(unknown.status).toBe(400)
    expect(errorOf(unknown.body).message).toContain('unsupported field "operations"')

    const strategy = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { upstreamRouting: { strategy: 'least_busy' } },
    }))
    expect(strategy.status).toBe(400)
    expect(errorOf(strategy.body).message).toContain('unknown upstream-routing strategy')
    expect(signing.publishes()).toBe(0)
  })

  it('publishes an upstream-routing strategy and a maxAttempts cap (§2.2, Q41)', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { upstreamRouting: { strategy: 'round_robin' }, maxAttempts: 2 },
    }))

    expect(response.status).toBe(200)
    expect((response.body as { virtualModel: { upstreamRouting: unknown; maxAttempts: number } }).virtualModel)
      .toMatchObject({ upstreamRouting: { strategy: 'round_robin' }, maxAttempts: 2 })
    expect(signing.current().virtualModels?.find(virtualModel => virtualModel.id === 'v_chat'))
      .toMatchObject({ upstreamRouting: { strategy: 'round_robin' }, maxAttempts: 2 })
  })
})

describe('a virtual-model create is a registry publish (§6.1, Q11, Q30)', () => {
  it('publishes exactly one new generation, carries the VM, and audits it', async () => {
    const signing = publisher()
    const { api, audit, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_new', models: [{ model: 'embed-1' }], maxAttempts: 3, upstreamRouting: { strategy: 'round_robin' } },
    }))

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      accepted: true,
      generation: 2,
      virtualModel: {
        id: 'v_new',
        models: [{ model: 'embed-1' }],
        upstreamRouting: { strategy: 'round_robin' },
        disabled: false,
        maxAttempts: 3,
      },
    })
    // One publish, one generation, and the providers and models carried forward
    // verbatim: a create changes membership, never a provider fact.
    expect(signing.publishes()).toBe(1)
    expect(signing.current().generation).toBe(2)
    expect(signing.current().virtualModels?.map(virtualModel => virtualModel.id)).toEqual([
      'v_chat', 'v_embed', 'v_coding', 'v_new',
    ])
    expect(signing.current().models).toEqual(MODELS)

    const entries = await audit.query(scope, { target: 'v_new' })
    const change = entries.find(entry => entry.payload.includes('change=create'))
    expect(change).toBeDefined()
    expect(change?.action).toBe('registry:write:policy')
    const payload = JSON.parse(change!.payload) as { detail: string }
    expect(payload.detail).toContain('virtualModel=v_new')
    expect(payload.detail).toContain('generation=2')
    expect(payload.detail).toContain('before=null')
    expect(payload.detail).toContain('referencingKeys=0')
  })

  it('folds the id to lower-case before it is published (Q30)', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'V_Chat2', models: [{ model: 'gpt-4o' }] },
    }))

    expect(response.status).toBe(200)
    expect((response.body as { virtualModel: { id: string } }).virtualModel.id).toBe('v_chat2')
    expect(signing.current().virtualModels?.some(virtualModel => virtualModel.id === 'v_chat2')).toBe(true)
  })

  it('accepts a legacy grp_ id and an id that equals a model id (Q30)', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    for (const id of ['grp_legacy', 'gpt-4o']) {
      const response = await api.handle(request(admin, {
        method: 'POST',
        path: '/admin/registry/virtual-models',
        body: { id, models: [{ model: 'gpt-4o' }] },
      }))
      expect(response.status, id).toBe(200)
      expect(signing.current().virtualModels?.some(virtualModel => virtualModel.id === id)).toBe(true)
    }
  })

  it('refuses a duplicate id with virtual_model_exists and signs nothing', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_chat', models: [{ model: 'gpt-4o' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).code).toBe('invalid_request')
    expect(errorOf(response.body).details).toMatchObject({ code: 'virtual_model_exists', id: 'v_chat' })
    expect(errorOf(response.body).message).toContain('already exists')
    expect(signing.publishes()).toBe(0)
    expect(signing.current().generation).toBe(1)
  })

  it('refuses an empty membership with virtual_model_requires_members', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_empty', models: [] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).code).toBe('invalid_request')
    expect(errorOf(response.body).details).toMatchObject({ code: 'virtual_model_requires_members', id: 'v_empty' })
    expect(signing.publishes()).toBe(0)
  })

  it('refuses an id outside the segment grammar before the publisher is called', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_chat/evil', models: [{ model: 'gpt-4o' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).details).toMatchObject({ code: 'invalid_virtual_model_id' })
    expect(errorOf(response.body).message).toContain('lower-case, slash-free segment')
    expect(signing.publishes()).toBe(0)
  })

  it('surfaces the registry validator\'s refusal for a provider that is not a target', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    // `gpt-4o` is served by azure-us/azure-eu; volc-ark serves a different model.
    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_bad', models: [{ model: 'gpt-4o', providers: ['volc-ark'] }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).code).toBe('invalid_request')
    expect(errorOf(response.body).message).toContain('the virtual model "v_bad" was rejected')
    expect(errorOf(response.body).message).toContain('not a target of that model')
    // The candidate never became a generation.
    expect(signing.current().generation).toBe(1)
    expect(signing.current().virtualModels?.some(virtualModel => virtualModel.id === 'v_bad')).toBe(false)
  })

  it('surfaces the registry validator\'s refusal for an unknown model', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_ghost', models: [{ model: 'no-such-model' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).message).toContain('the entry names the unknown model "no-such-model"')
    expect(signing.current().virtualModels?.some(virtualModel => virtualModel.id === 'v_ghost')).toBe(false)
  })

  it('refuses a delegated admin whose registry:write does not reach the org root (Q11)', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const manager = await tokenFor(sessions, 'manager@acme')

    const response = await api.handle(request(manager, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_new', models: [{ model: 'gpt-4o' }] },
    }))

    expect(response.status).toBe(403)
    expect(errorOf(response.body).message).toContain('a virtual-model write needs registry:write at the organization root')
    expect(errorOf(response.body).details).toMatchObject({ code: 'virtual_model_requires_org_root' })
    expect(signing.publishes()).toBe(0)
  })

  it('answers 501 when the publication port or the catalogue is not configured', async () => {
    const noRegistry = await setup({ registry: false })
    const admin = await tokenFor(noRegistry.sessions, 'admin@acme')
    const unpublished = await noRegistry.api.handle(request(admin, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_new', models: [{ model: 'gpt-4o' }] },
    }))
    expect(unpublished.status).toBe(501)
    expect(errorOf(unpublished.body).code).toBe('not_configured')

    const noCatalogue = await setup({ catalogue: false })
    const admin2 = await tokenFor(noCatalogue.sessions, 'admin@acme')
    const uncatalogued = await noCatalogue.api.handle(request(admin2, {
      method: 'POST',
      path: '/admin/registry/virtual-models',
      body: { id: 'v_new', models: [{ model: 'gpt-4o' }] },
    }))
    expect(uncatalogued.status).toBe(501)
    expect(errorOf(uncatalogued.body).code).toBe('not_configured')
  })
})

describe('a virtual-model delete (§6.2, Q12, Q46, Q47)', () => {
  it('is refused while a key references the VM, naming the keys', async () => {
    const signing = publisher()
    const { api, keys, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    const issued = await keys.issue(scope, facts({ virtualModels: ['v_chat'] }))

    const response = await api.handle(request(admin, {
      method: 'DELETE',
      path: '/admin/registry/virtual-models/v_chat',
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).details).toMatchObject({
      code: 'virtual_model_referenced',
      count: 1,
      keyIds: [issued.record.id],
    })
    expect(errorOf(response.body).message).toContain('disable it instead of deleting it')
    expect(signing.publishes()).toBe(0)
  })

  it('is not refused for a key holding only a direct pair inside the VM (Q46)', async () => {
    const signing = publisher()
    const { api, keys, store, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    // Two direct pairs, each declared by a different VM. A direct pair is a
    // `model` row, never a VM reference, so deleting `v_coding` is not refused
    // by the reference guard; the total guard allows it because the key keeps
    // `azure-us/gpt-4o`.
    const issued = await keys.issue(scope, facts({
      models: ['volc-ark/deepseek-v4-flash', 'azure-us/gpt-4o'],
      virtualModels: [],
    }))

    const response = await api.handle(request(admin, {
      method: 'DELETE',
      path: '/admin/registry/virtual-models/v_coding',
    }))

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ accepted: true, generation: 2, deleted: true, id: 'v_coding' })
    expect(signing.current().virtualModels?.map(virtualModel => virtualModel.id)).toEqual(['v_chat', 'v_embed'])
    // The key was not a referencing key, so the reference guard did not fire and
    // the total guard allowed the delete (the key keeps `azure-us/gpt-4o`). Its
    // record is untouched; the dropped direct ref stops resolving on the next
    // generation (guard 10).
    expect((response.body as { impact: VirtualModelImpact }).impact.emptyModels).toEqual([])
    expect((response.body as { impact: VirtualModelImpact }).impact.referencingKeys).toBe(0)
    expect((await store.entitlementsOf(scope, issued.record.id))?.models)
      .toEqual(['volc-ark/deepseek-v4-flash', 'azure-us/gpt-4o'])
  })

  it('publishes the removal when no key references the VM', async () => {
    const signing = publisher()
    const { api, keys, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    await keys.issue(scope, facts())

    const response = await api.handle(request(admin, {
      method: 'DELETE',
      path: '/admin/registry/virtual-models/v_coding',
    }))

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ accepted: true, generation: 2, deleted: true, id: 'v_coding' })
    expect(signing.current().virtualModels?.map(virtualModel => virtualModel.id)).toEqual(['v_chat', 'v_embed'])
  })

  it('answers 404 for a VM the published generation does not declare', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, {
      method: 'DELETE',
      path: '/admin/registry/virtual-models/v_ghost',
    }))

    expect(response.status).toBe(404)
    expect(errorOf(response.body).message).toContain('declares no virtual model "v_ghost"')
    expect(signing.publishes()).toBe(0)
  })

  it('refuses a delete that would leave a key with no operation its remaining models support', async () => {
    const signing = publisher()
    const { api, keys, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')
    // The key pins a chat model and holds the embedding VM: it references no
    // VM the edit changes, so the per-VM guard does not run.
    await keys.issue(scope, facts({
      models: ['azure-us/gpt-4o'],
      virtualModels: ['v_embed'],
      operations: ['chat:complete'],
    }))

    // Removing `gpt-4o` from the only VM that carried it drops the direct ref
    // from the ceiling. The key keeps the embedding pair, so its |M| is not
    // empty, but `chat:complete` no longer has a model that supports it.
    const response = await api.handle(request(admin, {
      method: 'PUT',
      path: '/admin/registry/virtual-models/v_chat',
      body: { models: [{ model: 'embed-1' }] },
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).details).toMatchObject({ code: 'empty_key_operations' })
    expect(errorOf(response.body).message).toContain('no operation its remaining models can perform')
    expect(signing.publishes()).toBe(0)
  })
})

describe('a virtual-model request body is checked at the boundary', () => {
  it('refuses a create with a missing id, a non-list membership, a non-boolean flag or a bad cap', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const cases: ReadonlyArray<{ readonly body: unknown; readonly message: string }> = [
      { body: {}, message: 'a new virtual model needs an id' },
      { body: { id: 'v_new', models: 'nope' }, message: '"models" must be a list of entries' },
      { body: { id: 'v_new', models: [{ model: 'gpt-4o' }], disabled: 'yes' }, message: '"disabled" must be a boolean' },
      { body: { id: 'v_new', models: [{ model: 'gpt-4o' }], maxAttempts: 0 }, message: '"maxAttempts" must be a positive integer' },
    ]
    for (const entry of cases) {
      const response = await api.handle(request(admin, {
        method: 'POST',
        path: '/admin/registry/virtual-models',
        body: entry.body,
      }))
      expect(response.status, JSON.stringify(entry.body)).toBe(400)
      expect(errorOf(response.body).message).toContain(entry.message)
    }
    expect(signing.publishes()).toBe(0)
  })

  it('refuses an edit with a non-list membership, a non-boolean flag or a bad cap', async () => {
    const signing = publisher()
    const { api, sessions } = await setup({ registry: signing.port })
    const admin = await tokenFor(sessions, 'admin@acme')

    const cases: ReadonlyArray<{ readonly body: unknown; readonly message: string }> = [
      { body: { models: 'nope' }, message: '"models" must be a list of entries' },
      { body: { disabled: 'yes' }, message: '"disabled" must be a boolean' },
      { body: { maxAttempts: 0 }, message: '"maxAttempts" must be a positive integer' },
    ]
    for (const entry of cases) {
      const response = await api.handle(request(admin, {
        method: 'PUT',
        path: '/admin/registry/virtual-models/v_chat',
        body: entry.body,
      }))
      expect(response.status, JSON.stringify(entry.body)).toBe(400)
      expect(errorOf(response.body).message).toContain(entry.message)
    }
    expect(signing.publishes()).toBe(0)
  })

  it('answers 501 for a catalogue that declares neither spelling of the list', async () => {
    const { api, sessions } = await setup({
      // A port that carries the models but never the VM list is not "no VMs".
      catalogue: { models: CATALOGUE.models } as VirtualModelCataloguePort,
    })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, { path: '/admin/registry/virtual-models' }))

    expect(response.status).toBe(501)
    expect(errorOf(response.body).message).toContain('declares neither "virtualModels" nor its deprecated alias "groups"')
  })

  it('reads a catalogue that only carries the deprecated `groups` alias', async () => {
    const { api, sessions } = await setup({
      catalogue: {
        groups: CATALOGUE.virtualModels,
        models: CATALOGUE.models,
      } as VirtualModelCataloguePort,
    })
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(request(admin, { path: '/admin/registry/virtual-models' }))

    expect(response.status).toBe(200)
    const body = response.body as { virtualModels: Array<{ id: string }> }
    expect(body.virtualModels.map(entry => entry.id)).toEqual(['v_chat', 'v_embed', 'v_coding'])
  })
})

describe('the keys API speaks virtual models', () => {
  it('accepts groups as an input alias and answers virtualModels only (v3 §3.1)', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')

    const created = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/keys',
      body: { name: 'legacy-client', groups: ['v_chat'], operations: ['chat:complete'] },
    }))

    expect(created.status).toBe(200)
    const issued = created.body as { record: { virtualModels: string[]; groups?: string[] } }
    expect(issued.record.virtualModels).toEqual(['v_chat'])
    expect(issued.record.groups).toBeUndefined()

    const listed = await api.handle(request(admin, { path: '/admin/keys' }))
    const keys = listed.body as Array<{ id: string; virtualModels: string[] }>
    expect(keys[0]?.virtualModels).toEqual(['v_chat'])

    // The update path accepts the alias too, and answers with v3 names.
    const updated = await api.handle(request(admin, {
      method: 'PATCH',
      path: `/admin/keys/${keys[0]!.id}`,
      body: { groups: ['v_embed'], operations: ['embeddings:create'] },
    }))
    expect(updated.status).toBe(200)
    const record = updated.body as { virtualModels: string[]; groups?: string[] }
    expect(record.virtualModels).toEqual(['v_embed'])
    expect(record.groups).toBeUndefined()
  })
})

describe('the budget-tag delete guard (§6.2, D88)', () => {
  it('refuses a tag a key still carries, with a stable code and the tenant\'s key ids', async () => {
    const { api, keys, store, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')
    await store.createBudgetTag(scope, { id: 'bt_prod', name: 'Production' })
    const issued = await keys.issue(scope, facts({ budgetTags: ['bt_prod'] }))

    const response = await api.handle(request(admin, {
      method: 'DELETE',
      path: '/admin/budgets/tags/bt_prod',
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).details).toMatchObject({
      code: 'budget_tag_referenced',
      count: 1,
      keyIds: [issued.record.id],
    })
  })

  it('keeps refusing a tag that a limit still targets, now as a 400', async () => {
    const { api, store, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')
    const tag = await store.createBudgetTag(scope, { id: 'bt_limit', name: 'Limited' })
    await store.createBudgetLimit(scope, {
      targetKind: 'budget_tag',
      targetId: tag.id,
      window: 'monthly',
      hardMicros: 1_000,
    })

    const response = await api.handle(request(admin, {
      method: 'DELETE',
      path: '/admin/budgets/tags/bt_limit',
    }))

    expect(response.status).toBe(400)
    expect(errorOf(response.body).details).toMatchObject({ code: 'budget_tag_has_limit' })
    expect(errorOf(response.body).message).toContain('still has a limit')
  })

  it('deletes a tag that neither a key nor a limit references', async () => {
    const { api, store, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')
    await store.createBudgetTag(scope, { id: 'bt_spare', name: 'Spare' })

    const response = await api.handle(request(admin, { method: 'DELETE', path: '/admin/budgets/tags/bt_spare' }))

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ deleted: true })
    expect(await store.listBudgetTags(scope)).toEqual([])
  })
})
