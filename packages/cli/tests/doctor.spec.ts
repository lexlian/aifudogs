// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import type { CliConfig, GatewayBundleConfig } from '../src/config.ts'
import {
  bundleCheck,
  BUNDLE_CHECK_NAME,
  priceSourceCheck,
  PRICE_SOURCE_CHECK_NAME,
  runDoctor,
  spendCheck,
  vendorCheck,
} from '../src/doctor.ts'

const directories: string[] = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

describe('doctor upstream credential injection', () => {
  it('uses the configured provider reference in the model-list request header', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-'))
    directories.push(directory)
    vi.stubEnv('AIFUDOGS_DOCTOR_TEST_KEY', 'sk-doctor-test')

    let authorization: string | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/admin/api/status')) return new Response('{}', { status: 404 })
      authorization = new Headers(init?.headers).get('authorization') ?? undefined
      return new Response(JSON.stringify({ data: [{ id: 'served-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const provider: ModelProvider = {
      id: 'test-provider',
      protocol: 'openai',
      baseUrl: 'https://provider.example.test/v1',
      credentialRef: 'AIFUDOGS_DOCTOR_TEST_KEY',
    }
    const model: ModelDescriptor = {
      id: 'logical-model',
      capabilities: ['chat'],
      targets: [{ provider: provider.id }],
    }
    const config: CliConfig = {
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
    }

    const report = await runDoctor(config, join(directory, 'gateway.config.yaml'), [model], [provider])

    expect(authorization).toBe('Bearer sk-doctor-test')
    expect(report.checks.find(check => check.name === 'upstream')).toMatchObject({ status: 'ok' })
  })
})

/** A bundle-configured deployment with a deterministic control connection. */
async function bundleConfig(overrides: Partial<CliConfig> = {}): Promise<CliConfig> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-bundle-'))
  directories.push(directory)
  const gatewayBundle: GatewayBundleConfig = {
    url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream',
    token: 'bundle-token',
    publicKeys: { dev: 'pem' },
  }
  return {
    deployEnv: 'dev',
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    controlPlane: { host: '127.0.0.1', port: 9080, adminToken: 'cp-token' },
    gatewayBundle,
    ...overrides,
  }
}

/** Stub the control plane's bundle routes; everything else is irrelevant here. */
function stubBundle(handler: (path: string, init?: RequestInit) => Response): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/admin/api/status')) return new Response('{}', { status: 404 })
    return handler(url, init)
  }))
}

