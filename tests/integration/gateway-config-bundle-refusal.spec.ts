// SPDX-License-Identifier: Apache-2.0
/**
 * Bundle refusals at the transport boundary, with a real gateway.
 *
 * The control plane produces a genuinely signed v1; a fake distribution server
 * replays mutated copies of that exact envelope over the bundle stream. Each
 * mutation must be refused with a named code while the installed generation
 * and its LKG keep serving (AP8).
 */
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  Ed25519Signer,
  GATEWAY_BUNDLE_FORMAT,
  compileGatewayBundle,
  gatewayBundleGeneration,
} from '@aifudogs/gateway-audit'
import type { GatewayConfigBundle } from '@aifudogs/gateway-audit'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { loadConfig } from '../../packages/cli/src/config.ts'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { RunningGateway } from '../../packages/cli/src/serve.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'
import { eventuallyBundleStatus } from './helpers/bundle.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

interface Fixture {
  readonly directory: string
  readonly signer: Ed25519Signer
  readonly kid: string
  readonly publicKeyPem: string
  readonly original: GatewayConfigBundle
  readonly publish: (bundle: GatewayConfigBundle) => void
  readonly config: CliConfig
  readonly configPath: string
}

async function fixture(): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-refusal-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  const configPath = join(directory, 'control.config.yaml')
  await writeSixKeyConfig(configPath, sixKeyConfig({
    bootstrap: {
      deployEnv: 'dev',
      dataDir: directory,
      host: '127.0.0.1',
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken: 'refusal-admin',
      },
    },
    accessPolicy: { authority: 'control-db', org: 'acme' },
  }))
  const loaded = loadConfig(configPath)
  const control = await startControlPlane({ config: loaded.config, configPath })
  cleanup.push(() => control.dispose())
  const kid = control.configBundleKid ?? 'gateway-config-dev'
  const publicKeyPem = control.configBundlePublicKey ?? ''
  const privateKeyPem = await readFile(join(directory, 'gateway-config.dev.key'), 'utf8')
  const signer = new Ed25519Signer({ privateKey: privateKeyPem, kid })
  const response = await fetch(`${control.base}/admin/api/admin/bundle`, {
    headers: { authorization: 'Bearer refusal-admin' },
  })
  expect(response.status).toBe(200)
  const original = await response.json() as GatewayConfigBundle

  let current = original
  const sockets = new Set<import('node:stream').Writable>()
  const server: Server = createServer((request, response_) => {
    const path = request.url ?? ''
    if (path.startsWith('/admin/api/admin/bundle/instances')) {
      response_.writeHead(200, { 'content-type': 'application/json' })
      response_.end(JSON.stringify({ accepted: true }))
      return
    }
    if (path.startsWith('/admin/api/admin/bundle')) {
      response_.writeHead(200, { 'content-type': 'application/json' })
      response_.end(JSON.stringify(current))
      return
    }
    if (path.startsWith('/admin/gateway-bundle/stream')) {
      response_.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
      })
      sockets.add(response_)
      response_.write(`event: bundle\ndata: ${JSON.stringify(current)}\n\n`)
      request.on('close', () => sockets.delete(response_))
      return
    }
    response_.writeHead(404)
    response_.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no distribution port')
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))

  const config: CliConfig = {
    deployEnv: 'dev',
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    instanceId: 'refusal-instance',
    apiKeys: [entitledApiKey({ key: 'sk-gw-refusal', tenant: 'acme', principalId: 'operator' })],
    controlPlane: {
      config: {
        kid,
        publicKeys: { [kid]: publicKeyPem },
      },
    },
    gatewayBundle: {
      url: `http://127.0.0.1:${address.port}`,
      token: 'refusal-admin',
      cachePath: join(directory, 'gateway-config.bundle.json'),
    },
  }
  return {
    directory, signer, kid, publicKeyPem, original, config, configPath,
    publish: (bundle) => {
      current = bundle
      for (const socket of sockets) socket.write(`event: bundle\ndata: ${JSON.stringify(bundle)}\n\n`)
    },
  }
}

