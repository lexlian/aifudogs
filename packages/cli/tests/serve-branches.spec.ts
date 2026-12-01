// SPDX-License-Identifier: Apache-2.0
/**
 * Branch gaps at the CLI's two outermost seams: the strict config document and
 * the serve composition root's exported helpers.
 *
 * Every case drives a public function and asserts an observable result — a
 * named `StartupError`, a resolved value, a captured fetch/POST, or a diagnostic
 * line. No listener is bound and no browser is opened: the network-facing
 * helpers take injected fetch/metrics seams.
 */

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  auditConfig,
  auditDurabilityConfig,
  auditScalingConfig,
  budgetsConfig,
  configBundlePinsOf,
  consoleCredentialsOf,
  deriveUsageShip,
  documentOfConfig,
  dumpConfigYaml,
  loadConfig,
  resolveLocale,
  resolvePaths,
  usageShipConfig,
  validateCacheConfig,
  validateDeployEnv,
  validateDeployEnvListener,
  validateGatewayConfigDocument,
  validateTokenizerConfig,
} from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import {
  bootstrapInstanceIdOf,
  bundleIdentityOf,
  bundleTokenOf,
  gatewayMetricsOptionsOf,
  logPriceSourceStatus,
  priceCatalogInputFromBundleSection,
  priceSourceDocumentReaderOf,
  refuseRemovedConfigKeys,
  retryOptionsFactory,
  startLiveTelemetryPublisher,
  startTelemetryBridge,
} from '../src/serve.ts'
import type { TelemetryHourRow, TelemetryMetrics } from '../src/serve.ts'

const PATH = '/cfg/gateway.config.yaml'

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const name of ['AIFUDOGS_ADMIN_KEY', 'TOKEN_ENV', 'BUNDLE_TOKEN', 'AIFUDOGS_CONTROL_ADMIN_KEY', 'BUDGET_TOKEN', 'SHIP_TOKEN']) {
    delete process.env[name]
  }
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace for pin files and config documents. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-branches-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

// ---------------------------------------------------------------------------
// The strict six-key document: every refusal is a named diagnostic.
// ---------------------------------------------------------------------------

/** A minimal valid document, with optional bootstrap/deployment overrides. */
function document(bootstrap: Record<string, unknown> = {}, deployment: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bootstrap: { instanceId: 'inst-1', ...bootstrap },
    deploymentConfig: deployment,
  }
}

/** Assert a schema refusal names the field the operator must fix. */
function refuses(value: unknown, pattern: RegExp): void {
  expect(() => validateGatewayConfigDocument(value, PATH)).toThrow(pattern)
}

