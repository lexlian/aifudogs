// SPDX-License-Identifier: Apache-2.0
/**
 * The entitlement truth table, the model list and the operation subjects,
 * over the real composition (design §4, §4.1, §3.3, Q9/Q18/Q20/Q28/Q46; test
 * plan properties 6, 9, 14, 15 and 17).
 *
 * There are exactly two address forms (v3 §1.1): `<provider>/<model>` pins one
 * pair, `<virtual_model>` walks the VM. `<vm>/<model>` is not an address. The
 * truth table is therefore proved on both forms, and the VM form additionally
 * proves that a direct pair is **not** a substitute for the VM ref (Q46).
 *
 * The first half drives HTTP. The second half exercises the gateway-owned
 * operation families (`files:*`, `batches:*`, `fine_tuning:*`): this build has
 * no HTTP route for them, so the shipped `authorize` phase is the seam that
 * exists, and it is run through the first-party plugin set rather than a copy
 * of the rule.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { Context, createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { apiKeyIdentity, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey } from './helpers/entitlement.ts'
import { writeRegistry } from './helpers/registry.ts'
import { startFakeUpstream } from './helpers/upstream.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-matrix-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A deployment config over one workspace. */
function config(directory: string, keys: readonly ReturnType<typeof entitledApiKey>[]): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: keys,
    egress: { allowPrivate: true },
  }
}

/** One chat request. */
function chat(base: string, key: string, model: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
}

