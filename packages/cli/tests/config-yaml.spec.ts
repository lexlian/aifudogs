// SPDX-License-Identifier: Apache-2.0
import { readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  type CliConfig,
  CONFIG_DOCUMENT_KEYS,
  configBundlePinsOf,
  DEFAULT_CONFIG_PATH,
  defaultConfig,
  defaultConfigDocument,
  documentOfConfig,
  dumpConfigYaml,
  loadConfig,
  orgOf,
  priceSourcesOf,
  redactConfig,
  sourcesOf,
} from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * The strict six-key schema.
 *
 * `bootstrap`, `deploymentConfig`, `accessPolicy`, `budget`, `modelRegistry`
 * and `priceCatalog` are the only accepted top-level keys. Unknown keys, a
 * flat managed key, a removed HMAC/registry field, a missing instanceId and a
 * `gatewayBundle` that carries its own pin are startup failures.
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
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-yaml-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** Write a config body and return its path. */
async function configWith(body: string): Promise<string> {
  const directory = await workspace()
  const path = join(directory, 'gateway.config.yaml')
  await writeFile(path, body)
  return path
}

/** A minimal valid document with one extra YAML fragment appended. */
function valid(bootstrap = '', deployment = ''): string {
  return [
    'bootstrap:',
    '  instanceId: test-instance',
    '  host: 127.0.0.1',
    '  port: 8080',
    bootstrap,
    'deploymentConfig: {}',
    deployment,
    '',
  ].join('\n')
}

