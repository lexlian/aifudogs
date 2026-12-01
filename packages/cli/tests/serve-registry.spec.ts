// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startGateway } from '../src/serve.ts'
import type { StartOptions } from '../src/serve.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * `serve` reads its models from `registry.yaml` (D69).
 *
 * The registry drives `/v1/models` and the price card, so the budget
 * pre-flight prices a request from the registry rather than the deployment
 * config. The config no longer has a `models[]` to read.
 */

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-registry-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The minimum a gateway needs to serve. */
function config(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [{
      key: 'sk-gw-registry-test',
      tenant: 'dev',
      principalId: 'developer',
      roles: ['admin'],
      // The entitlement is the data-plane authority.
      virtualModels: ['v_all'],
      operations: ['models:list'],
    }],
  }
}

/** Start a gateway and return the startup failure it produced. */
async function failure(options: StartOptions): Promise<StartupError> {
  try {
    const gateway = await startGateway(options)
    await gateway.dispose()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the gateway started; a startup failure was expected')
}

describe('the served registry', () => {
  it('lists the commits registry.yaml models, not the built-in mock', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: local-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '  - id: second-model',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: local-chat',
      '      - model: second-model',
      '',
    ].join('\n'))

    const gateway = await startGateway({ config: config(directory), configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())
    const response = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer sk-gw-registry-test' },
    })
    const body = await response.json() as { data: Array<{ id: string }> }
    // One entry per VM ref the key holds: the VM id, with its pairs
    // as `also_available_as` rather than a `<vm>/<model>` address that does not
    // exist.
    expect(body.data.map(model => model.id)).toEqual(['v_all'])
    expect((body.data[0] as { also_available_as?: string[] }).also_available_as)
      .toEqual(['mock/local-chat', 'mock/second-model'])
  }, 20_000)

  it('serves the registry named by registryPath, not the one beside the config', async () => {
    const directory = await workspace()
    const elsewhere = await workspace()
    // The beside-config file must lose: if the override were ignored, the
    // served id would be the one below.
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: beside-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: beside-chat',
      '',
    ].join('\n'))
    const registryPath = join(elsewhere, 'registry-alt.yaml')
    await writeFile(registryPath, [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: alt-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: alt-chat',
      '',
    ].join('\n'))

    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      registryPath,
    })
    cleanup.push(() => gateway.dispose())
    const response = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer sk-gw-registry-test' },
    })
    const body = await response.json() as { data: Array<{ id: string }> }
    expect(body.data.map(model => model.id)).toEqual(['v_all'])
  }, 20_000)

  it('refuses to start on a malformed registry instead of serving the mock', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), 'models: [unclosed\n')
    const error = await failure({ config: config(directory), configPath: join(directory, 'gateway.config.yaml') })
    expect(error.diagnostic.path).toBe(join(directory, 'registry.yaml'))
    expect(error.diagnostic.cause).toMatch(/valid YAML/i)
  }, 20_000)

  it('reads the seed modelRegistry.seed names beside the config, whatever the cwd', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    // The file sits beside the config, not the working directory: the path is a
    // file reference, the same rule the guardrail `file:` refs follow.
    await writeFile(join(directory, 'registry-embed.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: embedded-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: embedded-chat',
      '',
    ].join('\n'))

    const gateway = await startGateway({
      config: { ...config(directory), modelRegistry: { seed: 'registry-embed.yaml' } },
      configPath,
    })
    cleanup.push(() => gateway.dispose())
    const response = await globalThis.fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer sk-gw-registry-test' },
    })
    const body = await response.json() as { data: Array<{ also_available_as?: string[] }> }
    expect(body.data[0]?.also_available_as).toEqual(['mock/embedded-chat'])
  }, 20_000)

  it('refuses to start when the seed the config names is absent', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    const error = await failure({
      config: { ...config(directory), modelRegistry: { seed: 'registry-missing.yaml' } },
      configPath,
    })
    // The diagnostic names the resolved path, so an operator can see which file
    // it looked for instead of wondering why the fallback catalogue served.
    expect(error.diagnostic.path).toBe(join(directory, 'registry-missing.yaml'))
    expect(error.diagnostic.cause).toMatch(/seed/i)
  }, 20_000)

  it('prices the budget pre-flight from the registry, not the config', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    const budgets = { enabled: true }

    // The built-in mock is unpriced, so a budget cannot be enforced: that is a
    // startup failure, not a silently unlimited gateway.
    const unpriced = await failure({ config: { ...config(directory), budgets }, configPath })
    expect(unpriced.message).toMatch(/priced model/)

    // A registry descriptor with rates satisfies the same check; the startup
    // then stops at the next budget requirement — the node-local snapshot
    // source is absent — which proves the card was built from the registry.
    const priced: ModelDescriptor = {
      id: 'priced-model',
      capabilities: ['chat'],
      targets: [{ provider: 'mock', weight: 1 }],
      pricing: { inputPer1k: 0.00015, outputPer1k: 0.0006 },
    }
    const withRates = await failure({ config: { ...config(directory), budgets }, configPath, models: [priced] })
    expect(withRates.diagnostic.cause).toMatch(/budget snapshot/)
    expect(withRates.diagnostic.received).toMatch(/no control database/)
  }, 20_000)
})