describe('doctor bundle channel', () => {
  it('reports the active version, pending sections and the activation actors', async () => {
    const config = await bundleConfig()
    let authorization: string | null = null
    stubBundle((path, init) => {
      if (path.endsWith('/admin/api/admin/bundle/versions')) {
        authorization = new Headers(init?.headers).get('authorization')
        return new Response(JSON.stringify([{
          version: 7,
          state: 'active',
          reason: 'ship guardrail',
          authoredBy: 'alice@acme',
          confirmedBy: 'bob@acme',
          pendingSections: ['deploymentConfig'],
        }]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('[]', { status: 200 })
    })
    const check = await bundleCheck(config)
    expect(check).toMatchObject({ name: BUNDLE_CHECK_NAME, status: 'ok' })
    expect(check.detail).toContain('deployEnv: dev')
    expect(check.detail).toContain('active version 7')
    expect(check.detail).toContain('pendingSections: deploymentConfig')
    expect(check.detail).toContain('last activation reason: ship guardrail')
    expect(check.detail).toContain('author: alice@acme')
    expect(check.detail).toContain('confirmer: bob@acme')
    expect(authorization).toBe('Bearer cp-token')
  })

  it('names the retention cap and warns on an unusually large one', async () => {
    const config = await bundleConfig({ gatewayBundle: {
      url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream',
      publicKeys: { dev: 'pem' },
      keepVersions: 50,
    } })
    stubBundle(path => path.endsWith('/admin/api/admin/bundle/versions')
      ? new Response(JSON.stringify([{ version: 7, state: 'active' }]), { status: 200 })
      : new Response('[]', { status: 200 }))
    expect((await bundleCheck(config)).detail).toContain('bundle versions 1/50 · pruning active')

    config.gatewayBundle = { ...config.gatewayBundle!, keepVersions: 20000 }
    expect((await bundleCheck(config)).detail).toContain('warning: keepVersions=20000 exceeds 10000')
  })

  it('warns, not fails, on 501 not_configured and never drops the exit code', async () => {
    const config = await bundleConfig()
    stubBundle(() => new Response(JSON.stringify({ error: { code: 'not_configured', message: 'no bundle port' } }), { status: 501 }))
    const check = await bundleCheck(config)
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('deployEnv: dev')
    const report = await runDoctor(config, join(config.dataDir!, 'gateway.config.yaml'))
    expect(report.ok).toBe(true)
    expect(report.checks.find(entry => entry.name === BUNDLE_CHECK_NAME)?.status).toBe('warn')
  })

  it('fails when the control plane is reachable but reports no active bundle', async () => {
    const config = await bundleConfig()
    stubBundle(() => new Response(JSON.stringify([{ version: 4, state: 'draft' }]), { status: 200 }))
    const check = await bundleCheck(config)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('no active GatewayConfigBundle version')

    stubBundle(() => new Response('{}', { status: 500 }))
    expect((await bundleCheck(config)).status).toBe('fail')
  })

  it('warns, not fails, when the control plane cannot be reached', async () => {
    const config = await bundleConfig()
    vi.stubGlobal('fetch', (async () => {
      throw new Error('ECONNREFUSED 127.0.0.1:9080')
    }) as typeof fetch)
    const check = await bundleCheck(config)
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('control plane unreachable at http://127.0.0.1:9080')
    expect(check.detail).toContain('ECONNREFUSED')
  })

  it('fails a version history that is not an array', async () => {
    const config = await bundleConfig()
    stubBundle(() => new Response(JSON.stringify({ versions: [] }), { status: 200 }))
    const check = await bundleCheck(config)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('the bundle version history is unreadable')
    expect(check.detail).toContain('not an array')
  })

  it('falls back to the instance ACKs and deduplicates their pending sections', async () => {
    const config = await bundleConfig()
    stubBundle(path => path.endsWith('/admin/api/admin/bundle/versions')
      ? new Response(JSON.stringify([{ version: 7, state: 'active' }]), { status: 200 })
      : new Response(JSON.stringify([
        { pendingSections: ['deploymentConfig', 9, 'policy'] },
        { pendingSections: ['policy'] },
        {},
      ]), { status: 200 }))
    const check = await bundleCheck(config)
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('pendingSections: deploymentConfig, policy')
  })

  it('reports an empty marker as none and an unusable fallback as unknown', async () => {
    const config = await bundleConfig()
    stubBundle(() => new Response(JSON.stringify([
      { version: 7, state: 'active', pendingSections: [] },
    ]), { status: 200 }))
    expect((await bundleCheck(config)).detail).toContain('pendingSections: none')

    // The fallback answered HTTP 200 with a body that is not a fleet array, so
    // the row says 'unknown' rather than inventing a clean fleet.
    stubBundle(path => path.endsWith('/admin/api/admin/bundle/versions')
      ? new Response(JSON.stringify([{ version: 7, state: 'active' }]), { status: 200 })
      : new Response('{}', { status: 200 }))
    const unknown = await bundleCheck(config)
    expect(unknown.status).toBe('ok')
    expect(unknown.detail).toContain('pendingSections: unknown')
  })

  it('adds no bundle check and no failure for a legacy deployment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-legacy-'))
    directories.push(directory)
    stubBundle(() => new Response('{}', { status: 500 }))
    const report = await runDoctor(
      { dataDir: directory, ledger: join(directory, 'usage.jsonl') },
      join(directory, 'gateway.config.yaml'),
    )
    expect(report.ok).toBe(true)
    expect(report.checks.some(check => check.name === BUNDLE_CHECK_NAME)).toBe(false)
  })
})