/** Capture the startup error a call raised. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

describe('the six-key document', () => {
  it('defaults the path and emits every section', () => {
    expect(DEFAULT_CONFIG_PATH).toBe('config/gateway.config.yaml')
    const document = defaultConfigDocument()
    expect(Object.keys(document)).toEqual([...CONFIG_DOCUMENT_KEYS])
    expect(document.bootstrap.instanceId).toBe('default')
    expect(document.deploymentConfig).toMatchObject({ maxAttempts: 3 })
    expect(document.accessPolicy.org).toBeTruthy()
    expect(defaultConfig()).not.toHaveProperty('models')
  })

  it('accepts the built-in document through the loader', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, [
      'bootstrap:',
      '  instanceId: default',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const loaded = loadConfig(path)
    expect(loaded.config.port).toBe(8080)
    expect(loaded.config.dataDir).toBe('data')
    expect(loaded.config.deployEnv).toBe('prod')
    expect(documentOfConfig(loaded.config).bootstrap.instanceId).toBe('default')
  })

  it('falls back to the built-in defaults when the file is absent', async () => {
    const directory = await workspace()
    const loaded = loadConfig(join(directory, 'gateway.config.yaml'))
    expect(loaded.found).toBe(false)
    expect(loaded.config.port).toBe(8080)
    expect(loaded.config.dataDir).toBe('data')
    expect(loaded.config.deployEnv).toBe('prod')
  })

  it('parses nested sections and keeps ISO timestamps as strings', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: nested',
      '  host: 0.0.0.0',
      '  port: 9100',
      '  dataDir: ./state',
      '  apiKeys:',
      '    - key: sk-gw-dev',
      '      tenant: acme',
      '      models: [mock/chat]',
      '      dataRegion: eu-west-1',
      'deploymentConfig:',
      '  pricing:',
      "    validFrom: '2026-01-01T00:00:00Z'",
      '',
    ].join('\n'))

    const loaded = loadConfig(path)
    expect(loaded.found).toBe(true)
    expect(loaded.config.host).toBe('0.0.0.0')
    expect(loaded.config.port).toBe(9100)
    expect(loaded.config.instanceId).toBe('nested')
    expect(loaded.config.apiKeys).toEqual([{
      key: 'sk-gw-dev', tenant: 'acme', models: ['mock/chat'], dataRegion: 'eu-west-1',
    }])
    expect(loaded.config.pricing?.validFrom).toBe('2026-01-01T00:00:00Z')
  })

  it('refuses models[] and names registry.yaml', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      'deploymentConfig: {}',
      'models:',
      '  - id: mock-chat',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.expected).toBe('registry.yaml')
    expect(error.diagnostic.next).toContain('registry.yaml')
  })
})

describe('strict rejection', () => {
  it.each([
    ['host', 'bootstrap.host'],
    ['cache', 'deploymentConfig.cache'],
    ['audit', 'deploymentConfig.audit'],
    ['pricing', 'deploymentConfig.pricing'],
    ['console', 'deploymentConfig.console'],
    ['budgets', 'budget (descriptors and source)'],
    ['controlPlane', 'bootstrap.controlPlane'],
    ['tokenizer', 'bootstrap.tokenizer'],
  ])('refuses the flat key %s and names %s', async (key, replacement) => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      'deploymentConfig: {}',
      `${key}: {}`,
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toContain(`"${key}"`)
    expect(error.diagnostic.expected).toBe(replacement)
    expect(error.diagnostic.next).toContain(replacement.split(' ')[0])
  })

  it('refuses an unknown top-level key', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      'deploymentConfig: {}',
      'mystery: true',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.cause).toContain('mystery')
    expect(error.diagnostic.expected).toBe(CONFIG_DOCUMENT_KEYS.join(', '))
  })

  it('refuses a managed key nested in bootstrap', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  cache: {}',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.expected).toBe('deploymentConfig.cache')
  })

  it('refuses a bootstrap key nested in deploymentConfig', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      'deploymentConfig:',
      '  host: 127.0.0.1',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.expected).toBe('bootstrap.host')
  })
})

describe('bootstrap identity and pins', () => {
  it('requires a non-empty instanceId', async () => {
    const missing = await configWith('deploymentConfig: {}\n')
    expect(startupError(() => loadConfig(missing)).diagnostic.cause).toContain('bootstrap')

    const empty = await configWith('bootstrap:\n  instanceId: ""\ndeploymentConfig: {}\n')
    const error = startupError(() => loadConfig(empty))
    expect(error.diagnostic.cause).toContain('bootstrap.instanceId')
    expect(error.diagnostic.expected).toContain('non-empty string')
  })

  it('refuses gatewayBundle.publicKeys, kid and instanceId', async () => {
    for (const [key, replacement] of [
      ['publicKeys', 'controlPlane.config.publicKeys'],
      ['kid', 'controlPlane.config.kid'],
      ['instanceId', 'bootstrap.instanceId'],
    ] as const) {
      const path = await configWith([
        'bootstrap:',
        '  instanceId: x',
        '  controlPlane:',
        '    config:',
        '      publicKeys:',
        '        k: k.pem',
        '  gatewayBundle:',
        '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
        `    ${key}: ${key === 'publicKeys' ? '{ k: k.pem }' : 'x'}`,
        'deploymentConfig: {}',
        '',
      ].join('\n'))
      const error = startupError(() => loadConfig(path))
      expect(error.diagnostic.expected).toBe(replacement)
    }
  })

  it('requires controlPlane.config.publicKeys for a bundle channel', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  gatewayBundle:',
      '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.expected).toBe('controlPlane.config.publicKeys')
  })

  it('keeps the pin and kid on controlPlane, not the runtime gatewayBundle', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    config:',
      '      kid: config-bundle-dev',
      '      signingKey: signing.pem',
      '      publicKeys:',
      '        config-bundle-dev: pin.pem',
      '  gatewayBundle:',
      '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const loaded = loadConfig(path)
    expect(loaded.config.gatewayBundle?.publicKeys).toBeUndefined()
    expect(loaded.config.gatewayBundle?.kid).toBeUndefined()
    const controlPlane = loaded.config.controlPlane as {
      readonly config?: { readonly publicKeys?: Record<string, string>; readonly kid?: string }
    }
    expect(controlPlane.config?.publicKeys).toEqual({ 'config-bundle-dev': 'pin.pem' })
    expect(controlPlane.config?.kid).toBe('config-bundle-dev')
  })

  it('requires both halves of controlPlane.login and redacts the credential', async () => {
    const missing = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    login:',
      '      principal: admin',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(missing))
    expect(error.diagnostic.cause).toContain('controlPlane.login.credential')

    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    login:',
      '      principal: admin',
      '      credential: console-secret',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const plain = redactConfig(loadConfig(path).config) as {
      readonly controlPlane?: { readonly login?: { readonly principal?: string; readonly credential?: string } }
    }
    expect(plain.controlPlane?.login?.principal).toBe('admin')
    expect(plain.controlPlane?.login?.credential).toBe('[redacted]')
  })

  it('accepts gatewayBundle.strictVersionMode as a boolean and refuses other types', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    config:',
      '      kid: config-bundle-dev',
      '      signingKey: signing.pem',
      '      publicKeys:',
      '        config-bundle-dev: pin.pem',
      '  gatewayBundle:',
      '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
      '    strictVersionMode: false',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    expect(loadConfig(path).config.gatewayBundle?.strictVersionMode).toBe(false)

    const bad = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    config:',
      '      kid: config-bundle-dev',
      '      signingKey: signing.pem',
      '      publicKeys:',
      '        config-bundle-dev: pin.pem',
      '  gatewayBundle:',
      '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
      '    strictVersionMode: "off"',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    expect(startupError(() => loadConfig(bad)).diagnostic.cause).toMatch(/strictVersionMode must be a boolean/)
  })

  it('validates gatewayBundle.keepVersions without clamping', async () => {
    const withKeepVersions = async (value: string): Promise<string> => configWith([
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    config:',
      '      kid: config-bundle-dev',
      '      signingKey: signing.pem',
      '      publicKeys:',
      '        config-bundle-dev: pin.pem',
      '  gatewayBundle:',
      '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
      `    keepVersions: ${value}`,
      'deploymentConfig: {}',
      '',
    ].join('\n'))

    expect(loadConfig(await withKeepVersions('2')).config.gatewayBundle?.keepVersions).toBe(2)
    expect(loadConfig(await withKeepVersions('20000')).config.gatewayBundle?.keepVersions).toBe(20000)
    for (const [value, cause] of [
      ['1', /bootstrap\.gatewayBundle\.keepVersions must be at least 2/],
      ['-3', /bootstrap\.gatewayBundle\.keepVersions must be at least 2/],
      ['2.5', /bootstrap\.gatewayBundle\.keepVersions must be an integer/],
      ['"50"', /bootstrap\.gatewayBundle\.keepVersions must be an integer/],
    ] as const) {
      const bad = await withKeepVersions(value)
      expect(startupError(() => loadConfig(bad)).diagnostic.cause).toMatch(cause)
    }
  })

  it('dumps the effective keepVersions and names its source', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, [
      'bootstrap:',
      '  instanceId: x',
      '  controlPlane:',
      '    config:',
      '      kid: config-bundle-dev',
      '      signingKey: signing.pem',
      '      publicKeys:',
      '        config-bundle-dev: pin.pem',
      '  gatewayBundle:',
      '    url: http://127.0.0.1:9080/admin/gateway-bundle/stream',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const loaded = loadConfig(path)
    expect(loaded.config.gatewayBundle?.keepVersions).toBe(50)
    expect(sourcesOf(loaded)['bootstrap.gatewayBundle.keepVersions']).toBe('default')
    expect(dumpConfigYaml(loaded.config)).toContain('keepVersions: 50')

    await writeFile(path, (await readFile(path, 'utf8')).replace('    url:', '    keepVersions: 7\n    url:'))
    const explicit = loadConfig(path)
    expect(explicit.config.gatewayBundle?.keepVersions).toBe(7)
    expect(sourcesOf(explicit)['bootstrap.gatewayBundle.keepVersions']).toBe('file')
  })

  it('refuses controlPlane.org, signingSecret and registry', async () => {
    for (const [key, replacement] of [
      ['org', 'accessPolicy.org'],
      ['signingSecret', 'controlPlane.config.signingKey (Ed25519)'],
      ['registry', 'nothing: registry generations are unsigned'],
    ] as const) {
      const path = await configWith([
        'bootstrap:',
        '  instanceId: x',
        '  controlPlane:',
        `    ${key}: x`,
        'deploymentConfig: {}',
        '',
      ].join('\n'))
      const error = startupError(() => loadConfig(path))
      expect(error.diagnostic.expected).toBe(replacement)
    }
  })
})

describe('access policy, budget and audit checkpoint', () => {
  it('derives the org and the budget orgs from accessPolicy.org', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      'deploymentConfig: {}',
      'accessPolicy:',
      '  org: example-dev',
      'budget:',
      '  source: control-db',
      '',
    ].join('\n'))
    const loaded = loadConfig(path)
    expect(orgOf(loaded.config)).toBe('example-dev')
    expect(loaded.config.budgets?.orgs).toEqual(['example-dev'])
  })

  it('refuses budget.orgs, signerSecret and signerSecretEnv', async () => {
    for (const key of ['orgs', 'signerSecret', 'signerSecretEnv']) {
      const path = await configWith([
        'bootstrap:',
        '  instanceId: x',
        'deploymentConfig: {}',
        'budget:',
        `  ${key}: x`,
        '',
      ].join('\n'))
      const error = startupError(() => loadConfig(path))
      expect(error.diagnostic.cause).toContain(key)
    }
  })

  it('moves checkpoint policy to deploymentConfig and its trust root to bootstrap', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  trustRoots:',
      '    audit:',
      '      ledgerId: ledger',
      '      signingKey: audit.pem',
      '      kid: audit-dev',
      '      verifyKeys:',
      '        audit-dev: audit.pub.pem',
      'deploymentConfig:',
      '  audit:',
      '    checkpoint:',
      '      enabled: true',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.expected).toBe('deploymentConfig.auditCheckpoint')
  })

  it('refuses a key path inside auditCheckpoint', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      'deploymentConfig:',
      '  auditCheckpoint:',
      '    enabled: true',
      '    signingKey: audit.pem',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.expected).toBe('bootstrap.trustRoots.audit')
  })

  it('refuses the old per-kid trust-root layer', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  trustRoots:',
      '    audit:',
      '      audit-dev:',
      '        ledgerId: ledger',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.cause).toContain('audit-dev')
    expect(error.diagnostic.received).toContain('trustRoots.audit.audit-dev')
  })
})

describe('file handling', () => {
  it('refuses a .json path', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.json')
    await writeFile(path, 'port: 9000\n')
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.expected).toBe('config/gateway.config.yaml')
  })

  it('refuses a JSON document whatever the file is called', async () => {
    const path = await configWith(JSON.stringify({ port: 9000 }))
    expect(startupError(() => loadConfig(path)).diagnostic.received).toContain('JSON')
    // A valid YAML flow mapping is not a JSON document.
    await writeFile(path, '{bootstrap: {instanceId: x}, deploymentConfig: {}}\n')
    expect(loadConfig(path).config.instanceId).toBe('x')
  })

  it('reports a YAML syntax error', async () => {
    const path = await configWith('host: [unclosed\n')
    expect(startupError(() => loadConfig(path)).diagnostic.expected).toContain('YAML')
  })

  it('rejects a document that is not a mapping', async () => {
    const path = await configWith('- one\n- two\n')
    expect(startupError(() => loadConfig(path)).diagnostic.received).toBe('array')
  })

  it('round-trips through config dump --yaml', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: round-trip',
      '  port: 9200',
      '  dataDir: ./run',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const yaml = dumpConfigYaml(loadConfig(path).config)
    expect(yaml).toContain('instanceId: round-trip')
    expect(yaml).toContain('port: 9200')

    const roundTrip = join(join(path, '..'), 'copy.yaml')
    await writeFile(roundTrip, yaml)
    const reloaded = loadConfig(roundTrip)
    expect(reloaded.config.port).toBe(9200)
    expect(reloaded.config.dataDir).toBe('./run')
  })

  it('names the file exchange rate and its source in the YAML dump', async () => {
    const ratePath = await configWith([
      'bootstrap:',
      '  instanceId: test-instance',
      '  port: 8080',
      'deploymentConfig:',
      '  pricing:',
      '    currency: CNY',
      '    baseCurrency: USD',
      '    exchange:',
      '      CNY: 6.7',
      "    asOf: '2026-11-20'",
      '',
    ].join('\n'))
    const withRate = dumpConfigYaml(loadConfig(ratePath).config)
    expect(withRate.startsWith('# pricing rate source: file; 6.7 CNY per USD; as of 2026-11-20')).toBe(true)

    const withoutRate = dumpConfigYaml(defaultConfig())
    expect(withoutRate.startsWith('# pricing rate source: none')).toBe(true)
  })

  it('records per-path sources without changing the plain dump shape', async () => {
    const directory = await workspace()
    const absent = join(directory, 'absent.yaml')
    const defaults = loadConfig(absent)
    expect(defaults.found).toBe(false)
    expect(sourcesOf(defaults)['bootstrap.port']).toBe('default')

    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, [
      'bootstrap:',
      '  instanceId: sources',
      '  host: 0.0.0.0',
      '  port: 9100',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const loaded = loadConfig(path)
    expect(loaded.sources['bootstrap.host']).toBe('file')
    expect(loaded.sources['bootstrap.port']).toBe('file')
    expect(loaded.sources['deploymentConfig.maxAttempts']).toBe('default')

    const plain = redactConfig(loaded.config)
    expect(plain.port).toBe(9100)
    expect(plain).not.toHaveProperty('notes')
  })

  it('does not claim a source for a default dropped by an explicit dataDir', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: x',
      '  dataDir: ./state',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    const loaded = loadConfig(path)
    expect(loaded.config.dataDir).toBe('./state')
    expect(loaded.config.ledger).toBeUndefined()
    expect(loaded.sources['bootstrap.dataDir']).toBe('file')
    expect(loaded.sources['bootstrap.ledger']).toBeUndefined()
  })
})

/**
 * Global tokenizer modes. `loadConfig` is the validation seam: a bad mode or
 * an incomplete provider block is a startup failure naming the field.
 */