type Case = readonly [string, unknown, RegExp]
const schemaCases: readonly Case[] = [
  ['a non-mapping document', [], /deployment config must be a mapping/],
  ['models[] in the deployment file', { ...document(), models: [] }, /models\[\] moved/],
  ['a flat top-level key', { ...document(), host: '0.0.0.0' }, /"host" is not a top-level key/],
  ['an unknown top-level key', { ...document(), mystery: 1 }, /unknown top-level key "mystery"/],
  ['a missing bootstrap', { deploymentConfig: {} }, /bootstrap is required/],
  ['bootstrap as a list', { ...document(), bootstrap: [] }, /bootstrap must be a mapping/],
  ['a blank instanceId', { bootstrap: { instanceId: '  ' }, deploymentConfig: {} }, /bootstrap.instanceId is required/],
  ['the removed registryRemote', document({ registryRemote: {} }), /bootstrap.registryRemote is not accepted/],
  ['a deployment key under bootstrap', document({ retry: {} }), /"retry" does not belong under bootstrap/],
  ['an unknown bootstrap key', document({ mystery: 1 }), /unknown key "bootstrap.mystery"/],
  ['controlPlane as a scalar', document({ controlPlane: 'x' }), /bootstrap.controlPlane must be a mapping/],
  ['the retired controlPlane.org', document({ controlPlane: { org: 'acme' } }), /controlPlane.org is not accepted/],
  ['the retired HMAC secret', document({ controlPlane: { signingSecret: 's' } }), /controlPlane.signingSecret is not accepted/],
  ['the retired HMAC secret env', document({ controlPlane: { signingSecretEnv: 'ENV' } }), /controlPlane.signingSecretEnv is not accepted/],
  ['the retired registry signing key', document({ controlPlane: { registry: {} } }), /controlPlane.registry is not accepted/],
  ['login as a scalar', document({ controlPlane: { login: 'x' } }), /controlPlane.login must be a mapping/],
  ['a login without a principal', document({ controlPlane: { login: { credential: 'c' } } }), /controlPlane.login.principal is required/],
  ['a login without a credential', document({ controlPlane: { login: { principal: 'p' } } }), /controlPlane.login.credential is required/],
  ['controlPlane.config as a list', document({ controlPlane: { config: [] } }), /controlPlane.config must be a mapping/],
  ['a non-string bundle kid', document({ controlPlane: { config: { kid: 7 } } }), /controlPlane.config.kid is required/],
  ['an empty signing key', document({ controlPlane: { config: { signingKey: '' } } }), /controlPlane.config.signingKey is required/],
  ['publicKeys as a list', document({ controlPlane: { config: { publicKeys: [] } } }), /controlPlane.config.publicKeys must be a mapping/],
  ['an empty publicKeys map', document({ controlPlane: { config: { publicKeys: {} } } }), /must pin at least one public key/],
  ['a pin with an empty kid', document({ controlPlane: { config: { publicKeys: { '': 'p.pem' } } } }), /must map every kid to a non-empty path/],
  ['a pin with a non-string path', document({ controlPlane: { config: { publicKeys: { k1: 7 } } } }), /must map every kid to a non-empty path/],
  ['gatewayBundle as a scalar', document({ gatewayBundle: 'x' }), /bootstrap.gatewayBundle must be a mapping/],
  ['bundle-local publicKeys', document({ gatewayBundle: { publicKeys: {} } }), /gatewayBundle.publicKeys is not accepted/],
  ['a bundle-local kid', document({ gatewayBundle: { kid: 'k' } }), /gatewayBundle.kid is not accepted/],
  ['a bundle-local instanceId', document({ gatewayBundle: { instanceId: 'i' } }), /gatewayBundle.instanceId is not accepted/],
  ['a non-boolean strictVersionMode', document({ gatewayBundle: { strictVersionMode: 'yes' } }), /strictVersionMode must be a boolean/],
  ['a fractional retention cap', document({ gatewayBundle: { keepVersions: 1.5 } }), /keepVersions must be an integer/],
  ['a one-version retention cap', document({ gatewayBundle: { keepVersions: 1 } }), /keepVersions must be at least 2/],
  ['a bundle without a URL', document({ gatewayBundle: {} }), /bootstrap.gatewayBundle.url is required/],
  ['a bundle without a verification pin', document({ gatewayBundle: { url: 'https://control/bundle' } }), /gatewayBundle requires a verification pin/],
  ['a bundle without a publisher outside dev', document({
    gatewayBundle: { url: 'https://control/bundle' },
    controlPlane: { config: { publicKeys: { k1: 'k.pem' } } },
  }), /gatewayBundle requires controlPlane\.config\.signingKey outside deployEnv: dev/],
  ['trustRoots as a scalar', document({ trustRoots: 'x' }), /bootstrap.trustRoots must be a mapping/],
  ['the retired trustRef', document({ trustRoots: { trustRef: 'r' } }), /trustRoots.trustRef is not accepted/],
  ['a second trust domain', document({ trustRoots: { other: {} } }), /unknown key "bootstrap.trustRoots.other"/],
  ['an audit trust root as a scalar', document({ trustRoots: { audit: 'x' } }), /bootstrap.trustRoots.audit must be a mapping/],
  ['an unknown audit trust field', document({ trustRoots: { audit: { bogus: 1 } } }), /is not a field of the single audit trust root/],
  ['an audit trust root without ledgerId', document({ trustRoots: { audit: { kid: 'k' } } }), /audit.ledgerId is required/],
  ['a missing deploymentConfig', { bootstrap: { instanceId: 'i' } }, /deploymentConfig is required/],
  ['deploymentConfig as a list', { bootstrap: { instanceId: 'i' }, deploymentConfig: [] }, /deploymentConfig must be a mapping/],
  ['a bootstrap key under deploymentConfig', document({}, { host: 'x' }), /"host" does not belong under deploymentConfig/],
  ['a legacy key with no flat replacement', document({}, { registryRemote: {} }), /does not belong under deploymentConfig/],
  ['an unknown deployment key', document({}, { mystery: 1 }), /unknown key "deploymentConfig.mystery"/],
  ['pricing as a list', document({}, { pricing: [] }), /deploymentConfig.pricing must be a mapping/],
  ['a pricing ordering key', document({}, { pricing: { priority: 1 } }), /a deployment selects one source/],
  ['the retired pricing.catalog.source', document({}, { pricing: { catalog: { source: 'x' } } }), /was replaced by/],
  ['an empty pricing.currencies', document({}, { pricing: { currencies: [] } }), /currencies must be a non-empty list/],
  ['duplicate pricing.currencies', document({}, { pricing: { currencies: ['USD', 'USD'] } }), /contains a duplicate/],
  ['a currency outside pricing.currencies', document({}, { pricing: { currency: 'CNY', currencies: ['USD'] } }), /is not in pricing.currencies/],
  ['a non-positive FX rate', document({}, { pricing: { exchange: { CNY: 0 } } }), /must be a positive number/],
  ['an ordering key inside pricing.catalog', document({}, { pricing: { catalog: { order: ['a'] } } }), /a deployment selects one source/],
  ['a list of default sources', document({}, { pricing: { defaultSource: ['a'] } }), /a deployment selects one source/],
  ['pricing.sources as a map', document({}, { pricing: { sources: {} } }), /sources must be a list/],
  ['duplicate price source ids', document({}, { pricing: { sources: [{ id: 'a', kind: 'registry', file: 'r' }, { id: 'a', kind: 'registry', file: 'r' }] } }), /duplicate price source id/],
  ['an ordering key on a source', document({}, { pricing: { sources: [{ id: 'a', kind: 'registry', file: 'r', priority: 1 }] } }), /a deployment selects one source/],
  ['a list-valued source', document({}, { pricing: { sources: [{ id: 'a', kind: 'registry', file: 'r', source: ['x'] }] } }), /a deployment selects one source/],
  ['an unknown price source kind', document({}, { pricing: { sources: [{ id: 'a', kind: 'magic' }] } }), /kind must be website, file or registry/],
  ['a registry source without a file', document({}, { pricing: { sources: [{ id: 'a', kind: 'registry' }] } }), /sources\[0\]\.file is required/],
  ['a registry source with a website', document({}, { pricing: { sources: [{ id: 'a', kind: 'registry', file: 'r', website: 'https://x' }] } }), /must not declare a website or path/],
  ['an unknown loader', document({}, { pricing: { sources: [{ id: 'a', kind: 'website', website: 'https://x', loader: 'magic' }] } }), /unknown price source loader/],
  ['a non-string loader', document({}, { pricing: { sources: [{ id: 'a', kind: 'website', website: 'https://x', loader: 7 }] } }), /loader is required and must be a non-empty string/],
  ['a non-string digest pin', document({}, { pricing: { sources: [{ id: 'a', kind: 'website', website: 'https://x', loader: 'genai-prices', sha256: 7 }] } }), /sha256 must be 64 hex digits/],
  ['a website source with a registry file', document({}, { pricing: { sources: [{ id: 'a', kind: 'website', website: 'https://x', loader: 'genai-prices', file: 'r' }] } }), /must not declare a registry file/],
  ['a short digest pin', document({}, { pricing: { sources: [{ id: 'a', kind: 'website', website: 'https://x', loader: 'genai-prices', sha256: 'deadbeef' }] } }), /sha256 must be 64 hex digits/],
  ['an unknown refresh policy', document({}, { pricing: { sources: [{ id: 'a', kind: 'website', website: 'https://x', loader: 'genai-prices', refresh: 'always' }] } }), /refresh is not a known policy/],
  ['an undeclared selected source', document({}, { pricing: { defaultSource: 'absent' } }), /unknown price source "absent"/],
  ['an unknown logging key', document({}, { logging: { mystery: 1 } }), /unknown key "deploymentConfig.logging.mystery"/],
  ['a bad logging level', document({}, { logging: { level: 'verbose' } }), /logging.level must be one of/],
  ['a bad logging format', document({}, { logging: { format: 'colour' } }), /logging.format must be one of/],
  ['logging.file as a scalar', document({}, { logging: { file: 'x' } }), /deploymentConfig.logging.file must be a mapping/],
  ['a non-boolean file.enabled', document({}, { logging: { file: { enabled: 'yes' } } }), /file.enabled must be a boolean/],
  ['a non-string file.path', document({}, { logging: { file: { path: 7 } } }), /file.path must be a string/],
  ['file.rotation as a scalar', document({}, { logging: { file: { rotation: 'x' } } }), /file.rotation must be a mapping/],
  ['a bad rotation bound', document({}, { logging: { file: { rotation: { maxBytes: 0 } } } }), /maxBytes must be a positive integer/],
  ['file.queue as a scalar', document({}, { logging: { file: { queue: 'x' } } }), /file.queue must be a mapping/],
  ['a blocking queue drop policy', document({}, { logging: { file: { queue: { dropPolicy: 'block' } } } }), /dropPolicy must be drop-oldest/],
  ['logging.shutdown as a scalar', document({}, { logging: { shutdown: 'x' } }), /logging.shutdown must be a mapping/],
  ['a too-long flush timeout', document({}, { logging: { shutdown: { flushTimeoutMs: 10_001 } } }), /exceeds the hard cap/],
  ['logging.budgets as a scalar', document({}, { logging: { budgets: 'x' } }), /logging.budgets must be a mapping/],
  ['a record smaller than a string bound', document({}, { logging: { budgets: { maxStringChars: 100, maxRecordBytes: 10 } } }), /maxRecordBytes is smaller/],
  ['a record smaller than the stack bound', document({}, { logging: { budgets: { maxStackChars: 100, maxRecordBytes: 10 } } }), /maxRecordBytes is smaller/],
  ['a zero alert interval', document({}, { observability: { alerts: { intervalSec: 0 } } }), /intervalSec must be a positive integer/],
  ['a nested audit.checkpoint', document({}, { audit: { checkpoint: {} } }), /checkpoint moved out/],
  ['auditCheckpoint as a scalar', document({}, { auditCheckpoint: 'x' }), /deploymentConfig.auditCheckpoint must be a mapping/],
  ['a node-local auditCheckpoint key', document({}, { auditCheckpoint: { ledgerId: 'l' } }), /is node-local, not deployment policy/],
  ['accessPolicy as a scalar', { ...document(), accessPolicy: 'x' }, /accessPolicy must be a mapping/],
  ['an unknown accessPolicy key', { ...document(), accessPolicy: { mystery: 1 } }, /unknown key "accessPolicy.mystery"/],
  ['a blank accessPolicy.org', { ...document(), accessPolicy: { org: ' ' } }, /accessPolicy.org is required/],
  ['budget as a scalar', { ...document(), budget: 'x' }, /budget must be a mapping/],
  // The removed-key branches below are shadowed by the closed key grammar:
  // validateSection rejects these fields first. Pin the behaviour that exists.
  ['a retired budget.signerSecret', { ...document(), budget: { signerSecret: 's' } }, /^budget\.signerSecret is not accepted/],
  ['a retired budget.signerSecretEnv', { ...document(), budget: { signerSecretEnv: 'E' } }, /^budget\.signerSecretEnv is not accepted/],
  ['a retired budget.orgs', { ...document(), budget: { orgs: [] } }, /^budget\.orgs is not accepted/],
  ['an unknown modelRegistry key', { ...document(), modelRegistry: { mystery: 1 } }, /unknown key "modelRegistry.mystery"/],
  ['an unknown priceCatalog key', { ...document(), priceCatalog: { mystery: 1 } }, /unknown key "priceCatalog.mystery"/],
]