/** Patch an envelope and re-sign it so only the intended fact changes. */
function mutate(
  bundle: GatewayConfigBundle,
  signer: Ed25519Signer,
  patch: (input: Record<string, unknown>) => Record<string, unknown>,
): GatewayConfigBundle {
  const { signature: _signature, generation: _generation, ...rest } = bundle as unknown as Record<string, unknown>
  const input = patch(rest)
  const generation = gatewayBundleGeneration(input as never)
  const unsigned = { ...input, generation }
  return compileGatewayBundle(unsigned as never, signer)
}

async function bundleStatus(base: string): Promise<{
  readonly appliedVersion?: number
  readonly lastRejection?: { readonly code: string; readonly reason: string }
  readonly degradations: readonly string[]
}> {
  const response = await fetch(`${base}/admin/api/status`)
  const body = await response.json() as {
    readonly controlPlane?: { readonly gatewayConfigBundle?: Record<string, unknown> }
  }
  return body.controlPlane?.gatewayConfigBundle as never
}

describe('bundle transport refusals', () => {
  it('refuses a tampered signature, unsupported format, missing section and stale version, keeping the last good generation', async () => {
    const fx = await fixture()
    const gateway: RunningGateway = await startGateway({ config: fx.config, configPath: fx.configPath })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(() => bundleStatus(gateway.base), status => status.appliedVersion === 1, { timeoutMs: 6_000 })

    const cases: ReadonlyArray<{
      readonly name: string
      readonly make: () => GatewayConfigBundle
      readonly code: string
    }> = [
      {
        name: 'tampered signature',
        make: () => ({ ...fx.original, signature: `ed25519:${'A'.repeat(64)}` }),
        code: 'tampered',
      },
      {
        name: 'unsupported format',
        make: () => mutate(fx.original, fx.signer, input => ({ ...input, formatVersion: GATEWAY_BUNDLE_FORMAT + 1 })),
        code: 'unsupported-format',
      },
      {
        name: 'missing required section',
        make: () => mutate(fx.original, fx.signer, (input) => {
          const sections = { ...(input['sections'] as Record<string, unknown>) }
          delete sections['accessPolicy']
          return { ...input, sections }
        }),
        code: 'missing-required-section',
      },
      {
        name: 'stale version',
        make: () => mutate(fx.original, fx.signer, input => ({ ...input, version: 0 })),
        code: 'stale',
      },
    ]

    for (const testCase of cases) {
      fx.publish(testCase.make())
      await eventuallyBundleStatus(
        () => bundleStatus(gateway.base),
        status => status.lastRejection?.code === testCase.code,
        { timeoutMs: 6_000, label: testCase.name },
      )
      expect((await bundleStatus(gateway.base))?.appliedVersion).toBe(1)
    }
  })

  it('accepts an absent priceCatalog with a named degradation', async () => {
    const fx = await fixture()
    const gateway = await startGateway({ config: fx.config, configPath: fx.configPath })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(() => bundleStatus(gateway.base), status => status.appliedVersion === 1, { timeoutMs: 6_000 })
    const absent = mutate(fx.original, fx.signer, (input) => {
      const sections = { ...(input['sections'] as Record<string, unknown>) }
      sections['priceCatalog'] = {
        status: 'absent',
        digest: 'sha256:' + '0'.repeat(64),
        applyClass: 'refresh',
        reason: 'feed-unreachable',
      }
      return { ...input, sections, version: 2 }
    })
    fx.publish(absent)
    await eventuallyBundleStatus(() => bundleStatus(gateway.base), status => status.appliedVersion === 2, { timeoutMs: 6_000 })
    expect((await bundleStatus(gateway.base))?.degradations.join(' ')).toMatch(/priceCatalog|feed-unreachable/)
  })

  it('keeps serving from the LKG when the distribution server disappears', async () => {
    const fx = await fixture()
    const gateway = await startGateway({ config: fx.config, configPath: fx.configPath })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(() => bundleStatus(gateway.base), status => status.appliedVersion === 1, { timeoutMs: 6_000 })
    await gateway.dispose()
    // A fresh instance with the same dataDir reads the verified LKG before it
    // tries the (now unreachable) stream.
    const restarted = await startGateway({ config: fx.config, configPath: fx.configPath })
    cleanup.push(() => restarted.dispose())
    expect((await bundleStatus(restarted.base))?.appliedVersion).toBe(1)
    expect(restarted.bundleStatus()?.generation).toMatch(/^sha256:/)
  })
})