describe('tokenizer mode config', () => {
  async function loadTokenizer(body: string) {
    return loadConfig(await configWith(valid(body)))
  }

  it('accepts an omitted tokenizer section (heuristic default)', async () => {
    const loaded = await loadTokenizer('')
    expect(loaded.found).toBe(true)
    expect(loaded.config.tokenizer).toBeUndefined()
  })

  it('accepts mode: heuristic', async () => {
    const loaded = await loadTokenizer('  tokenizer:\n    mode: heuristic')
    expect(loaded.config.tokenizer?.mode).toBe('heuristic')
  })

  it('accepts mode: local with an explicit encoding', async () => {
    const loaded = await loadTokenizer('  tokenizer:\n    mode: local\n    local:\n      encoding: cl100k_base')
    expect(loaded.config.tokenizer).toEqual({ mode: 'local', local: { encoding: 'cl100k_base' } })
  })

  it('accepts a complete mode: provider block', async () => {
    const loaded = await loadTokenizer([
      '  tokenizer:',
      '    mode: provider',
      '    provider:',
      '      apiKeyEnv: ANTHROPIC_API_KEY',
      '      model: claude-sonnet-4-5',
    ].join('\n'))
    expect(loaded.config.tokenizer).toEqual({
      mode: 'provider',
      provider: { apiKeyEnv: 'ANTHROPIC_API_KEY', model: 'claude-sonnet-4-5' },
    })
  })

  it('refuses an unknown mode, naming the allowed values', async () => {
    const loaded = loadTokenizer('  tokenizer:\n    mode: transformer')
    await expect(loaded).rejects.toThrow(/transformer/)
    const error = await loaded.catch(error => error as StartupError)
    expect(error.diagnostic.expected).toBe('heuristic, local, provider')
  })

  it('refuses mode: provider without apiKeyEnv or model', async () => {
    for (const field of ['apiKeyEnv', 'model']) {
      const error = await loadTokenizer([
        '  tokenizer:',
        '    mode: provider',
        `    provider: ${field === 'apiKeyEnv' ? '{ model: m }' : '{ apiKeyEnv: K }'}`,
      ].join('\n')).catch(error => error as StartupError)
      expect(error.diagnostic.cause).toContain(field)
    }
  })

  it('refuses an unknown local encoding', async () => {
    const error = await loadTokenizer('  tokenizer:\n    mode: local\n    local:\n      encoding: gpt2')
      .catch(error => error as StartupError)
    expect(error.diagnostic.expected).toBe('o200k_base, cl100k_base')
  })
})