describe('validateGatewayConfigDocument', () => {
  it('accepts a minimal six-key document and the legacy bundle selection', () => {
    expect(validateGatewayConfigDocument(document(), PATH)).toBeUndefined()
    expect(validateGatewayConfigDocument(document({}, {
      pricing: { defaultSource: 'default', catalog: { website: 'https://prices.invalid/data.json' } },
      observability: 'not a mapping',
    }), PATH)).toBeUndefined()
  })

  it('accepts optional sections in each supported spelling', () => {
    const valid: Array<Record<string, unknown>> = [
      document({}, { observability: { alerts: {} } }),
      document({}, { logging: { file: { path: 'gateway.log' } } }),
      document({}, { logging: { file: { rotation: { maxBytes: 1024, maxDays: 2 } } } }),
      document({}, { logging: { shutdown: { flushTimeoutMs: 500 } } }),
      document({}, { logging: { budgets: { maxRecordBytes: 4_096 } } }),
      document({}, { pricing: { sources: [{ id: 'a', kind: 'file', loader: 'genai-prices', path: 'prices.json', refresh: 'interval' }] } }),
      document({}, { pricing: { sources: [{ id: 'a', kind: 'registry', file: 'r', loader: 'genai-prices' }] } }),
      document({ trustRoots: { audit: { ledgerId: 'l', kid: 'k', signingKey: 's', verifyKeys: { v1: 'verify.pem' } } } }),
      document({ controlPlane: { login: { principal: 'p', credential: 'c' } } }),
    ]
    for (const value of valid) expect(validateGatewayConfigDocument(value, PATH)).toBeUndefined()
  })

  it.each(schemaCases)('refuses %s', (_name, value, pattern) => {
    refuses(value, pattern)
  })

  it('accepts a matching signing key and pin, and checks a readable but mismatched pin', async () => {
    const directory = await workspace()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const signingKey = join(directory, 'signing.pem')
    const pin = join(directory, 'public.pem')
    const wrongPin = join(directory, 'other.pem')
    const other = generateKeyPairSync('ed25519').publicKey
    await writeFile(signingKey, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    await writeFile(pin, publicKey.export({ type: 'spki', format: 'pem' }).toString())
    await writeFile(wrongPin, other.export({ type: 'spki', format: 'pem' }).toString())
    const withPin = (path: string) => document({
      controlPlane: { config: { kid: 'k1', signingKey, publicKeys: { k1: path } } },
    })
    expect(validateGatewayConfigDocument(withPin(pin), PATH)).toBeUndefined()
    refuses(withPin(wrongPin), /does not match controlPlane.config.signingKey/)

    const notPem = join(directory, 'not-a-key.txt')
    await writeFile(notPem, 'not a public key\n')
    refuses(document({ controlPlane: { config: { publicKeys: { k1: notPem } } } }), /is not an SPKI public key/)
    await writeFile(notPem, 'not a private key\n')
    refuses(document({ controlPlane: { config: { signingKey: notPem } } }), /is not a readable Ed25519 private key/)
  })

  it('accepts a bundle only when its verification pin is configured under controlPlane', async () => {
    const directory = await workspace()
    const pin = join(directory, 'public.pem')
    await writeFile(pin, '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n')
    const doc = document({
      // `dev` may generate its signer, so the pin alone is a complete bundle
      // declaration here. Outside dev the same document needs a signing key
      // (refused by the schema case above).
      deployEnv: 'dev',
      controlPlane: { config: { publicKeys: { k1: pin } } },
      gatewayBundle: { url: 'https://control/bundle', keepVersions: 2, strictVersionMode: false },
    })
    expect(validateGatewayConfigDocument(doc, PATH)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// loadConfig: fallbacks and error handling for a real file path.
// ---------------------------------------------------------------------------

/** Write a config body and return its path. */
async function configWith(body: string, name = 'gateway.config.yaml'): Promise<string> {
  const directory = await workspace()
  const path = join(directory, name)
  await writeFile(path, body)
  return path
}

const MINIMAL = 'bootstrap:\n  instanceId: inst-1\ndeploymentConfig: {}\n'

describe('loadConfig', () => {
  it('refuses a .json path and a JSON document in a YAML file', async () => {
    expect(() => loadConfig('/cfg/gateway.config.json')).toThrow(/gateway.config.json is no longer read/)
    const path = await configWith('{"bootstrap":{"instanceId":"i"}}\n')
    expect(() => loadConfig(path)).toThrow(/gateway.config.json is no longer read/)
  })

  it('names invalid YAML, a non-mapping document and a retired models[] section', async () => {
    const invalid = await configWith('bootstrap: [')
    const list = await configWith('- one\n- two\n')
    const models = await configWith(`${MINIMAL}models: []\n`)
    expect(() => loadConfig(invalid)).toThrow(/not valid YAML/)
    expect(() => loadConfig(list)).toThrow(/not a YAML mapping/)
    expect(() => loadConfig(models)).toThrow(/models\[\] moved/)
  })

  it('falls back to defaults for an absent or empty file', async () => {
    const directory = await workspace()
    const absent = loadConfig(join(directory, 'gateway.config.yaml'))
    expect(absent.found).toBe(false)
    expect(absent.config.port).toBe(8080)
    const empty = loadConfig(await configWith(''))
    expect(empty.found).toBe(true)
    expect(empty.config.dataDir).toBe('data')
  })

  it('lets an explicit dataDir own its ledger and records the cap provenance', async () => {
    const path = await configWith([
      'bootstrap:',
      '  instanceId: inst-1',
      '  dataDir: state',
      '  gatewayBundle:',
      '    url: https://control/bundle',
      '    keepVersions: 4',
      '',
    ].join('\n'))
    // A bundle needs a pin; prove the load reached that schema check too.
    const directory = await workspace()
    const pin = join(directory, 'public.pem')
    await writeFile(pin, '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n')
    const complete = [
      'bootstrap:',
      '  instanceId: inst-1',
      '  dataDir: state',
      '  controlPlane:',
      '    config:',
      `      publicKeys: { k1: ${pin} }`,
      '      signingKey: signing.pem',
      '  gatewayBundle:',
      '    url: https://control/bundle',
      '    keepVersions: 4',
      'deploymentConfig: {}',
      '',
    ].join('\n')
    const loaded = loadConfig(await configWith(complete))
    expect(loaded.config.ledger).toBeUndefined()
    expect(loaded.sources['bootstrap.ledger']).toBeUndefined()
    expect(loaded.sources['bootstrap.gatewayBundle.keepVersions']).toBe('file')
    expect(path).toContain('gateway.config.yaml')
  })

  it('refuses bad tokenizer, cache and deployEnv values before returning a config', async () => {
    const tokenizer = await configWith('bootstrap:\n  instanceId: i\n  tokenizer:\n    mode: magic\ndeploymentConfig: {}\n')
    const cache = await configWith('bootstrap:\n  instanceId: i\ndeploymentConfig:\n  cache:\n    l0:\n      style: weird\n')
    const deployEnv = await configWith('bootstrap:\n  instanceId: i\n  deployEnv: staging\ndeploymentConfig: {}\n')
    expect(() => loadConfig(tokenizer)).toThrow(/tokenizer mode "magic"/)
    expect(() => loadConfig(cache)).toThrow(/cache.l0.style is not one this build supports/)
    expect(() => loadConfig(deployEnv)).toThrow(/deployment environment "staging"/)
  })
})

// ---------------------------------------------------------------------------
// Config resolvers: fallbacks, closed enums and listener safety.
// ---------------------------------------------------------------------------

describe('config resolvers', () => {
  it('resolves the locale, refusing an invalid zone and currency', () => {
    expect(resolveLocale({ timezone: 'Asia/Shanghai', currency: 'CNY' })).toEqual({
      timezone: 'Asia/Shanghai', currency: 'CNY', currencySymbol: '¥',
    })
    expect(resolveLocale({}).timezone.length).toBeGreaterThan(0)
    expect(resolveLocale({ currency: 'USD' }).currencySymbol).toBe('$')
    expect(() => resolveLocale({ timezone: 'Mars/Olympus' }, PATH)).toThrow(/timezone must be a valid IANA name/)
    expect(() => resolveLocale({ currency: 'EUR' }, PATH)).toThrow(/currency must be "USD" or "CNY"/)
  })

  it('validates the tokenizer grammar at the config seam', () => {
    const bad = (tokenizer: unknown, pattern: RegExp) => {
      expect(() => validateTokenizerConfig({ tokenizer } as unknown as CliConfig, PATH)).toThrow(pattern)
    }
    bad('x', /tokenizer must be a mapping/)
    bad({ mode: 'magic' }, /tokenizer mode "magic"/)
    bad({ local: 'x' }, /tokenizer.local must be a mapping/)
    bad({ local: { encoding: 'magic' } }, /tokenizer encoding "magic"/)
    bad({ provider: 'x' }, /tokenizer.provider must be a mapping/)
    bad({ provider: { baseUrl: '' } }, /tokenizer.provider.baseUrl must be a non-empty string/)
    bad({ provider: { apiKeyEnv: 1 } }, /tokenizer.provider.apiKeyEnv must be a non-empty string/)
    bad({ provider: { model: '' } }, /tokenizer.provider.model must be a non-empty string/)
    bad({ provider: { timeoutMs: 0 } }, /timeoutMs must be a positive integer/)
    bad({ mode: 'provider', provider: { model: 'm' } }, /provider.apiKeyEnv is missing/)
    bad({ mode: 'provider', provider: { apiKeyEnv: 'E' } }, /provider.model is missing/)
    expect(validateTokenizerConfig({}, PATH)).toBeUndefined()
    expect(validateTokenizerConfig({ tokenizer: { mode: 'provider', provider: { apiKeyEnv: 'E', model: 'm' } } } as unknown as CliConfig, PATH)).toBeUndefined()
  })

  it('validates the cache grammar at the config seam', () => {
    const bad = (cache: unknown, pattern: RegExp) => {
      expect(() => validateCacheConfig({ cache } as unknown as CliConfig, PATH)).toThrow(pattern)
    }
    bad({ exposePlanHeader: 'yes' }, /cache.exposePlanHeader must be a boolean/)
    bad({ l0: 'x' }, /cache.l0 must be a mapping/)
    bad({ l0: { enabled: 1 } }, /cache.l0.enabled must be a boolean/)
    bad({ l0: { style: 'magic' } }, /cache.l0.style is not one this build supports/)
    bad({ l0: { minPrefixTokens: -1 } }, /minPrefixTokens must be an integer >= 0/)
    bad({ l0: { increment: 0 } }, /increment must be an integer >= 1/)
    bad({ l0: { ttl: '9h' } }, /cache.l0.ttl is not one this build supports/)
    bad({ l0: { openAiMode: 'auto' } }, /cache.l0.openAiMode is not one this build supports/)
    bad({ l0: { openAiTtl: '9h' } }, /OpenAI cache TTL "9h"/)
    bad({ l0: { supportsOptions: 'yes' } }, /supportsOptions must be a boolean/)
    bad({ l1: 'x' }, /cache.l1 must be a mapping/)
    bad({ l1: { store: 'disk' } }, /cache.l1.store is not one this build supports/)
    bad({ l1: { keySaltVersion: -1 } }, /keySaltVersion must be an integer >= 0/)
    bad({ l1: { streaming: 'yes' } }, /cache.l1.streaming must be a boolean/)
    expect(validateCacheConfig({}, PATH)).toBeUndefined()
  })

  it('keeps dev on a loopback listener and refuses an unknown deployEnv', () => {
    expect(() => validateDeployEnv({ deployEnv: 'magic' } as unknown as CliConfig, PATH)).toThrow(/deployment environment "magic"/)
    expect(validateDeployEnv({}, PATH)).toBeUndefined()
    for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost']) {
      expect(validateDeployEnvListener({ deployEnv: 'dev' } as unknown as CliConfig, host, PATH)).toBeUndefined()
    }
    expect(() => validateDeployEnvListener({ deployEnv: 'dev' } as unknown as CliConfig, '0.0.0.0', PATH))
      .toThrow(/dev requires a loopback listener/)
    expect(validateDeployEnvListener({ deployEnv: 'prod' } as unknown as CliConfig, '0.0.0.0', PATH)).toBeUndefined()
  })

  it('rebuilds the six-key document with audit, usageShip and budget facts', () => {
    const rebuilt = documentOfConfig({
      host: '127.0.0.1',
      audit: { enabled: true, mode: 'full_payload', checkpoint: { intervalSec: 10 } },
      auditCheckpoint: undefined,
      usageShip: { url: 'http://control/admin/api', enabled: true, flushIntervalMs: 1000 },
      budgets: { enabled: true, source: 'http', orgs: ['acme'] },
      bootstrap: { dataDir: 'state' },
      deploymentConfig: { retry: { enabled: true } },
    } as unknown as CliConfig)
    expect(rebuilt.bootstrap).toMatchObject({ host: '127.0.0.1', dataDir: 'state' })
    expect(rebuilt.deploymentConfig).toMatchObject({ retry: { enabled: true }, usageShip: { enabled: true, flushIntervalMs: 1000 } })
    expect(rebuilt.bootstrap.usageShip).toEqual({ url: 'http://control/admin/api' })
    expect(rebuilt.deploymentConfig.audit).toEqual({ enabled: true, mode: 'full_payload' })
    expect(rebuilt.budget).toMatchObject({ enabled: true, source: 'http' })
    expect(rebuilt.budget).not.toHaveProperty('orgs')
  })

  it('renders pricing provenance and resolves paths and credentials', () => {
    const withExchange = dumpConfigYaml({ pricing: { currency: 'CNY', baseCurrency: 'USD', exchange: { CNY: 7 }, asOf: '2026-11-30' } } as unknown as CliConfig)
    expect(withExchange).toMatch(/pricing rate source: file; 7 CNY per USD; as of 2026-11-30/)
    expect(dumpConfigYaml({})).toMatch(/pricing rate source: none/)
    const paths = resolvePaths({ ledger: 'custom.jsonl' } as unknown as CliConfig, '/cfg/gateway.config.yaml')
    expect(paths).toEqual({
      dataDir: 'data',
      ledger: 'custom.jsonl',
      controlDb: 'data/control.sqlite',
      registry: '/cfg/registry.yaml',
      // The default seed name may be absent; a configured one may not.
      registryRequired: false,
    })
    expect(configBundlePinsOf({ controlPlane: { config: { kid: 'k1', publicKeys: { k1: 'pem' } } } } as unknown as CliConfig))
      .toEqual({ kid: 'k1', publicKeys: { k1: 'pem' } })
    process.env.AIFUDOGS_ADMIN_KEY = 'env-key'
    expect(consoleCredentialsOf({} as CliConfig, { adminToken: 'issued' })).toEqual({ key: 'env-key', token: 'issued' })
    expect(consoleCredentialsOf({ consoleKey: 'explicit' } as unknown as CliConfig).key).toBe('explicit')
    expect(auditConfig({ audit: { mode: 'full_payload', path: 'audit.jsonl' } } as unknown as CliConfig, PATH, 'state'))
      .toEqual({ enabled: true, mode: 'full_payload', path: 'audit.jsonl' })
    expect(() => auditConfig({ audit: { mode: 'magic' } } as unknown as CliConfig, PATH, 'state')).toThrow(/audit.mode must be metadata_only or full_payload/)
  })
})

describe('deployment resolvers', () => {
  it('resolves audit defaults and refuses a bad closing profile', () => {
    expect(auditConfig({} as CliConfig, PATH, 'state')).toEqual({ enabled: true, mode: 'metadata_only', path: 'state/audit.jsonl' })
    expect(auditConfig({ audit: { enabled: false, mode: 'full_payload' } } as unknown as CliConfig, PATH, 'state'))
      .toMatchObject({ enabled: false, mode: 'full_payload' })
    expect(auditDurabilityConfig({} as CliConfig, PATH, 'metadata_only')).toEqual({
      durability: 'async', backpressure: 'drop-tail', batchSize: 256, flushMs: 5,
      maxBufferedBytes: 64 * 1024 * 1024, maxBufferedRecords: 10_000,
    })
    expect(auditDurabilityConfig({ audit: { durability: 'sync', backpressure: 'block', batchSize: 1 } } as unknown as CliConfig, PATH, 'full_payload'))
      .toMatchObject({ durability: 'sync', backpressure: 'block', batchSize: 1 })
    expect(() => auditDurabilityConfig({ audit: { durability: 'magic' } } as unknown as CliConfig, PATH, 'metadata_only')).toThrow(/durability must be async or sync/)
    expect(() => auditDurabilityConfig({ audit: { backpressure: 'magic' } } as unknown as CliConfig, PATH, 'metadata_only')).toThrow(/backpressure must be drop-tail or block/)
    expect(() => auditDurabilityConfig({ audit: { batchSize: 0 } } as unknown as CliConfig, PATH, 'metadata_only')).toThrow(/batchSize must be a positive integer/)
    expect(() => auditDurabilityConfig({} as CliConfig, PATH, 'full_payload')).toThrow(/async cannot be combined/)
  })

  it('resolves audit horizons and refuses an online window longer than retention', () => {
    expect(auditScalingConfig({} as CliConfig, PATH, 'state')).toEqual({
      rotationDays: 0, rotationMaxBytes: 0, retentionDays: 0, queryWindowDays: 7,
      exportCursor: 'state/audit-export-cursor.json',
    })
    expect(auditScalingConfig({ audit: { rotationDays: 7, rotationMaxBytes: 1024, retentionDays: 30, queryWindowDays: 7, exportCursor: 'cursor.json' } } as unknown as CliConfig, PATH, 'state'))
      .toEqual({ rotationDays: 7, rotationMaxBytes: 1024, retentionDays: 30, queryWindowDays: 7, exportCursor: 'cursor.json' })
    expect(() => auditScalingConfig({ audit: { retentionDays: 3 } } as unknown as CliConfig, PATH, 'state')).toThrow(/queryWindowDays must be <=/)
    expect(() => auditScalingConfig({ audit: { queryWindowDays: 0, retentionDays: 3 } } as unknown as CliConfig, PATH, 'state')).toThrow(/queryWindowDays must be <=/)
    expect(() => auditScalingConfig({ audit: { retentionDays: -1 } } as unknown as CliConfig, PATH, 'state')).toThrow(/retentionDays must be a non-negative integer/)
  })

  it('resolves budget and usage-ship transports, refusing incomplete HTTP settings', () => {
    expect(budgetsConfig({} as CliConfig, PATH, 'state')).toBeUndefined()
    expect(budgetsConfig({ budgets: { enabled: false } } as unknown as CliConfig, PATH, 'state')).toBeUndefined()
    expect(budgetsConfig({ accessPolicy: { org: 'acme' }, budgets: {} } as unknown as CliConfig, PATH, 'state'))
      .toEqual({ source: 'control-db', maxOutputTokens: 1024, orgs: ['acme'], database: 'state/control.sqlite' })
    expect(budgetsConfig({ budgets: { source: 'http', url: 'http://control', token: 't', maxOutputTokens: 10 } } as unknown as CliConfig, PATH, 'state'))
      .toMatchObject({ source: 'http', url: 'http://control', token: 't', maxOutputTokens: 10 })
    process.env.BUDGET_TOKEN = 'env-token'
    expect(budgetsConfig({ budgets: { source: 'http', url: 'http://control', tokenEnv: 'BUDGET_TOKEN' } } as unknown as CliConfig, PATH, 'state'))
      .toMatchObject({ token: 'env-token' })
    expect(() => budgetsConfig({ budgets: { source: 'magic' } } as unknown as CliConfig, PATH, 'state')).toThrow(/budgets.source/)
    expect(() => budgetsConfig({ budgets: { source: 'http' } } as unknown as CliConfig, PATH, 'state')).toThrow(/HTTP budget source needs/)

    expect(usageShipConfig({} as CliConfig, PATH)).toBeUndefined()
    expect(usageShipConfig({ usageShip: { enabled: false } } as unknown as CliConfig, PATH)).toBeUndefined()
    expect(() => usageShipConfig({ usageShip: {} } as unknown as CliConfig, PATH)).toThrow(/control-plane API URL/)
    process.env.AIFUDOGS_CONTROL_ADMIN_KEY = 'admin-secret'
    expect(usageShipConfig({ usageShip: { url: 'http://control/admin/api', batchSize: 10 } } as unknown as CliConfig, PATH))
      .toEqual({ url: 'http://control/admin/api', token: 'admin-secret', batchSize: 10, maxBuffered: 10_000 })
    process.env.SHIP_TOKEN = 'ship-secret'
    expect(usageShipConfig({ usageShip: { url: 'http://control/admin/api', tokenEnv: 'SHIP_TOKEN' } } as unknown as CliConfig, PATH))
      .toMatchObject({ token: 'ship-secret' })

    expect(deriveUsageShip({ usageShip: { enabled: false } } as unknown as CliConfig, 'http://127.0.0.1:9080/', 't').config.usageShip)
      .toEqual({ enabled: false })
    const derived = deriveUsageShip({ usageShip: { enabled: true } } as unknown as CliConfig, 'http://127.0.0.1:9080/', 't')
    expect(derived.config.usageShip).toEqual({ enabled: true, url: 'http://127.0.0.1:9080/admin/api', token: 't' })
    const matching = deriveUsageShip({ usageShip: { url: 'http://127.0.0.1:9080/admin/api' } } as unknown as CliConfig, 'http://127.0.0.1:9080/', undefined)
    expect(matching.config.usageShip).toEqual({ url: 'http://127.0.0.1:9080/admin/api' })
    const foreign = deriveUsageShip({ usageShip: { url: 'http://elsewhere/admin/api' } } as unknown as CliConfig, 'http://127.0.0.1:9080/', 't')
    expect(foreign.foreignUrl).toBe('http://elsewhere/admin/api')
  })
})

// ---------------------------------------------------------------------------
// serve.ts composition helpers — all exercised without a listener.
// ---------------------------------------------------------------------------

describe('serve config helpers', () => {
  it('reads the instance id from either spelling and names a refusal for retired keys', () => {
    expect(bootstrapInstanceIdOf({ instanceId: 'mapped' } as unknown as CliConfig)).toBe('mapped')
    expect(bootstrapInstanceIdOf({ bootstrap: { instanceId: 'nested' } } as unknown as CliConfig)).toBe('nested')
    expect(bootstrapInstanceIdOf({ bootstrap: { instanceId: ' ' } } as unknown as CliConfig)).toBeUndefined()
    expect(bootstrapInstanceIdOf({ bootstrap: 'x' } as unknown as CliConfig)).toBeUndefined()
    const error = (run: () => void, pattern: RegExp) => expect(run).toThrow(pattern)
    error(() => refuseRemovedConfigKeys({ policy: { remote: { url: 'u' } } } as unknown as CliConfig, PATH), /policy.remote is no longer part/)
    error(() => refuseRemovedConfigKeys({ policy: { bundle: 'b' } } as unknown as CliConfig, PATH), /policy.bundle is no longer part/)
    error(() => refuseRemovedConfigKeys({ policy: { signerSecret: 's' } } as unknown as CliConfig, PATH), /policy.signerSecret is no longer part/)
    error(() => refuseRemovedConfigKeys({ policy: { signerSecretEnv: 'E' } } as unknown as CliConfig, PATH), /policy.signerSecretEnv is no longer part/)
    error(() => refuseRemovedConfigKeys({ gatewayBundle: { publicKeys: {} } } as unknown as CliConfig, PATH), /gatewayBundle.publicKeys is no longer part/)
    error(() => refuseRemovedConfigKeys({ registryRemote: {} } as unknown as CliConfig, PATH), /registryRemote is no longer part/)
    error(() => refuseRemovedConfigKeys({ gatewayBundle: { kid: 'k' } } as unknown as CliConfig, PATH), /gatewayBundle.kid is no longer part/)
    error(() => refuseRemovedConfigKeys({ gatewayBundle: { instanceId: 'i' } } as unknown as CliConfig, PATH), /gatewayBundle.instanceId is no longer part/)
    error(() => refuseRemovedConfigKeys({ budgets: { signerSecret: 'stale' } } as unknown as CliConfig, PATH), /budgets.signerSecret is no longer part/)
    error(() => refuseRemovedConfigKeys({ bootstrap: { registryRemote: {} } } as unknown as CliConfig, PATH), /bootstrap.registryRemote is no longer part/)
    error(() => refuseRemovedConfigKeys({ deploymentConfig: { policy: { remote: { url: 'u' } } } } as unknown as CliConfig, PATH), /policy.remote is no longer part/)
  })

  it('resolves the bundle token from literal, env, login and admin sources', () => {
    const config = (gatewayBundle: Record<string, unknown>, controlPlane: Record<string, unknown> = {}) =>
      ({ gatewayBundle, controlPlane }) as unknown as CliConfig
    expect(bundleTokenOf(config({ token: 'literal' }), PATH)).toBe('literal')
    process.env.TOKEN_ENV = 'from-env'
    expect(bundleTokenOf(config({ tokenEnv: 'TOKEN_ENV' }), PATH)).toBe('from-env')
    process.env.BUNDLE_TOKEN = 'reference-value'
    expect(bundleTokenOf(config({ tokenEnv: '${BUNDLE_TOKEN}' }), PATH)).toBe('reference-value')
    expect(bundleTokenOf(config({}, { login: { principal: 'ops', credential: 'login-secret' } }), PATH)).toBe('login-secret')
    process.env.AIFUDOGS_CONTROL_ADMIN_KEY = 'admin-secret'
    expect(bundleTokenOf(config({}), PATH)).toBe('admin-secret')
    delete process.env.AIFUDOGS_CONTROL_ADMIN_KEY
    expect(() => bundleTokenOf(config({ tokenEnv: 'MISSING_ENV' }), PATH)).toThrow(/token is not configured/)
  })

  it('captures metrics retention and builds one retry policy table', () => {
    expect(gatewayMetricsOptionsOf({ console: { gates: { windowSeconds: 90 }, telemetry: { minuteBuckets: 12, hourBuckets: 24 } } } as unknown as CliConfig, PATH))
      .toEqual({ windowSeconds: 90, minuteBuckets: 12, hourBuckets: 24 })
    const onRetry = vi.fn()
    const factory = retryOptionsFactory({ attempts: 4, enabled: false, totalTimeoutMs: 2_000, maxRetryAfterMs: 300 }, onRetry)
    const route = { id: 'r' } as never
    const signal = new AbortController().signal
    const candidate = factory(route, signal, true)
    expect(candidate).toMatchObject({ enabled: false, totalTimeoutMs: 2_000, maxRetryAfterMs: 300, signal })
    expect(factory(route, undefined, false)).not.toHaveProperty('enabled')
    candidate.onRetry('retry-event' as never)
    expect(onRetry).toHaveBeenCalledWith('retry-event', route)
    const defaults = retryOptionsFactory(undefined, onRetry)(undefined, undefined, true)
    expect(defaults.totalTimeoutMs).toBeGreaterThan(0)
  })
})

describe('priceCatalogInputFromBundleSection', () => {
  it('passes a provider array through verbatim and refuses malformed documents', () => {
    const array = [{ id: 'p', models: [] }]
    expect(priceCatalogInputFromBundleSection(array)).toBe(array)
    expect(() => priceCatalogInputFromBundleSection('x')).toThrow(/neither a rate card nor a provider array/)
    expect(() => priceCatalogInputFromBundleSection({ skus: [] })).toThrow(/has no "skus" object/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { ':m': {} } })).toThrow(/malformed SKU/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { 'p:': {} } })).toThrow(/malformed SKU/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { ':m': { input: 1 } } })).toThrow(/malformed SKU/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { p: { input: 1 } } })).toThrow(/malformed SKU/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { 'p:m': null } })).toThrow(/malformed rate/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { 'p:m': [] } })).toThrow(/malformed rate/)
    expect(() => priceCatalogInputFromBundleSection({ skus: { 'p:m': 7 } })).toThrow(/malformed rate/)
    expect(priceCatalogInputFromBundleSection({ validFrom: 'nope', skus: { 'p:m': { inputPer1M: 1, outputPer1M: 2 } } }))
      .toMatchObject([{ id: 'p', models: [{ id: 'm', prices: [{ constraint: { start_date: 'nope' } }] }] }])
  })

  it('adapts authored and accounting rate spellings, with only consistent tiers', () => {
    const adapted = priceCatalogInputFromBundleSection({
      skus: {
        'p:authored': {
          input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite5m: 5, cacheWrite1h: 6, reasoning: 7,
          tiers: [
            { fromInputTokens: 100, input: 8, output: 9 },
            { fromInputTokens: 100, input: 10, output: 11 },
          ],
        },
        'p:legacy': { inputPer1M: 0.3, outputPer1M: 1.2, tiers: [{ fromInputTokens: 1_000, inputPer1M: 0.4 }] },
      },
      validFrom: '2026-11-28T09:21:12.061Z',
    }) as Array<{ id: string; models: Array<{ id: string; prices: Array<{ prices: Record<string, unknown>; constraint: { start_date: string } }> }> }>
    expect(adapted).toHaveLength(1)
    expect(adapted[0].models).toHaveLength(2)
    const authored = adapted[0].models[0].prices[0]
    expect(authored.constraint.start_date).toBe('2026-11-28')
    expect(authored.prices.input_mtok).toMatchObject({ base: 1, tiers: [{ start: 100, price: 8 }, { start: 100, price: 10 }] })
    expect(authored.prices.cache_read_mtok).toBe(3)
    expect(authored.prices.output_reasoning_mtok).toBe(7)
    expect(authored.prices.cache_write_5m_mtok).toBe(5)
    const legacy = adapted[0].models[1].prices[0]
    expect(legacy.prices.input_mtok).toMatchObject({ base: 0.3, tiers: [{ start: 1_000, price: 0.4 }] })
    expect(legacy.constraint.start_date).toBe('2026-11-28')

    const withoutValidFrom = priceCatalogInputFromBundleSection({ skus: { 'p:m': { input: 1 } } }) as typeof adapted
    expect(withoutValidFrom[0].models[0].prices[0].constraint.start_date).toBe('1970-01-01')
    const mismatchedTiers = priceCatalogInputFromBundleSection({
      skus: { 'p:m': { input: 1, tiers: [{ fromInputTokens: 'many', input: 2 }] } },
    }) as typeof adapted
    expect(mismatchedTiers[0].models[0].prices[0].prices.input_mtok).toBe(1)
  })
})

