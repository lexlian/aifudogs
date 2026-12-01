// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { RegistryPublicationPort } from '@aifudogs/gateway-control'
import { buildRegistryDocument, registryDocumentDigest } from '../../registry/src/bundle.ts'
import type { RegistryBundleDocument, RegistryBundleSource } from '../../registry/src/bundle.ts'

const policySigner = createHmacSigner('registry-api-policy-test')
const policyDocument: PolicyDocument = {
  roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
  grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
  denies: [],
  abac: [],
}

const source = {
  providers: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'OPENAI_API_KEY' }],
  models: [{ id: 'gpt-4o', canonicalId: 'openai/gpt-4o', capabilities: ['chat'], tiers: ['balanced'], targets: [{ provider: 'openai', model: 'gpt-4o', weight: 2 }] }],
}

function publisher(): {
  readonly port: RegistryPublicationPort
  readonly current: () => RegistryBundleDocument | undefined
  readonly digestHolds: (document: RegistryBundleDocument) => boolean
} {
  let bundle: RegistryBundleDocument | undefined
  const port: RegistryPublicationPort = {
    current: () => bundle,
    publish: (candidate) => {
      // This is the intended composition seam: the production adapter uses
      // this same builder and persists the unsigned generation with its digest.
      const built = buildRegistryDocument(candidate as RegistryBundleSource)
      bundle = built
      return built
    },
  }
  return {
    port,
    current: () => bundle,
    digestHolds: document => document.contentDigest === registryDocumentDigest(document),
  }
}

async function setup(registry?: RegistryPublicationPort): Promise<{
  readonly api: ControlPlaneApi
  readonly sessions: MemorySessionStore
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policyBundle = compilePolicyBundle(1, policyDocument, policySigner)
  const policy = await PolicyEvaluator.create(policyBundle, { signer: policySigner })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(registry !== undefined ? { registry } : {}),
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions }
}

async function tokenFor(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({
    principalId,
    principalType: 'user',
    orgId: 'acme',
    roles: [],
  })).token
}

function post(token: string | undefined, body: unknown) {
  return {
    method: 'POST' as const,
    path: '/admin/registry/bundle',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    body,
  }
}