describe('the deployment environment', () => {
  async function loadDeployEnv(env: string) {
    return loadConfig(await configWith(valid(`  deployEnv: ${env}`)))
  }

  it.each(['dev', 'test', 'prod'])('accepts %s', async (env) => {
    const loaded = await loadDeployEnv(env)
    expect(loaded.config.deployEnv).toBe(env)
  })

  it('refuses an unknown environment, naming the allowed values', async () => {
    const error = await loadDeployEnv('staging').catch(error => error as StartupError)
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.expected).toBe('dev, test, prod')
    expect(error.diagnostic.next).toContain('dev, test or prod')
  })
})

/**
 * One pin resolver.
 *
 * `validateBundleKeyPair` validates `controlPlane.config.publicKeys`/`kid`;
 * `serve` injects the same map. Both now read it through `configBundlePinsOf`
 * in this module, so a reshape of the section cannot validate one map and
 * forward another.
 */
describe('configBundlePinsOf', () => {
  it('returns exactly the configured publicKeys map and kid', () => {
    const pins = configBundlePinsOf({
      controlPlane: {
        config: {
          kid: 'gateway-config-2026-11',
          publicKeys: {
            'gateway-config-2026-11': '/etc/aifudogs/gateway-bundle.pem',
            'gateway-config-2026-10': '-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----',
          },
        },
      },
    })
    expect(pins).toEqual({
      kid: 'gateway-config-2026-11',
      publicKeys: {
        'gateway-config-2026-11': '/etc/aifudogs/gateway-bundle.pem',
        'gateway-config-2026-10': '-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----',
      },
    })
  })

  it('returns an empty map when the deployment pins nothing', () => {
    expect(configBundlePinsOf({})).toEqual({ publicKeys: {} })
    expect(configBundlePinsOf({ controlPlane: {} })).toEqual({ publicKeys: {} })
    expect(configBundlePinsOf({ controlPlane: { config: {} } })).toEqual({ publicKeys: {} })
  })

  it('treats a malformed section as absent rather than inventing a pin', () => {
    const malformed = [
      { controlPlane: 'not-a-mapping' },
      { controlPlane: { config: [] } },
      { controlPlane: { config: { publicKeys: 'not-a-map' } } },
      { controlPlane: { config: { publicKeys: ['kid'] } } },
      { controlPlane: { config: { kid: 42, publicKeys: 'x' } } },
    ] as unknown as CliConfig[]
    for (const config of malformed) expect(configBundlePinsOf(config)).toEqual({ publicKeys: {} })
    // An empty kid is not a kid; the pins it names still travel.
    expect(configBundlePinsOf({
      controlPlane: { config: { kid: '', publicKeys: { 'gateway-config-dev': 'pin' } } },
    } as unknown as CliConfig)).toEqual({ publicKeys: { 'gateway-config-dev': 'pin' } })
  })

  it('forwards the map the loader produced from bootstrap.controlPlane.config', async () => {
    const loaded = await loadConfig(await configWith(valid([
      '  controlPlane:',
      '    config:',
      '      kid: gateway-config-dev',
      '      publicKeys:',
      '        gateway-config-dev: /nonexistent/gateway-config.dev.pub',
    ].join('\n'))))
    expect(configBundlePinsOf(loaded.config)).toEqual({
      kid: 'gateway-config-dev',
      publicKeys: { 'gateway-config-dev': '/nonexistent/gateway-config.dev.pub' },
    })
  })

  it('is declared once, in config.ts, and imported by serve.ts', async () => {
    const root = fileURLToPath(new URL('../src/', import.meta.url))
    const declarations: string[] = []
    const importers: string[] = []
    for (const name of readdirSync(root, { withFileTypes: true, recursive: true })) {
      if (!name.isFile() || !name.name.endsWith('.ts')) continue
      const path = join(name.parentPath, name.name)
      const text = await readFile(path, 'utf8')
      if (/\bexport function configBundlePinsOf\b/.test(text)) declarations.push(name.name)
      if (/\bconfigBundlePinsOf\b/.test(text) && name.name !== 'config.ts') importers.push(name.name)
    }
    expect(declarations).toEqual(['config.ts'])
    expect(importers).toEqual(['serve.ts'])
  })
})