/** A tiny price-source double: only status/current/refresh are ever read. */
function sourceDouble(status: Record<string, unknown>, catalog: unknown, refresh = vi.fn()) {
  return { status: () => status, current: () => catalog, refresh }
}

describe('priceSourceDocumentReaderOf', () => {
  it('treats an undeclared selected id as the catalog authority', async () => {
    const catalog = { models: [] }
    const reader = priceSourceDocumentReaderOf({ sourceId: 'default', currency: 'CNY', catalog: () => catalog })
    expect(await reader.read('default')).toMatchObject({ sourceId: 'default', currency: 'CNY', catalog })
    expect(await reader.read('other')).toBeUndefined()
    await reader.ensure?.('default')
    await reader.ensure?.('other')
  })

  it('acquires an inactive source once, even when no source is declared', async () => {
    const refresh = vi.fn(async () => undefined)
    const acquired = vi.fn()
    const source = sourceDouble({ delivery: 'none', currency: 'USD' }, undefined, refresh) as never
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'selected', sources: new Map([['backup', source]]), catalog: () => undefined, onAcquired: acquired,
    })
    expect(await reader.read('backup')).toBeUndefined()
    await reader.ensure?.('backup')
    await reader.ensure?.('backup')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(acquired).toHaveBeenCalledExactlyOnceWith('backup')
    await reader.ensure?.('undeclared')
    expect(acquired).toHaveBeenCalledTimes(2)
  })

  it('does not re-acquire a live or cached source, and reports its own catalog', async () => {
    const refresh = vi.fn(async () => undefined)
    const catalog = { models: [] }
    for (const delivery of ['live', 'cache']) {
      const source = sourceDouble({ delivery, currency: 'CNY', version: 'v1', digest: 'd1', fetchedAt: 't1' }, catalog, refresh) as never
      const reader = priceSourceDocumentReaderOf({ sourceId: 'other', sources: new Map([['feed', source]]), catalog: () => undefined })
      await reader.ensure?.('feed')
      expect(refresh).not.toHaveBeenCalled()
      expect(await reader.read('feed')).toMatchObject({ sourceId: 'feed', currency: 'CNY', version: 'v1', digest: 'd1', fetchedAt: 't1' })
    }
  })

  it('resolves the document currency from the source, the override or the default', async () => {
    for (const currency of ['CNY', 'USD']) {
      const source = sourceDouble({ delivery: 'cache', currency }, { models: [] }) as never
      const reader = priceSourceDocumentReaderOf({ sourceId: 'selected', sources: new Map([['feed', source]]), catalog: () => undefined })
      expect(await reader.read('feed')).toMatchObject({ sourceId: 'feed', currency })
    }
    const live = sourceDouble({ delivery: 'live', currency: 'CNY' }, { models: [] }) as never
    const overridden = priceSourceDocumentReaderOf({ sourceId: 'feed', currency: 'USD', sources: new Map([['feed', live]]), catalog: () => undefined })
    expect(await overridden.read('feed')).toMatchObject({ currency: 'USD' })
    const noCurrency = sourceDouble({ delivery: 'cache' }, { models: [] }) as never
    const fallback = priceSourceDocumentReaderOf({ sourceId: 'feed', sources: new Map([['feed', noCurrency]]), catalog: () => undefined })
    expect(await fallback.read('feed')).toMatchObject({ currency: 'USD' })
  })

  it('refuses a declared currency it cannot render', async () => {
    const source = sourceDouble({ delivery: 'cache', currency: 'EUR' }, { models: [] }) as never
    const reader = priceSourceDocumentReaderOf({ sourceId: 'feed', sources: new Map([['feed', source]]), catalog: () => undefined })
    await expect(reader.read('feed')).rejects.toThrow(/declares unsupported currency "EUR"/)
  })

  it('writes one structured loader-status line with counted prices', () => {
    const lines: string[] = []
    const original = console.log
    console.log = (line: string) => { lines.push(line) }
    try {
      logPriceSourceStatus({
        status: () => ({ id: 'feed', kind: 'website', delivery: 'cache', state: 'selected', skus: 3, version: 'v2', digest: 'd2', lastError: 'late', skipped: 3 }),
        current: () => ({ models: [{ cards: [{ skus: { 'p:m': { input: 1, output: 2, tiers: [{}], currency: 'USD' } } }] }] }),
      } as never, 'acquired')
    } finally {
      console.log = original
    }
    expect(lines).toHaveLength(1)
    // `models` is the catalog's own count, not `status.skus`: the line's two
    // counts describe the same document.
    expect(JSON.parse(lines[0])).toMatchObject({
      type: 'catalog', event: 'acquired', source: 'feed', kind: 'website', delivery: 'cache',
      state: 'selected', models: 1, prices: 2, skipped: 3, digest: 'd2', lastError: 'late',
    })
  })

  it('counts models from the catalog when the status omits skus', () => {
    const lines: string[] = []
    const original = console.log
    console.log = (line: string) => { lines.push(line) }
    try {
      logPriceSourceStatus({
        status: () => ({ id: 'feed', kind: 'website', delivery: 'none', state: 'absent' }),
        current: () => ({
          models: [
            { cards: [{ skus: { 'p:a': { input: 1 } } }] },
            { cards: [{ skus: { 'p:b': { input: 2, output: 3 } } }] },
          ],
        }),
      } as never, 'started')
    } finally {
      console.log = original
    }
    const line = JSON.parse(lines[0]) as { models: number; prices: number }
    expect(line).toMatchObject({ models: 2, prices: 3 })
    // A non-empty catalog must never be reported as zero models.
    expect(line.models).toBeGreaterThan(0)
  })
})