/** The spend row judges shipping the way `serve` derives it, not the raw file. */
describe('doctor spend row', () => {
  const path = '/tmp/gateway.config.yaml'

  it('derives the shipping URL from the embedded control plane instead of failing config', () => {
    const check = spendCheck({
      controlPlane: { host: '127.0.0.1', port: 9080, adminToken: 'cp-token' },
      usageShip: { enabled: true },
    }, path)
    expect(check).toMatchObject({ name: 'spend-data', status: 'warn' })
    expect(check.detail).toContain('derived from the embedded control plane at http://127.0.0.1:9080/admin/api')
    // The warning is the missing budget source, not the derived transport.
    expect(check.detail).toContain('no budget source')
  })

  it('goes green when a budget source and the embedded control plane are present', () => {
    const check = spendCheck({
      controlPlane: { port: 9080 },
      usageShip: { enabled: true },
      budgets: { url: 'http://127.0.0.1:9080/admin/api' },
    }, path)
    expect(check).toMatchObject({ name: 'spend-data', status: 'ok' })
    expect(check.detail).toContain('spend reads the shipped ledger')
  })

  it('fails a foreign URL and a URL-less section with no control plane', () => {
    const foreign = spendCheck({
      controlPlane: { port: 9080 },
      usageShip: { url: 'http://other:9080/admin/api' },
      budgets: {},
    }, path)
    expect(foreign.status).toBe('fail')
    expect(foreign.detail).toContain('names http://other:9080/admin/api')

    const missing = spendCheck({ usageShip: { enabled: true } }, path)
    expect(missing.status).toBe('fail')
    expect(missing.detail).toContain(path)
    expect(missing.detail).toContain('usageShip.url')
  })

  it('still warns when shipping is off', () => {
    expect(spendCheck({}, path)).toMatchObject({ status: 'warn' })
    expect(spendCheck({ usageShip: { enabled: false }, budgets: {} }, path)).toMatchObject({ status: 'warn' })
  })

  it('fails a separate control plane with no token, and reads the token sources it does accept', () => {
    vi.stubEnv('AIFUDOGS_CONTROL_ADMIN_KEY', undefined)
    const missing = spendCheck({
      usageShip: { enabled: true, url: 'http://cp.test/admin/api' },
      budgets: {},
    }, path)
    expect(missing.status).toBe('fail')
    expect(missing.detail).toContain(path)
    expect(missing.detail).toContain('names no token')

    vi.stubEnv('DOCTOR_SHIP_TOKEN', 'ship-token')
    const named = spendCheck({
      usageShip: { enabled: true, url: 'http://cp.test/admin/api', tokenEnv: 'DOCTOR_SHIP_TOKEN' },
      budgets: {},
    }, path)
    expect(named).toMatchObject({ name: 'spend-data', status: 'ok' })

    vi.stubEnv('AIFUDOGS_CONTROL_ADMIN_KEY', 'ambient-token')
    const ambient = spendCheck({
      usageShip: { enabled: true, url: 'http://cp.test/admin/api' },
      budgets: {},
    }, path)
    expect(ambient.status).toBe('ok')
  })
})

describe('doctor identity row', () => {
  it('loads a valid identity document and reports the record count', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-identity-'))
    directories.push(directory)
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({ version: 1, org: { orgId: 'dev' }, keys: [] }))

    const report = await runDoctor(
      { dataDir: directory, ledger: join(directory, 'usage.jsonl'), identityFile },
      join(directory, 'gateway.config.yaml'),
    )
    const check = report.checks.find(entry => entry.name === 'identity')!
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('0 key(s)')
    expect(check.detail).toContain(identityFile)
  })

  it('reports the control-plane key family when no identityFile is set', async () => {
    // The running gateway authenticates through the signed bundle; calling that
    // "standalone mode: no virtual-key authentication" was a false warning.
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-identity-'))
    directories.push(directory)

    const report = await runDoctor(
      { dataDir: directory, ledger: join(directory, 'usage.jsonl'), controlPlane: { config: { publicKeys: [] } } },
      join(directory, 'gateway.config.yaml'),
    )
    const check = report.checks.find(entry => entry.name === 'identity')!
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('control plane')
  })

  it('counts loopback development keys as a credential family', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-identity-'))
    directories.push(directory)

    const report = await runDoctor(
      {
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        apiKeys: [{ key: 'sk-gw-dev-local', org: 'dev', department: 'dev', team: 'dev', project: 'dev', application: 'dev' }],
      },
      join(directory, 'gateway.config.yaml'),
    )
    const check = report.checks.find(entry => entry.name === 'identity')!
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('1 loopback development key')
  })

  it('fails an identity document that will not load', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-identity-'))
    directories.push(directory)
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, 'not an identity document\n')

    const report = await runDoctor(
      { dataDir: directory, ledger: join(directory, 'usage.jsonl'), identityFile },
      join(directory, 'gateway.config.yaml'),
    )
    const check = report.checks.find(entry => entry.name === 'identity')!
    expect(check.status).toBe('fail')
    expect(check.detail).toContain(identityFile)
  })
})