/** One declared source is selected; order and fallback chains are refused. */
describe('price source selection', () => {
  /** Write a document whose deploymentConfig.pricing holds the given lines. */
  async function pricingPath(lines: readonly string[]): Promise<string> {
    return configWith([
      'bootstrap:',
      '  instanceId: test-instance',
      '  host: 127.0.0.1',
      '  port: 8080',
      'deploymentConfig:',
      '  pricing:',
      ...lines,
      '',
    ].join('\n'))
  }
  async function withPricing(lines: readonly string[]): Promise<CliConfig> {
    return loadConfig(await pricingPath(lines)).config
  }

  it('defaults to the bundled seed when no source is named', async () => {
    const resolved = priceSourcesOf(await withPricing(['    validFrom: "2026-01-01T00:00:00Z"']))
    expect(resolved.selected).toBe('seed')
    expect(resolved.sources.map(source => source.id)).toEqual(['seed'])
    expect(resolved.sources[0]).toMatchObject({ kind: 'seed', selected: true })
  })

  it('accepts one declared website source and marks the rest inactive', async () => {
    const resolved = priceSourcesOf(await withPricing([
      '    defaultSource: upstream',
      '    sources:',
      '      - id: backup',
      '        kind: website',
      '        loader: genai-prices',
      '        website: https://backup.invalid/data.json',
      '      - id: upstream',
      '        kind: website',
      '        loader: genai-prices',
      '        website: https://example.invalid/data.json',
      '        sha256: "1111111111111111111111111111111111111111111111111111111111111111"',
    ]))
    expect(resolved.selected).toBe('upstream')
    expect(resolved.sources.map(source => [source.id, source.selected])).toEqual([
      ['backup', false], ['upstream', true], ['seed', false],
    ])
    expect(resolved.sources.find(source => source.id === 'upstream')).toMatchObject({
      kind: 'website',
      website: 'https://example.invalid/data.json',
      sha256: '1111111111111111111111111111111111111111111111111111111111111111',
    })
  })

  it('refuses an unknown source id and names the declared ids and seed', async () => {
    const path = await pricingPath([
      '    defaultSource: ghost',
      '    sources:',
      '      - id: upstream',
      '        kind: website',
      '        loader: genai-prices',
      '        website: https://example.invalid/data.json',
    ])
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.cause).toContain('unknown price source "ghost"')
    expect(error.diagnostic.expected).toContain('upstream')
    expect(error.diagnostic.expected).toContain('seed')
  })

  it('refuses a reintroduced ordering key or a list-valued default', async () => {
    for (const fragment of [
      '    catalog:\n      priority: [upstream, seed]',
      '    defaultSource: [upstream, seed]',
      '    priority: [upstream, seed]',
    ]) {
      const path = await pricingPath(fragment.split('\n'))
      const error = startupError(() => loadConfig(path))
      expect(error.diagnostic.cause).toMatch(/one source|ordering|select one/i)
    }
  })

  it('refuses the retired catalog.source selector with a migration error', async () => {
    const path = await pricingPath([
      '    catalog:',
      '      source: upstream',
      '    sources:',
      '      - id: upstream',
      '        kind: website',
      '        loader: genai-prices',
      '        website: https://example.invalid/data.json',
    ])
    const error = startupError(() => loadConfig(path))
    expect(error.diagnostic.cause).toContain('`pricing.catalog.source` was replaced by `pricing.defaultSource`')
  })

  it('accepts a registry source with a file and an implicit registry loader', async () => {
    const resolved = priceSourcesOf(await withPricing([
      '    defaultSource: local-dev',
      '    sources:',
      '      - id: local-dev',
      '        kind: registry',
      '        file: registry.yaml',
    ]))
    expect(resolved.selected).toBe('local-dev')
    expect(resolved.sources.find(source => source.id === 'local-dev')).toMatchObject({
      kind: 'registry', loader: 'registry', file: 'registry.yaml', selected: true,
    })
  })

  it('refuses a registry source without a file or with a network address', async () => {
    const noFile = await pricingPath([
      '    sources:',
      '      - id: local-dev',
      '        kind: registry',
    ])
    const missing = startupError(() => loadConfig(noFile))
    expect(missing.diagnostic.cause).toContain('file')
    const withWebsite = await pricingPath([
      '    sources:',
      '      - id: local-dev',
      '        kind: registry',
      '        file: registry.yaml',
      '        website: https://example.invalid/data.json',
    ])
    const website = startupError(() => loadConfig(withWebsite))
    expect(website.diagnostic.cause).toContain('must not declare a website or path')
  })

  it('refuses an unknown loader and a malformed pin', async () => {
    const loader = await pricingPath([
      '    sources:',
      '      - id: upstream',
      '        kind: website',
      '        loader: mystery-parser',
      '        website: https://example.invalid/data.json',
    ])
    expect(startupError(() => loadConfig(loader)).diagnostic.cause).toContain('unknown price source loader')

    const pin = await pricingPath([
      '    sources:',
      '      - id: upstream',
      '        kind: website',
      '        loader: genai-prices',
      '        website: https://example.invalid/data.json',
      '        sha256: not-a-digest',
    ])
    expect(startupError(() => loadConfig(pin)).diagnostic.cause).toContain('64 hex digits')
  })

  it('migrates a legacy catalog.url to one selected default source', async () => {
    const resolved = priceSourcesOf(await withPricing([
      '    catalog:',
      '      url: https://example.invalid/data.json',
      '      refresh: startup',
    ]))
    expect(resolved.selected).toBe('default')
    expect(resolved.sources.find(source => source.id === 'default')).toMatchObject({
      kind: 'website', selected: true, website: 'https://example.invalid/data.json', refresh: 'startup',
    })
  })

  it('reads the renamed website field and keeps url as an alias', async () => {
    const resolved = priceSourcesOf(await withPricing([
      '    defaultSource: a',
      '    sources:',
      '      - id: a',
      '        kind: website',
      '        loader: genai-prices',
      '        website: https://new.invalid/data.json',
      '      - id: b',
      '        kind: website',
      '        loader: genai-prices',
      '        url: https://old.invalid/data.json',
    ]))
    expect(resolved.sources.find(source => source.id === 'a')?.website).toBe('https://new.invalid/data.json')
    expect(resolved.sources.find(source => source.id === 'b')?.website).toBe('https://old.invalid/data.json')
  })
})