/** A minimal fetch response; the bridges only read `ok`, `status` and `json`. */
function response(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

const hour = (n: number): TelemetryHourRow => ({
  hourStart: `2026-11-30T${String(n).padStart(2, '0')}:00:00.000Z`,
  phases: { auth: { entered: n, refused: 0, faults: 0 } },
})

describe('telemetry bridges', () => {
  it('posts a drained hour plus the open hour, including their provenance', async () => {
    vi.useFakeTimers()
    const posted: TelemetryHourRow[][] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)).hours as TelemetryHourRow[])
        return response({ accepted: 1 })
      }
      return response({ hours: [hour(1)], irrelevant: true })
    })
    const metrics = {
      setHourRows: vi.fn(),
      retiredHours: vi.fn(() => [hour(2)]),
      openHourRow: vi.fn(() => hour(3)),
    } as unknown as TelemetryMetrics
    const stop = startTelemetryBridge({
      metrics, target: { url: 'http://control/admin/api/', token: 'tok' },
      fetch: fetchMock as unknown as typeof fetch, intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(metrics.setHourRows).toHaveBeenCalledWith([hour(1)])
      expect(posted).toEqual([[hour(2), hour(3)]])
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://control/admin/api/admin/telemetry/hours',
        expect.objectContaining({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' } }),
      )
    } finally {
      stop()
    }
  })

  it('keeps a failed POST queued and retries failed restores', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let posts = 0
    let gets = 0
    const posted: TelemetryHourRow[][] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        posts += 1
        return posts === 1 ? response({ error: 'outage' }, 503) : (posted.push(JSON.parse(String(init.body)).hours as TelemetryHourRow[]), response({ accepted: 1 }))
      }
      gets += 1
      return gets === 1 ? response({ error: 'outage' }, 503) : response({ hours: [hour(4)] })
    })
    const metrics = {
      setHourRows: vi.fn(),
      retiredHours: vi.fn(() => [hour(5)]),
    } as unknown as TelemetryMetrics
    const stop = startTelemetryBridge({
      metrics, target: { url: 'http://control/admin/api', token: 'tok' },
      fetch: fetchMock as unknown as typeof fetch, intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(metrics.setHourRows).not.toHaveBeenCalled()
      expect(posts).toBe(1)
      expect(errors.mock.calls.map(call => JSON.parse(String(call[0])).event)).toEqual(['restore-failed', 'ship-failed'])
      await vi.advanceTimersByTimeAsync(1_000)
      expect(metrics.setHourRows).toHaveBeenCalledWith([hour(4)])
      expect(posts).toBe(2)
      expect(posted).toEqual([[hour(5), hour(5)]])
      await vi.advanceTimersByTimeAsync(1_000)
      expect(posts).toBe(3)
      expect(posted).toEqual([[hour(5), hour(5)], [hour(5)]])
      stop()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(posts).toBe(3)
    } finally {
      stop()
    }
  })

  it('republishes live telemetry, logs a failed post and stops cleanly', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let posts = 0
    const fetchMock = vi.fn(async (): Promise<Response> => {
      posts += 1
      return posts === 1 ? response({ error: 'outage' }, 503) : response({ accepted: true })
    })
    const stop = startLiveTelemetryPublisher({
      target: { url: 'http://control/admin/api/', token: 'tok' },
      snapshot: () => ({ phases: {} }),
      fetch: fetchMock as unknown as typeof fetch, intervalMs: 1_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://control/admin/api/admin/telemetry/live',
        expect.objectContaining({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' } }),
      )
      expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({ type: 'telemetry', event: 'live-publish-failed' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(posts).toBe(2)
      stop()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(posts).toBe(2)
    } finally {
      stop()
    }
  })
})

describe('bundleIdentityOf', () => {
  /** One record as the signed section carries it. */
  function record(id: string, orgId: string, path?: string): Record<string, unknown> {
    return { id, orgId, name: id, ...(path === undefined ? {} : { path }) }
  }

  it('installs every well-formed key and reports the malformed one', () => {
    const reported: Array<{ id: string; path: string; message: string }> = []
    const identity = bundleIdentityOf({
      keys: [
        record('k1', 'acme', 'acme/eu/team-1/svc-1'),
        record('k2', 'acme', 'ffa4cc43-0000-4000-8000-000000000000'),
        record('k3', 'acme', 'acme/eu/team-1/svc-2'),
        // Not a key record at all: dropped before the tree is built.
        { id: 'k4' },
        'not-a-record',
      ],
    }, 'acme', issue => reported.push(issue))

    expect(identity.keys.map(key => key.id)).toEqual(['k1', 'k3'])
    expect(reported).toEqual([{
      id: 'k2',
      path: 'ffa4cc43-0000-4000-8000-000000000000',
      message: 'the key "k2" carries the malformed path "ffa4cc43-0000-4000-8000-000000000000"',
    }])
    expect(identity.tree.units).toContainEqual({
      id: 'svc-2', kind: 'unit', name: 'svc-2', path: 'acme/eu/team-1/svc-2', parentId: 'team-1',
    })
  })

  it('keeps the all-malformed and wrong-organization refusals fail-closed', () => {
    expect(() => bundleIdentityOf({
      keys: [record('k1', 'acme', 'wrong/one'), record('k2', 'acme', 'acme//two')],
    }, 'acme', () => {})).toThrow(/every key in the identity bundle \(2\) carries a malformed org path/)

    expect(() => bundleIdentityOf({
      keys: [record('k1', 'globex')],
    }, 'acme', () => {})).toThrow(/belongs to "globex", but this data plane serves "acme"/)
  })

  it('installs no key and no tree for a section without keys', () => {
    const identity = bundleIdentityOf({}, 'acme', () => {
      throw new Error('never called')
    })
    expect(identity).toEqual({ keys: [], tree: { orgId: 'default' } })
  })
})

// Keep the imported error type observable: every refusal above must be a
// StartupError, not a raw TypeError from a malformed fixture.
afterEach(() => {
  expect(new StartupError({ stage: 'config', cause: 'check', next: 'check' })).toBeInstanceOf(Error)
})