describe('doctor vendor row', () => {
  it('fails when the manifest README cannot be read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-vendor-'))
    directories.push(root)
    await mkdir(join(root, 'vendor', 'README.md'), { recursive: true })

    const check = await vendorCheck(root)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('README.md')
  })

  it('fails a listed package that is absent and passes once every directory exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-vendor-'))
    directories.push(root)
    await mkdir(join(root, 'vendor'), { recursive: true })
    await writeFile(
      join(root, 'vendor', 'README.md'),
      '| package | licence |\n| --- | --- |\n| `alpha/` | Apache-2.0 |\n| `beta/` | MIT |\n',
    )

    const missing = await vendorCheck(root)
    expect(missing.status).toBe('fail')
    expect(missing.detail).toContain('alpha')
    expect(missing.detail).toContain('beta')

    await mkdir(join(root, 'vendor', 'alpha'))
    await mkdir(join(root, 'vendor', 'beta'))
    const present = await vendorCheck(root)
    expect(present.status).toBe('ok')
    expect(present.detail).toContain('2 package(s)')
  })

  it('warns when the checkout has no vendor tree at all', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-vendor-'))
    directories.push(root)
    const check = await vendorCheck(root)
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('no vendor/')
  })
})

/** The live price-source row: it reports the source, not the config's guess. */
describe('doctor price-source row', () => {
  /** Stub only the data-plane status route. */
  function stubStatus(catalog: unknown): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/admin/api/status')) {
        return new Response(JSON.stringify({ catalog }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }))
  }

  it('names the selected source, its state and digest, and labels the ETag a transport revision', async () => {
    stubStatus({
      id: 'upstream', kind: 'website', state: 'selected', selected: true,
      digest: 'sha256:abc123', sha256: 'sha256:abc123', revision: '"v7"',
      ageSeconds: 42, stale: false,
      website: 'https://raw.githubusercontent.com/pydantic/genai-prices/main/prices/new_data/v2/data.json',
    })
    const check = await priceSourceCheck({ host: '127.0.0.1', port: 8080 })
    expect(check.name).toBe(PRICE_SOURCE_CHECK_NAME)
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('selected upstream (website)')
    expect(check.detail).toContain('state selected')
    expect(check.detail).toContain('digest sha256:abc123')
    expect(check.detail).toContain('transport revision "v7"')
    expect(check.detail).toContain('age 42s')
    expect(check.detail).toContain('rolling main URL is development only')
    expect(check.detail).not.toContain('version "v7"')
  })

  it('goes red on a pin mismatch and stays quiet when nothing is reported', async () => {
    stubStatus({
      id: 'upstream', kind: 'website', state: 'stale', stale: true,
      digest: 'sha256:last-good', revision: '"v7"',
      lastError: 'sha256 pin mismatch: expected sha256:aaa, received sha256:bbb',
    })
    const failed = await priceSourceCheck({})
    expect(failed.status).toBe('fail')
    expect(failed.detail).toContain('state stale')
    expect(failed.detail).toContain('sha256 pin mismatch')

    stubStatus(null)
    const quiet = await priceSourceCheck({})
    expect(quiet.status).toBe('warn')
    expect(quiet.detail).toContain('no price source reported')
  })

  it('warns when a website source has no sha256 pin', async () => {
    stubStatus({ id: 'internal-sheet', kind: 'website', state: 'selected', website: 'https://x.test/data.json' })
    const check = await priceSourceCheck({})
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('no sha256 pin configured')
  })
})
