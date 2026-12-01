// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { registryDocumentDigest } from '@aifudogs/gateway-registry'
import type { RegistryBundleDocument } from '@aifudogs/gateway-registry'
import { initI18n } from '@aifudogs/gateway-i18n'
import { publicationVirtualModels, startControlPlane } from '../src/control.ts'
import type { CliConfig } from '../src/config.ts'

const cleanup: Array<() => Promise<void>> = []
const ADMIN_TOKEN = 'registry-control-test-token'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-control-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function registryYaml(modelId = 'mock-chat'): string {
  return [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    `  - id: ${modelId}`,
    '    capabilities: [chat]',
    '    tiers: [balanced]',
    '    targets:',
    '      - provider: mock',
    '        weight: 1',
    '',
  ].join('\n')
}

describe('control-plane registry publication wiring', () => {
  it('derives the administered org from accessPolicy.org, never controlPlane.org', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml())
    const running = await startControlPlane({
      config: {
        host: '127.0.0.1',
        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'example-dev' },
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          database: join(directory, 'control.sqlite'),
          adminToken: ADMIN_TOKEN,
        },
      },
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => running.dispose())
    expect(running.orgId).toBe('example-dev')
  }, 20_000)

  it('publishes, distributes and restores unsigned registry generations', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml())
    const config: CliConfig = {
      host: '127.0.0.1',
      dataDir: directory,
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: join(directory, 'control.sqlite'),
        adminToken: ADMIN_TOKEN,
      },
    }
    const configPath = join(directory, 'gateway.config.yaml')

    const first = await startControlPlane({ config, configPath })
    cleanup.push(() => first.dispose())
    const url = `${first.base}/admin/api/admin/registry/bundle`
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }

    const seedResponse = await fetch(url, { headers })
    expect(seedResponse.status).toBe(200)
    const seed = await seedResponse.json() as RegistryBundleDocument
    expect(seed.generation).toBe(1)
    expect(seed.signature).toBe('')
    expect(seed.contentDigest).toBe(registryDocumentDigest(seed))

    const publishResponse = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ providers: [{
        id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY',
      }], models: [{
        id: 'mock-chat', capabilities: ['chat'], tiers: ['balanced'],
        pricing: { inputPer1k: 0.25, outputPer1k: 0.5 },
        targets: [{ provider: 'mock', weight: 2 }],
      }] }),
    })
    expect(publishResponse.status).toBe(200)
    expect(await publishResponse.json()).toMatchObject({ accepted: true, generation: 2 })
    const currentResponse = await fetch(url, { headers })
    const current = await currentResponse.json() as RegistryBundleDocument & { models: Array<{ pricing?: unknown }> }
    expect(current.generation).toBe(2)
    expect(current.models[0]?.pricing).toEqual({ inputPer1k: 0.25, outputPer1k: 0.5 })
    expect(current.signature).toBe('')
    expect(current.contentDigest).toBe(registryDocumentDigest(current))

    await first.dispose()
    cleanup.pop()
    const restarted = await startControlPlane({ config, configPath })
    cleanup.push(() => restarted.dispose())
    const restored = await (await fetch(`${restarted.base}/admin/api/admin/registry/bundle`, { headers })).json() as { generation: number }
    expect(restored.generation).toBe(2)
  }, 20_000)

  it('persists each model update time across a restart', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml('seed-chat'))
    const config: CliConfig = {
      host: '127.0.0.1',
      dataDir: directory,
      deployEnv: 'dev',
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: join(directory, 'control.sqlite'),
        adminToken: ADMIN_TOKEN,
      },
    }
    const configPath = join(directory, 'gateway.config.yaml')
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const catalog = async (base: string): Promise<Array<{ id: string; updatedAt?: string }>> => {
      const response = await fetch(`${base}/admin/api/admin/catalog`, { headers })
      expect(response.status).toBe(200)
      return (await response.json() as { models: Array<{ id: string; updatedAt?: string }> }).models
    }

    const first = await startControlPlane({ config, configPath })
    cleanup.push(() => first.dispose())
    // Existing models are stamped on upgrade, so the column has a server value.
    expect(typeof (await catalog(first.base)).find(model => model.id === 'seed-chat')?.updatedAt).toBe('string')

    const published = await fetch(`${first.base}/admin/api/admin/registry/bundle`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        providers: [{ id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY' }],
        models: [{
          id: 'mock-chat', capabilities: ['chat'], tiers: ['balanced'],
          targets: [{ provider: 'mock', weight: 1 }],
        }],
      }),
    })
    expect(published.status).toBe(200)
    const stamped = (await catalog(first.base)).find(model => model.id === 'mock-chat')?.updatedAt
    expect(typeof stamped).toBe('string')

    // A second, changed publish stamps a new time (the first one is not frozen).
    await new Promise(resolve => setTimeout(resolve, 10))
    const republished = await fetch(`${first.base}/admin/api/admin/registry/bundle`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        providers: [{ id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY' }],
        models: [{
          id: 'mock-chat', capabilities: ['chat'], tiers: ['balanced'], notes: 'edited after the first publish',
          targets: [{ provider: 'mock', weight: 1 }],
        }],
      }),
    })
    expect(republished.status).toBe(200)
    const restamped = (await catalog(first.base)).find(model => model.id === 'mock-chat')?.updatedAt
    expect(typeof restamped).toBe('string')
    expect(restamped).not.toBe(stamped)

    await first.dispose()
    cleanup.pop()
    const restarted = await startControlPlane({ config, configPath })
    cleanup.push(() => restarted.dispose())
    expect((await catalog(restarted.base)).find(model => model.id === 'mock-chat')?.updatedAt).toBe(restamped)
  }, 20_000)

  it('persists the authoring draft and its per-model times, and clears it on publish', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml('seed-chat'))
    const config: CliConfig = {
      host: '127.0.0.1',
      dataDir: directory,
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: join(directory, 'control.sqlite'),
        adminToken: ADMIN_TOKEN,
      },
    }
    const configPath = join(directory, 'gateway.config.yaml')
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const draftUrl = (base: string): string => `${base}/admin/api/admin/registry/draft`
    type Draft = {
      models: Array<{ id: string; notes?: string }>
      savedAt: string
      updatedAt: Record<string, string>
    } | null

    const first = await startControlPlane({ config, configPath })
    cleanup.push(() => first.dispose())

    const empty = await (await fetch(draftUrl(first.base), { headers })).json() as { draft: Draft }
    expect(empty.draft).toBeNull()

    const seedModel = { id: 'seed-chat', capabilities: ['chat'], tiers: ['balanced'], notes: 'draft edit', targets: [{ provider: 'mock', weight: 1 }] }
    const addedModel = { id: 'added-chat', capabilities: ['chat'], tiers: [], targets: [{ provider: 'mock', weight: 1 }] }
    const saved = await fetch(draftUrl(first.base), {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ models: [seedModel, addedModel], changed: ['seed-chat', 'added-chat'] }),
    })
    expect(saved.status).toBe(200)
    const firstDraft = await saved.json() as Draft
    expect(firstDraft?.models.map(model => model.id)).toEqual(['seed-chat', 'added-chat'])
    expect(typeof firstDraft?.updatedAt['seed-chat']).toBe('string')
    expect(typeof firstDraft?.updatedAt['added-chat']).toBe('string')

    await new Promise(resolve => setTimeout(resolve, 10))
    // A second save that touches only seed-chat keeps added-chat's time.
    const second = await fetch(draftUrl(first.base), {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        models: [{ ...seedModel, notes: 'edited again' }, addedModel],
        changed: ['seed-chat'],
      }),
    })
    expect(second.status).toBe(200)
    const secondDraft = await second.json() as Draft
    expect(secondDraft?.updatedAt['seed-chat']).not.toBe(firstDraft?.updatedAt['seed-chat'])
    expect(secondDraft?.updatedAt['added-chat']).toBe(firstDraft?.updatedAt['added-chat'])

    // The draft survives a control-plane restart.
    const savedAt = secondDraft?.savedAt
    await first.dispose()
    cleanup.pop()
    const restarted = await startControlPlane({ config, configPath })
    cleanup.push(() => restarted.dispose())
    const restored = await (await fetch(draftUrl(restarted.base), { headers })).json() as { draft: Draft }
    expect(restored.draft?.savedAt).toBe(savedAt)
    expect(restored.draft?.models.map(model => model.id)).toEqual(['seed-chat', 'added-chat'])

    // Publishing the generation is the point where the draft stops being the
    // truth, so it is dropped.
    const published = await fetch(`${restarted.base}/admin/api/admin/registry/bundle`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        providers: [{ id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY' }],
        models: [{ id: 'seed-chat', capabilities: ['chat'], tiers: ['balanced'], notes: 'draft edit', targets: [{ provider: 'mock', weight: 1 }] }],
      }),
    })
    expect(published.status).toBe(200)
    const cleared = await (await fetch(draftUrl(restarted.base), { headers })).json() as { draft: Draft }
    expect(cleared.draft).toBeNull()
  }, 20_000)

  it('seeds the generation from registryPath, not the file beside the config', async () => {
    const directory = await workspace()
    const elsewhere = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml('beside-chat'))
    const registryPath = join(elsewhere, 'registry-alt.yaml')
    await writeFile(registryPath, registryYaml('alt-chat'))
    const config: CliConfig = {
      host: '127.0.0.1',
      dataDir: directory,
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: join(directory, 'control.sqlite'),
        adminToken: ADMIN_TOKEN,
      },
    }

    const running = await startControlPlane({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      registryPath,
    })
    cleanup.push(() => running.dispose())
    const bundle = await (await fetch(`${running.base}/admin/api/admin/registry/bundle`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })).json() as RegistryBundleDocument & { models: Array<{ id: string }> }
    expect(bundle.models.map(model => model.id)).toEqual(['alt-chat'])
    expect(bundle.generation).toBe(1)
    expect(bundle.signature).toBe('')
    expect(bundle.contentDigest).toBe(registryDocumentDigest(bundle))
  }, 20_000)

  it('projects the v3 virtual-model fields the console reads', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      '  - id: mock-eu',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '      - provider: mock-eu',
      'virtualModels:',
      '  - id: v_chat',
      '    upstreamRouting:',
      '      strategy: round_robin',
      '    maxAttempts: 3',
      '    models:',
      '      - model: mock-chat',
      '        providers: [mock-eu, mock]',
      '  - id: v_off',
      '    disabled: true',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))
    const running = await startControlPlane({
      config: {
        host: '127.0.0.1',
        dataDir: directory,
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          database: join(directory, 'control.sqlite'),
          adminToken: ADMIN_TOKEN,
        },
      },
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => running.dispose())

    const response = await fetch(`${running.base}/admin/api/admin/registry/virtual-models`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as {
      virtualModels: Array<{
        id: string
        models: Array<{ model: string; providers?: string[] }>
        upstreamRouting?: { strategy?: string }
        disabled: boolean
        maxAttempts?: number
        referencingKeys: number
      }>
    }
    // The strategy picker reads `upstreamRouting`; without the projection it
    // would render every VM as `disabled`.
    expect(body.virtualModels[0]).toMatchObject({
      id: 'v_chat',
      models: [{ model: 'mock-chat', providers: ['mock-eu', 'mock'] }],
      upstreamRouting: { strategy: 'round_robin' },
      disabled: false,
      maxAttempts: 3,
      referencingKeys: 0,
    })
    expect(body.virtualModels[1]).toMatchObject({ id: 'v_off', disabled: true })
  }, 20_000)

  it('publishes a body that carries the v3 list or only the deprecated alias', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml())
    const running = await startControlPlane({
      config: {
        host: '127.0.0.1',
        dataDir: directory,
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          database: join(directory, 'control.sqlite'),
          adminToken: ADMIN_TOKEN,
        },
      },
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => running.dispose())
    const url = `${running.base}/admin/api/admin/registry/bundle`
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }
    const source = {
      providers: [{ id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY' }],
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
    }
    const virtualModels = [{ id: 'v_pub', models: [{ model: 'mock-chat' }] }]

    // The v3 spelling: the list travels into the signed generation.
    const plural = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...source, virtualModels }) })
    expect(plural.status).toBe(200)
    const afterPlural = await (await fetch(url, { headers })).json() as { virtualModels: Array<{ id: string }> }
    expect(afterPlural.virtualModels.map(entry => entry.id)).toEqual(['v_pub'])

    // The one-release alias is read the same way, so a console built before the
    // rename still publishes a generation with the list.
    const alias = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...source, groups: virtualModels }) })
    expect(alias.status).toBe(200)
    const afterAlias = await (await fetch(url, { headers })).json() as { virtualModels: Array<{ id: string }> }
    expect(afterAlias.virtualModels.map(entry => entry.id)).toEqual(['v_pub'])
  }, 20_000)

  it('folds the deprecated groups alias at the publication seam', () => {
    const virtualModel = { id: 'v_pub', models: [{ model: 'mock-chat' }] }
    // The v3 name wins; the alias is read when it is the only spelling.
    expect(publicationVirtualModels({ generation: 1, providers: [], models: [], virtualModels: [virtualModel] }))
      .toEqual([virtualModel])
    expect(publicationVirtualModels({ generation: 1, providers: [], models: [], groups: [virtualModel] }))
      .toEqual([virtualModel])
    // Neither spelling means "no virtual models", not a crash.
    expect(publicationVirtualModels({ generation: 1, providers: [], models: [] })).toEqual([])
  })

  it('publishes an unsigned generation without any registry key', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml())
    const running = await startControlPlane({
      config: {
        host: '127.0.0.1',
        dataDir: directory,
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          database: join(directory, 'control.sqlite'),
          adminToken: ADMIN_TOKEN,
        },
      },
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => running.dispose())
    const response = await fetch(`${running.base}/admin/api/admin/registry/bundle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ providers: [{
        id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY',
      }], models: [{
        id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }],
      }] }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: true, generation: 2 })
    const current = await (await fetch(`${running.base}/admin/api/admin/registry/bundle`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })).json() as RegistryBundleDocument
    expect(current.generation).toBe(2)
    expect(current.signature).toBe('')
    expect(current.contentDigest).toBe(registryDocumentDigest(current))
  }, 20_000)
})