describe('authenticated registry publication API', () => {
  it('refuses publication when no registry publisher is configured', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')
    const response = await api.handle(post(admin, source))
    expect(response.status).toBe(501)
    expect((response.body as { error: { message: string } }).error.message).toContain('registry publishing is not configured')
  })

  it('refuses unauthenticated and unauthorized publishers before invoking the port', async () => {
    const signing = publisher()
    let calls = 0
    const registry: RegistryPublicationPort = {
      current: signing.port.current,
      publish: (source) => {
        calls += 1
        return signing.port.publish(source)
      },
    }
    const { api, sessions } = await setup(registry)
    const noCredential = await api.handle(post(undefined, source))
    expect(noCredential.status).toBe(401)

    const stranger = await tokenFor(sessions, 'stranger@acme')
    const noGrant = await api.handle(post(stranger, source))
    expect(noGrant.status).toBe(403)
    expect(calls).toBe(0)
    expect(signing.current()).toBeUndefined()
  })

  it('validates, publishes unsigned and increments the generation', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const first = await api.handle(post(admin, source))
    expect(first).toEqual({ status: 200, body: { accepted: true, generation: 1 } })
    const firstBundle = signing.current()!
    expect(firstBundle.generation).toBe(1)
    // No inner signature; the content digest is the integrity claim.
    expect(firstBundle.signature).toBe('')
    expect(signing.digestHolds(firstBundle)).toBe(true)

    const second = await api.handle(post(admin, source))
    expect(second).toEqual({ status: 200, body: { accepted: true, generation: 2 } })
    expect(signing.current()?.generation).toBe(2)

    const snapshot = await api.handle({ method: 'GET', path: '/admin/registry/bundle', headers: { authorization: `Bearer ${admin}` } })
    expect(snapshot.status).toBe(200)
    expect((snapshot.body as RegistryBundleDocument).generation).toBe(2)
  })

  it('publishes a model’s L0 cache block and refuses a misspelled field', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')
    const models = [{
      ...source.models[0],
      cache: { minPrefixTokens: 256, increment: 64, style: 'openai' },
    }]

    const accepted = await api.handle(post(admin, { ...source, models }))
    expect(accepted).toEqual({ status: 200, body: { accepted: true, generation: 1 } })
    // The block rides the generation; a publish that dropped it would make
    // the console's round-trip lossy.
    expect(signing.current()?.models[0]?.cache).toEqual({ minPrefixTokens: 256, increment: 64, style: 'openai' })

    const refused = await api.handle(post(admin, {
      ...source,
      models: [{ ...source.models[0], cache: { minPrefixToken: 256 } }],
    }))
    expect(refused.status).toBe(400)
    expect((refused.body as { error: { message: string } }).error.message).toContain('unsupported field "minPrefixToken"')
  })

  it('publishes a model note inside the signed bundle and refuses an unknown field', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')
    const notes = 'Local runtime: wake the model before a traffic spike.'

    const accepted = await api.handle(post(admin, {
      ...source,
      models: [{ ...source.models[0], notes }],
    }))
    expect(accepted).toEqual({ status: 200, body: { accepted: true, generation: 1 } })
    // The note rides the generation; a publish that dropped it would make
    // the console's round-trip lossy.
    expect(signing.current()?.models[0]?.notes).toBe(notes)

    const refused = await api.handle(post(admin, {
      ...source,
      models: [{ ...source.models[0], note: 'a typo' }],
    }))
    expect(refused.status).toBe(400)
    expect((refused.body as { error: { message: string } }).error.message).toContain('unsupported field "note"')
  })

  it('publishes virtual models inside the generation', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')
    const virtualModels = [{ id: 'v_chat', models: [{ model: 'gpt-4o', providers: ['openai'] }] }]

    const response = await api.handle(post(admin, { ...source, virtualModels }))

    expect(response).toEqual({ status: 200, body: { accepted: true, generation: 1 } })
    expect(signing.current()?.virtualModels).toEqual(virtualModels)
    const snapshot = await api.handle({ method: 'GET', path: '/admin/registry/bundle', headers: { authorization: `Bearer ${admin}` } })
    expect((snapshot.body as RegistryBundleDocument).virtualModels).toEqual(virtualModels)
  })

  it('accepts the deprecated groups alias but publishes virtualModels (v3 §11)', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')
    const virtualModels = [{ id: 'grp_chat', models: [{ model: 'gpt-4o', providers: ['openai'] }] }]

    const response = await api.handle(post(admin, { ...source, groups: virtualModels }))

    expect(response).toEqual({ status: 200, body: { accepted: true, generation: 1 } })
    expect(signing.current()?.virtualModels).toEqual(virtualModels)
  })

  it('refuses a publish that names both the v3 field and its alias', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
      groups: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
    }))

    expect(response.status).toBe(400)
    expect((response.body as { error: { message: string } }).error.message).toContain('name only "virtualModels"')
    expect(signing.current()).toBeUndefined()
  })

  it('refuses virtual models the registry would reject, like models', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const unknownVirtualModel = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'ghost-model' }] }],
    }))
    expect(unknownVirtualModel.status).toBe(400)
    expect((unknownVirtualModel.body as { error: { message: string } }).error.message).toContain('v_chat')

    // An unknown field is refused by the whitelist before the builder sees it.
    const unknownField = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }], hidden: true }],
    }))
    expect(unknownField.status).toBe(400)
    expect((unknownField.body as { error: { code: string; message: string } }).error)
      .toMatchObject({ code: 'invalid_request' })
    expect((unknownField.body as { error: { message: string } }).error.message).toContain('unsupported field "hidden"')

    const notAList = await api.handle(post(admin, { ...source, virtualModels: 'v_chat' }))
    expect(notAList.status).toBe(400)

    const emptyModels = await api.handle(post(admin, { ...source, virtualModels: [{ id: 'v_chat', models: [] }] }))
    expect(emptyModels.status).toBe(400)

    const badStrategy = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }], upstreamRouting: { strategy: 'least_busy' } }],
    }))
    expect(badStrategy.status).toBe(400)
    expect((badStrategy.body as { error: { message: string } }).error.message).toContain('unknown upstream-routing strategy')

    // Each entry is checked field by field, so a typo names the exact member.
    const noId = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ models: [{ model: 'gpt-4o' }] }],
    }))
    expect(noId.status).toBe(400)
    expect((noId.body as { error: { message: string } }).error.message).toContain('virtual model 1 needs an id')

    const noModel = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ id: 'v_chat', models: [{}] }],
    }))
    expect(noModel.status).toBe(400)
    expect((noModel.body as { error: { message: string } }).error.message).toContain('model 1 needs a model id')

    const badProviders = await api.handle(post(admin, {
      ...source,
      virtualModels: [{ id: 'v_chat', models: [{ model: 'gpt-4o', providers: 'openai' }] }],
    }))
    expect(badProviders.status).toBe(400)
    expect((badProviders.body as { error: { message: string } }).error.message).toContain('needs a list of provider ids')

    expect(signing.current()).toBeUndefined()
  })

  it('returns the validator rejection and leaves the last published snapshot unchanged', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')
    await api.handle(post(admin, source))
    const committed = signing.current()

    const rejected = await api.handle(post(admin, {
      ...source,
      models: [{ ...source.models[0], capabilities: [] }],
    }))
    expect(rejected.status).toBe(400)
    expect((rejected.body as { error: { message: string } }).error.message).toContain('needs at least one capability')
    expect(signing.current()).toBe(committed)
    expect(signing.current()?.generation).toBe(1)
  })

  it('does not accept key material or incomplete provider endpoint credentials', async () => {
    const signing = publisher()
    const { api, sessions } = await setup(signing.port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const privateKey = await api.handle(post(admin, { ...source, privateKey: 'attacker-controlled' }))
    expect(privateKey.status).toBe(400)
    const missingCredential = await api.handle(post(admin, {
      providers: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.example.test/v1' }],
      models: source.models,
    }))
    expect(missingCredential.status).toBe(400)
    expect(signing.current()).toBeUndefined()
  })
})
