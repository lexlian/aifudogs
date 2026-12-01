// SPDX-License-Identifier: Apache-2.0
/**
 * Design §4.7 point 5: with the gateway-config bundle channel wired, a registry
 * publication is an authoring act. It persists the generation, stages a bundle
 * draft, and tells the console `draft: true` instead of claiming a live publish.
 * Without a bundle channel the legacy result shape is preserved.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../src/control.ts'
import type { CliConfig } from '../src/config.ts'
import type { RunningControlPlane } from '../src/control.ts'

const ADMIN_TOKEN = 'registry-draft-test-token'
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-draft-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const REGISTRY_YAML = [
  'version: 1',
  'providers:',
  '  - id: mock',
  '    protocol: openai',
  'models:',
  '  - id: mock-chat',
  '    capabilities: [chat]',
  '    tiers: [balanced]',
  '    targets:',
  '      - provider: mock',
  '        weight: 1',
  '',
].join('\n')

async function controlConfig(directory: string, deployEnv?: 'dev'): Promise<CliConfig> {
  await writeFile(join(directory, 'registry.yaml'), REGISTRY_YAML)
  return {
    host: '127.0.0.1',
    ...(deployEnv === undefined ? {} : { deployEnv }),
    dataDir: directory,
    gatewayBundle: {
      url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream',
      publicKeys: {},
      strictVersionMode: true,
    },
    controlPlane: {
      host: '127.0.0.1',
      port: 0,
      database: join(directory, 'control.sqlite'),
      adminToken: ADMIN_TOKEN,
    },
  }
}

async function start(config: CliConfig, configPath: string): Promise<RunningControlPlane> {
  const running = await startControlPlane({ config, configPath })
  cleanup.push(() => running.dispose())
  return running
}

const publishBody = JSON.stringify({
  providers: [{
    id: 'mock', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'MOCK_API_KEY',
  }],
  models: [{
    id: 'mock-chat', capabilities: ['chat'], tiers: ['balanced'],
    pricing: { inputPer1k: 0.25, outputPer1k: 0.5 },
    targets: [{ provider: 'mock', weight: 1 }],
  }],
})

describe('registry publication as a bundle draft producer (§4.7)', () => {
  it('stages a draft, reports draft:true, and does not push the legacy registry event', async () => {
    const directory = await workspace()
    const config = await controlConfig(directory, 'dev')
    const configPath = join(directory, 'gateway.config.yaml')
    const running = await start(config, configPath)
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const registryUrl = `${running.base}/admin/api/admin/registry/bundle`

    // Subscribe to the legacy live-registry stream and drain the seed event so
    // any subsequent chunk can only come from a live publish.
    const stream = await fetch(`${running.base}/admin/registry/stream`, { headers })
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    await reader.read()

    const response = await fetch(registryUrl, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: publishBody,
    })
    expect(response.status).toBe(200)
    const result = await response.json() as {
      accepted: boolean
      generation: number
      draft?: boolean
      draftVersion?: number
    }
    expect(result.accepted).toBe(true)
    expect(result.generation).toBe(2)
    expect(result.draft).toBe(true)
    expect(result.draftVersion).toBeTypeOf('number')

    // A draft version with that number was actually created.
    const versions = await (await fetch(`${running.base}/admin/api/admin/bundle/versions`, { headers })).json() as Array<{
      version: number
      state: string
    }>
    expect(versions).toEqual(expect.arrayContaining([
      expect.objectContaining({ version: result.draftVersion, state: 'draft', authoredBy: 'registry-publish' }),
    ]))

    // The generation is persisted and becomes the draft compiler's source:
    // the staged document carries generation 2 even though the live registry
    // projection still reads the active bundle's generation 1.
    const draftDocument = await (await fetch(
      `${running.base}/admin/api/admin/bundle/versions/${String(result.draftVersion)}`,
      { headers },
    )).json() as { sections: { modelRegistry: { document: { generation: number } } } }
    expect(draftDocument.sections.modelRegistry.document.generation).toBe(2)

    // No `event: bundle` chunk on the legacy stream after the publication.
    const timedOut = Symbol('timed-out')
    const next = await Promise.race([
      reader.read(),
      new Promise<typeof timedOut>(resolve => setTimeout(() => resolve(timedOut), 700)),
    ])
    expect(next).toBe(timedOut)
    await reader.cancel()
  }, 20_000)

  it('keeps the legacy result shape when no bundle channel is configured', async () => {
    const directory = await workspace()
    const config = await controlConfig(directory)
    const configPath = join(directory, 'gateway.config.yaml')
    const running = await start(config, configPath)
    const response = await fetch(`${running.base}/admin/api/admin/registry/bundle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: publishBody,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: true, generation: 2 })
  }, 20_000)
})