/** One embeddings request. */
function embed(base: string, key: string, model: string): Promise<Response> {
  return fetch(`${base}/v1/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, input: 'hello' }),
  })
}

/** One model-list or model-detail request. */
function models(base: string, key: string, address?: string): Promise<Response> {
  return fetch(`${base}/v1/models${address === undefined ? '' : `/${address}`}`, {
    headers: { authorization: `Bearer ${key}` },
  })
}

/** The error body a refusal carries. */
interface ErrorBody {
  readonly error: {
    readonly code: string
    readonly message: string
    readonly details: Record<string, unknown>
  }
}

describe('the entitlement truth table over HTTP', () => {
  it('maps no pair, no operation, no capability and success to their contract codes', async () => {
    const directory = await workspace()
    const p1 = await startFakeUpstream({ id: 'p1' })
    const p2 = await startFakeUpstream({ id: 'p2' })
    cleanup.push(() => p1.close())
    cleanup.push(() => p2.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [
        { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
        { id: 'other', capabilities: ['chat'], targets: [{ provider: 'p2' }] },
        { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
      ],
      virtualModels: [
        { id: 'grp_chat', models: [{ model: 'chat', providers: ['p1'] }] },
        { id: 'grp_other', models: [{ model: 'other' }] },
        { id: 'grp_embed', models: [{ model: 'embed' }] },
      ],
    })
    const gateway = await startGateway({
      config: config(directory, [
        entitledApiKey({
          key: 'sk-gw-matrix-pair',
          tenant: 'acme',
          virtualModels: ['grp_chat', 'grp_embed'],
          operations: ['chat:complete'],
        }),
        entitledApiKey({
          key: 'sk-gw-matrix-cap',
          tenant: 'acme',
          virtualModels: ['grp_chat', 'grp_embed'],
          operations: ['chat:complete', 'embeddings:create'],
        }),
      ]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    // The address is valid, but its pair is outside this key's M.
    const uncovered = await chat(gateway.base, 'sk-gw-matrix-pair', 'p2/other')
    expect(uncovered.status).toBe(403)
    expect((await uncovered.json() as ErrorBody).error.details.code).toBe('no_covering_grant')

    // The pair is held (the VM ref grants its pairs through both addresses);
    // the operation is not granted. The embedding model supports the
    // operation, so the capability check passes and the grant refuses.
    const unheldOperation = await embed(gateway.base, 'sk-gw-matrix-pair', 'p1/embed')
    expect(unheldOperation.status).toBe(403)
    expect((await unheldOperation.json() as ErrorBody).error.details.code).toBe('role_lacks_permission')

    // The operation is granted, for a model that cannot perform it.
    const incapable = await embed(gateway.base, 'sk-gw-matrix-cap', 'p1/chat')
    expect(incapable.status).toBe(400)
    expect((await incapable.json() as ErrorBody).error).toMatchObject({
      code: 'invalid_request',
      details: { code: 'capability', operation: 'embeddings:create' },
    })

    // Pair, operation and capability all hold, on both address forms: the pin
    // names one pair, the VM walks the same pair.
    expect((await chat(gateway.base, 'sk-gw-matrix-pair', 'p1/chat')).status).toBe(200)
    expect((await chat(gateway.base, 'sk-gw-matrix-pair', 'grp_chat')).status).toBe(200)
    // A model that does support the operation reaches the route's own 501:
    // the entitlement did not refuse it.
    expect((await embed(gateway.base, 'sk-gw-matrix-cap', 'p1/embed')).status).toBe(501)
  })

  it('gates the model list on models:list and lists the two address forms', async () => {
    const directory = await workspace()
    const p1 = await startFakeUpstream({ id: 'p1' })
    cleanup.push(() => p1.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }],
      models: [
        { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
        { id: 'other', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
      ],
      virtualModels: [
        { id: 'grp_chat', models: [{ model: 'chat', providers: ['p1'] }] },
        { id: 'grp_other', models: [{ model: 'other' }] },
      ],
    })
    const gateway = await startGateway({
      config: config(directory, [
        entitledApiKey({
          key: 'sk-gw-matrix-nolist',
          tenant: 'acme',
          virtualModels: ['grp_chat'],
          operations: ['chat:complete'],
        }),
        entitledApiKey({
          key: 'sk-gw-matrix-list',
          tenant: 'acme',
          models: ['p1/chat'],
          virtualModels: ['grp_chat'],
          operations: ['models:list', 'chat:complete'],
        }),
        // The same pair, held directly: the key may pin it but not call the VM
        // (Q46), and the list shows only the provider address.
        entitledApiKey({
          key: 'sk-gw-matrix-direct',
          tenant: 'acme',
          models: ['p1/chat'],
          virtualModels: [],
          operations: ['models:list', 'chat:complete'],
        }),
      ]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    // The gate is the operation, not an empty list.
    const refused = await models(gateway.base, 'sk-gw-matrix-nolist')
    expect(refused.status).toBe(403)
    expect((await refused.json() as ErrorBody).error.details.code).toBe('role_lacks_permission')

    const listed = await models(gateway.base, 'sk-gw-matrix-list')
    expect(listed.status).toBe(200)
    const body = await listed.json() as { data: Array<{ id: string; also_available_as?: string[] }> }
    // One entry for the held VM; the pinned form of its pair is the alternate,
    // never a second entry. `other` is not in this key's M.
    expect(body.data).toEqual([{
      id: 'grp_chat',
      object: 'model',
      owned_by: 'aifudogs',
      created: 0,
      also_available_as: ['p1/chat'],
    }])

    // A direct-pair holder sees the provider address and not the VM, even
    // though the VM contains only that model.
    const direct = await models(gateway.base, 'sk-gw-matrix-direct')
    expect(direct.status).toBe(200)
    expect((await direct.json() as { data: unknown[] }).data).toEqual([{
      id: 'p1/chat',
      object: 'model',
      owned_by: 'p1',
      created: 0,
    }])

    // The VM detail names its models, the strategy and the pinned alternates.
    const detail = await models(gateway.base, 'sk-gw-matrix-list', 'grp_chat')
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      id: 'grp_chat',
      object: 'model',
      owned_by: 'aifudogs',
      capabilities: ['chat'],
      models: [{ model: 'chat', providers: ['p1'] }],
      upstream_routing: { strategy: 'disabled' },
      also_available_as: ['p1/chat'],
    })

    // The provider detail names the pair and the VM form that also reaches it.
    const pairDetail = await models(gateway.base, 'sk-gw-matrix-list', 'p1/chat')
    expect(pairDetail.status).toBe(200)
    expect(await pairDetail.json()).toMatchObject({
      id: 'p1/chat',
      object: 'model',
      owned_by: 'p1',
      capabilities: ['chat'],
      also_available_as: ['grp_chat'],
    })

    // A bare model id, a bare provider, `<vm>/<model>` and a three-segment path
    // are all not-found. The shipped route echoes the requested text in
    // `details.model`, so the bodies are not byte-identical; no catalogue fact
    // leaks either way.
    const refusals = await Promise.all([
      models(gateway.base, 'sk-gw-matrix-list', 'chat'),
      models(gateway.base, 'sk-gw-matrix-list', 'p1'),
      models(gateway.base, 'sk-gw-matrix-list', 'grp_chat/chat'),
      models(gateway.base, 'sk-gw-matrix-list', 'grp_chat/chat/p1'),
    ])
    expect(refusals.map(response => response.status)).toEqual([404, 404, 404, 404])
    const bodies = await Promise.all(refusals.map(response => response.json() as Promise<ErrorBody>))
    expect(bodies.map(body => body.error.code)).toEqual(['not_found', 'not_found', 'not_found', 'not_found'])
    expect(bodies.map(body => body.error.details.model))
      .toEqual(['chat', 'p1', 'grp_chat/chat', 'grp_chat/chat/p1'])

    // An address the registry serves but this key does not hold is the **same**
    // 404: discovery must not confirm a catalogue fact the caller may not use.
    const unentitled = await models(gateway.base, 'sk-gw-matrix-list', 'p1/other')
    expect(unentitled.status).toBe(404)
    expect(await unentitled.json()).toMatchObject({
      error: { code: 'not_found', details: { model: 'p1/other' } },
    })

    // The chat path is the contrast: a caller there may be told *why*, so the
    // same address is a 403 naming the missing pair, not a 404.
    const chatRefusal = await chat(gateway.base, 'sk-gw-matrix-list', 'p1/other')
    expect(chatRefusal.status).toBe(403)
    expect((await chatRefusal.json() as ErrorBody).error.details.code).toBe('no_covering_grant')

    // A direct pair is not a substitute for the VM ref: the same pair is
    // callable as a pin and refused as a VM address.
    expect((await chat(gateway.base, 'sk-gw-matrix-direct', 'p1/chat')).status).toBe(200)
    const directVm = await chat(gateway.base, 'sk-gw-matrix-direct', 'grp_chat')
    expect(directVm.status).toBe(403)
    expect((await directVm.json() as ErrorBody).error.details.code).toBe('no_covering_grant')
  })

  it('lets All list models but not a gateway-owned operation', async () => {
    const directory = await workspace()
    const p1 = await startFakeUpstream({ id: 'p1' })
    cleanup.push(() => p1.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1'] }] }],
    })
    const gateway = await startGateway({
      config: config(directory, [
        entitledApiKey({
          key: 'sk-gw-matrix-all',
          tenant: 'acme',
          virtualModels: ['grp_chat'],
          operations: ['All'],
        }),
      ]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    // `All` implies discovery, so an OpenAI-compatible client can ask which
    // models it may call before it asks for a completion.
    const listed = await models(gateway.base, 'sk-gw-matrix-all')
    expect(listed.status).toBe(200)
    const body = await listed.json() as { object: string; data: Array<{ id: string }> }
    expect(body.object).toBe('list')
    // The held VM is one address; its pair is the pinned alternate.
    expect(body.data.map(entry => entry.id)).toEqual(['grp_chat'])

    // All includes the model-supported operations: the model's capability is
    // the next check, not the grant.
    const incapable = await embed(gateway.base, 'sk-gw-matrix-all', 'p1/chat')
    expect(incapable.status).toBe(400)
    expect((await incapable.json() as ErrorBody).error.details.code).toBe('capability')
  })
})

/** The providers and models the in-process authorize cases use. */
const PROVIDERS: readonly ModelProvider[] = [
  { id: 'p1', protocol: 'openai' },
  { id: 'p2', protocol: 'openai' },
]

/** One chat model on two providers and one embedding model. */
const MODELS: readonly ModelDescriptor[] = [
  { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] },
  { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
]

/** A registry with `grp_chat` over the chat model and `grp_embed` over embed. */
function registry(): ModelRegistry {
  const modelRegistry = new ModelRegistry([], { providers: PROVIDERS })
  modelRegistry.applyBundle(MODELS, {
    providers: PROVIDERS,
    virtualModels: [
      { id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] },
      { id: 'grp_embed', models: [{ model: 'embed' }] },
    ],
  })
  return modelRegistry
}

/** One request for the authorize phase. */
function request(action: NonNullable<GatewayRequest['action']>, model: string): GatewayRequest {
  return {
    requestId: `req-${action}`,
    action,
    model,
    messages: [],
    stream: false,
    metadata: new Map(),
  }
}

/**
 * Run the shipped authorize phase for one principal and operation.
 * @param principal - the key's entitlement.
 * @param action - the operation the request performs.
 * @param model - the requested address.
 * @returns the refusal, or `undefined` when the phase allowed it.
 */
async function authorize(
  principal: Principal,
  action: NonNullable<GatewayRequest['action']>,
  model: string,
): Promise<unknown | undefined> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of firstPartyPlugins({
    identity: [apiKeyIdentity({ keys: [{ key: 'sk-gw-inert', tenant: 'acme' }] })],
    registry: registry(),
  })) {
    runtime.use(plugin)
  }
  await runtime.ready()
  const handle = await createRequestScope(ctx, {
    requestId: 'req-matrix',
    tenant: 'acme',
    principal,
  })
  try {
    await runtime.run(handle.scope, request(action, model), ['authorize'])
    return undefined
  } catch (error) {
    return error
  }
}

/** The principal a key's entitlement becomes. */
function principal(operations: readonly string[], virtualModels: readonly string[] = []): Principal {
  return { tenant: 'acme', principalId: 'matrix', roles: [], operations, virtualModels }
}

describe('the gateway-owned operation subjects (Q28)', () => {
  it('never implies files, batches or fine-tuning from All', async () => {
    const all = principal(['All'], ['grp_chat'])
    await expect(authorize(all, 'files:write', 'unused')).resolves.toMatchObject({
      code: 'forbidden',
      details: { code: 'role_lacks_permission' },
    })
    await expect(authorize(all, 'batches:create', 'unused')).resolves.toMatchObject({
      code: 'forbidden',
      details: { code: 'role_lacks_permission' },
    })
    await expect(authorize(all, 'fine_tuning:create', 'p1/chat')).resolves.toMatchObject({
      code: 'forbidden',
      details: { code: 'role_lacks_permission' },
    })
  })

  it('checks files and batches against the grant alone', async () => {
    // No virtual model at all: a key-scoped operation names no model.
    await expect(authorize(principal(['files:write']), 'files:write', 'unused')).resolves.toBeUndefined()
    await expect(authorize(principal(['batches:create']), 'batches:create', 'unused')).resolves.toBeUndefined()
  })

  it('checks fine-tuning against the pair as well as the grant', async () => {
    // The VM ref grants its pairs through the provider form (Q23).
    await expect(authorize(principal(['fine_tuning:create'], ['grp_chat']), 'fine_tuning:create', 'p1/chat'))
      .resolves.toBeUndefined()
    // The grant is present, but the address names a pair outside M.
    await expect(authorize(principal(['fine_tuning:create'], ['grp_embed']), 'fine_tuning:create', 'p1/chat'))
      .resolves.toMatchObject({ code: 'forbidden', details: { code: 'no_covering_grant' } })
  })
})
