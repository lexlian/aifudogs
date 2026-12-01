// SPDX-License-Identifier: Apache-2.0
/**
 * The CLI surfaces that had no test at all: the entry
 * point's dispatch, `keys`, and `cache`.
 *
 * The properties are the ones a terminal operator relies on: an unknown
 * command exits 2 with a next step, `--json` is the machine contract and the
 * human path is a rendering of the same object, a key secret is printed once
 * and never persisted, and a cache command that cannot do what it was asked
 * says so with a non-zero code instead of reporting a success that changed
 * nothing.
 *
 * `main` is driven in-process (it sets `process.exitCode`, never calls
 * `process.exit`); the two listeners it would start and the Redis client are
 * injected through module mocks so no socket is opened.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dump } from 'js-yaml'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ensureOrgTreePath } from '@aifudogs/gateway-identity'
import { parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import { StartupError } from '../src/diagnostics.ts'
import type { CliConfig } from '../src/config.ts'
import { runKeys } from '../src/keys.ts'
import { runCache } from '../src/commands/cache.ts'
import { runRegistry } from '../src/commands/registry.ts'
import { main } from '../src/main.ts'

/** The fake Redis the purge path reaches for, so no server is needed. */
const redisState = vi.hoisted(() => ({
  namespaces: new Map<string, string[]>(),
  deletedKeys: [] as string[],
  urls: [] as string[],
  disconnects: 0,
}))

vi.mock('ioredis', () => ({
  Redis: class {
    constructor(url: string) {
      redisState.urls.push(url)
    }

    smembers(key: string): Promise<string[]> {
      return Promise.resolve(redisState.namespaces.get(key.slice('aifudogs:cache:ns:'.length)) ?? [])
    }

    del(...keys: string[]): Promise<number> {
      redisState.deletedKeys.push(...keys)
      return Promise.resolve(keys.length)
    }

    disconnect(): void {
      redisState.disconnects += 1
    }
  },
}))

/** The options `main` handed the data plane, captured instead of listening. */
const serveCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('../src/serve.ts', () => ({
  runServe: async (options: Record<string, unknown>) => {
    serveCalls.push(options)
  },
}))

/** The options `main` handed the control plane. */
const controlCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('../src/control.ts', async () => {
  const { resolve } = await import('node:path')
  // The real section guard and path resolver live in config.ts, which this
  // suite does not mock, so the stand-in cannot drift from their defaults.
  const { controlSectionOf, resolvePaths } = await import('../src/config.ts')
  return {
    runControlServe: async (options: Record<string, unknown>) => {
      controlCalls.push(options)
    },
    /**
     * The connection shape `main.ts` destructures from the lazy import even on
     * `--identity` paths. Same defaults and same resolved database as the real
     * resolver: 127.0.0.1:9080, org `default`, admin `bootstrap`, the ambient
     * admin token, and `<dataDir>/control.sqlite`.
     */
    controlConnectionOf: (
      config: CliConfig,
      overrides: Partial<{
        host: string; port: number; org: string; admin: string
        url: string; adminToken: string
      }> = {},
    ) => {
      const control = controlSectionOf<{
        host?: string; port?: number; org?: string; admin?: string; adminToken?: string
      }>(config)
      const host = overrides.host ?? control.host ?? '127.0.0.1'
      const port = overrides.port ?? control.port ?? 9080
      const org = overrides.org ?? control.org ?? 'default'
      const admin = overrides.admin ?? control.admin ?? 'admin'
      const adminToken = overrides.adminToken ?? control.adminToken ?? process.env.AIFUDOGS_CONTROL_ADMIN_KEY
      return {
        host,
        port,
        org,
        admin,
        adminToken,
        url: overrides.url ?? `http://${host}:${port}`,
        database: resolve(resolvePaths(config).controlDb),
      }
    },
  }
})

/** The reconcile run, which returns an exit code of its own (3 = not reconciled). */
const reconcileCalls = vi.hoisted(() => [] as Array<{ command: Record<string, unknown>; config: unknown }>)
vi.mock('../src/reconcile.ts', () => ({
  runControlReconcile: async (command: Record<string, unknown>, config: unknown) => {
    reconcileCalls.push({ command, config })
    return 3
  },
}))

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []
let previousExitCode: number | string | undefined

beforeEach(() => {
  previousExitCode = process.exitCode
  redisState.namespaces.clear()
  redisState.deletedKeys.length = 0
  redisState.urls.length = 0
  redisState.disconnects = 0
  serveCalls.length = 0
  controlCalls.length = 0
  reconcileCalls.length = 0
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.exitCode = previousExitCode
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-commands-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The strict six-key document the loader accepts, with test-specific sections. */
function sixKey(document: {
  bootstrap?: Record<string, unknown>
  deploymentConfig?: Record<string, unknown>
  accessPolicy?: Record<string, unknown>
  budget?: Record<string, unknown>
}): string {
  return dump({
    bootstrap: { instanceId: 'test-gateway', ...document.bootstrap },
    deploymentConfig: document.deploymentConfig ?? {},
    ...(document.accessPolicy === undefined ? {} : { accessPolicy: document.accessPolicy }),
    ...(document.budget === undefined ? {} : { budget: document.budget }),
    modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: { authority: 'report' },
  }, { noRefs: true })
}

/** Capture what a command writes, in both streams. */
interface Captured {
  readonly logs: string[]
  readonly errors: string[]
  readonly json: () => unknown
}

function capture(): Captured {
  const logs: string[] = []
  const errors: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
    logs.push(values.map(value => String(value)).join(' '))
  })
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
    errors.push(values.map(value => String(value)).join(' '))
  })
  return { logs, errors, json: () => JSON.parse(logs.join('\n')) as unknown }
}

/** Run the entry point and report the exit code it set. */
async function runMain(argv: readonly string[]): Promise<number | string | undefined> {
  process.exitCode = undefined
  await main(argv)
  return process.exitCode
}

function keysCommand(args: readonly string[]): Extract<Command, { kind: 'keys' }> {
  const command = parseArgs(['keys', ...args])
  if (command.kind !== 'keys') throw new Error('the parser did not produce a keys command')
  return command
}

function cacheCommand(args: readonly string[]): Extract<Command, { kind: 'cache' }> {
  const command = parseArgs(['cache', ...args])
  if (command.kind !== 'cache') throw new Error('the parser did not produce a cache command')
  return command
}

function registryCommand(args: readonly string[]): Extract<Command, { kind: 'registry' }> {
  const command = parseArgs(['registry', ...args])
  if (command.kind !== 'registry') throw new Error('the parser did not produce a registry command')
  return command
}

/** Await a run that must fail, and return the diagnostic. */
async function startupError(run: Promise<unknown>): Promise<StartupError> {
  try {
    await run
  } catch (error) {
    if (error instanceof StartupError) return error
    throw error
  }
  throw new Error('expected a StartupError')
}

const REGISTRY_WITH_CACHE_PRICES = [
  'version: 1',
  'providers:',
  '  - id: mock',
  '    protocol: openai',
  'models:',
  '  - id: priced',
  '    canonicalId: lab/priced',
  '    capabilities:',
  '      - chat',
  '    priceSource: registry',
  '    pricing:',
  '      inputPer1k: 0.0025',
  '      outputPer1k: 0.01',
  '      cacheReadPer1k: 0.00025',
  '      cacheWritePer1k: 0.003125',
  '    targets:',
  '      - provider: mock',
  '        weight: 1',
  '',
].join('\n')

const REGISTRY_WITH_CACHE_AT_INPUT_RATE = [
  'version: 1',
  'providers:',
  '  - id: mock',
  '    protocol: openai',
  'models:',
  '  - id: flat',
  '    canonicalId: lab/flat',
  '    capabilities:',
  '      - chat',
  '    priceSource: registry',
  '    pricing:',
  '      inputPer1k: 0.0025',
  '      outputPer1k: 0.01',
  '      cacheReadPer1k: 0.0025',
  '    targets:',
  '      - provider: mock',
  '        weight: 1',
  '',
].join('\n')

describe('the CLI entry point', () => {
  it('prints the usage text for help and exits zero', async () => {
    const output = capture()
    expect(await runMain([])).toBe(0)
    expect(output.logs[0]).toContain('Usage:')
    expect(output.logs[0]).toContain('aifudogs cache')
  })

  it('renders version as JSON and as one human line', async () => {
    // The manifest is the authority, so a release bump never edits a test.
    const manifest = JSON.parse(
      await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as { version: string }
    const asJson = capture()
    expect(await runMain(['version', '--json'])).toBe(0)
    expect(asJson.json()).toMatchObject({ name: '@aifudogs/gateway-cli', version: manifest.version })
    vi.restoreAllMocks()

    const human = capture()
    expect(await runMain(['--version'])).toBe(0)
    expect(human.logs[0]).toMatch(new RegExp(`^aifudogs ${manifest.version.replace(/\./g, '\\.')} \\(node `))
  })

  it('lists the vendored tree in both shapes', async () => {
    const asJson = capture()
    expect(await runMain(['vendor', '--json'])).toBe(0)
    const packages = asJson.json() as Array<{ name: string; path: string }>
    expect(packages.length).toBeGreaterThan(0)
    expect(packages.every(entry => entry.path.startsWith('vendor/'))).toBe(true)
    vi.restoreAllMocks()

    const human = capture()
    expect(await runMain(['vendor'])).toBe(0)
    expect(human.logs).toHaveLength(packages.length)
    expect(human.logs.every(line => line.includes('@aifudogs/'))).toBe(true)
  })

  it('reports config check for a found and an absent file', async () => {
    const directory = await workspace()
    const present = join(directory, 'gateway.config.yaml')
    await writeFile(present, sixKey({ bootstrap: { port: 9001 } }), 'utf8')

    const found = capture()
    expect(await runMain(['config', 'check', '--config', present])).toBe(0)
    expect(found.logs[0]).toBe(`config ok: ${present}`)
    vi.restoreAllMocks()

    const absent = join(directory, 'missing.yaml')
    const defaults = capture()
    expect(await runMain(['config', 'check', '--config', absent, '--json'])).toBe(0)
    expect(defaults.json()).toEqual({ ok: true, path: absent, found: false })
    vi.restoreAllMocks()

    const human = capture()
    expect(await runMain(['config', 'check', '--config', absent])).toBe(0)
    expect(human.logs[0]).toContain('defaults: file absent')
  })

  it('accepts a checkpoint cadence that outruns the writer but warns with the measured ceiling', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, sixKey({
      deploymentConfig: { auditCheckpoint: { everyRecords: 5 } },
    }), 'utf8')

    const asJson = capture()
    expect(await runMain(['config', 'check', '--config', path, '--json'])).toBe(0)
    const body = asJson.json() as {
      ok: boolean
      warnings?: Array<{ code: string; everyRecords: number; message: string; measured: string }>
    }
    expect(body.ok).toBe(true)
    expect(body.warnings?.[0]?.code).toBe('audit-checkpoint-rate')
    expect(body.warnings?.[0]?.everyRecords).toBe(5)
    // The warning is evidence, not taste: it names what was measured.
    expect(body.warnings?.[0]?.message).toContain('59,605')
    expect(body.warnings?.[0]?.measured).toContain('2.7k records/s')
    vi.restoreAllMocks()

    const human = capture()
    expect(await runMain(['config', 'check', '--config', path])).toBe(0)
    expect(human.errors.join('\n')).toContain('aifudogs: warning:')
    expect(human.errors.join('\n')).toContain('everyRecords to >= 100')
    vi.restoreAllMocks()

    // The shipped default (1,000 records per anchor) is not warned about.
    const shipped = join(directory, 'shipped.yaml')
    await writeFile(shipped, sixKey({
      deploymentConfig: { auditCheckpoint: { everyRecords: 1_000 } },
    }), 'utf8')
    const quiet = capture()
    expect(await runMain(['config', 'check', '--config', shipped, '--json'])).toBe(0)
    expect((quiet.json() as { warnings?: unknown }).warnings).toBeUndefined()
  })

  it('dumps config as redacted JSON or as YAML', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, sixKey({
      bootstrap: {
        port: 9002,
        upstream: { baseUrl: 'http://x', apiKey: 'sk-secret' },
      },
    }), 'utf8')

    const asJson = capture()
    expect(await runMain(['config', 'dump', '--config', path, '--json'])).toBe(0)
    expect((asJson.json() as { bootstrap: { upstream: unknown } }).bootstrap.upstream)
      .toEqual({ baseUrl: 'http://x', apiKey: '[redacted]' })
    vi.restoreAllMocks()

    const yaml = capture()
    expect(await runMain(['config', 'dump', '--config', path, '--yaml'])).toBe(0)
    expect(yaml.logs[0]).toContain('port: 9002')
    expect(yaml.logs[0]).not.toContain('sk-secret')
    expect(yaml.logs[0]).toContain('[redacted]')
  })

  it('turns an unparseable config into a JSON diagnostic and exit 1', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, 'host: [unclosed\n', 'utf8')

    const output = capture()
    expect(await runMain(['config', 'check', '--config', path, '--json'])).toBe(1)
    expect(output.json()).toMatchObject({ ok: false, error: { stage: 'config' } })
  })

  it('renders the same failure for a human on stderr', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, 'host: [unclosed\n', 'utf8')

    const output = capture()
    expect(await runMain(['config', 'check', '--config', path])).toBe(1)
    expect(output.errors[0]).toContain('aifudogs: config failed')
    expect(output.errors.join('\n')).toContain('next:')
    expect(output.logs).toHaveLength(0)
  })

  it('runs doctor and returns its verdict as the exit code', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, sixKey({ bootstrap: { dataDir: join(directory, 'data') } }), 'utf8')

    const asJson = capture()
    expect(await runMain(['doctor', '--config', path, '--json'])).toBe(0)
    const report = asJson.json() as { ok: boolean; checks: Array<{ name: string }> }
    expect(report.ok).toBe(true)
    expect(report.checks.map(check => check.name)).toEqual(['config', 'identity', 'ledger', 'upstream', 'state-store', 'plugin-plan', 'spend-data', 'vendor-tree', 'price-source'])
    vi.restoreAllMocks()

    const broken = join(directory, 'broken-identity.json')
    await writeFile(broken, '{}\n', 'utf8')
    const failing = join(directory, 'failing.yaml')
    await writeFile(failing, sixKey({
      bootstrap: { dataDir: join(directory, 'data'), identityFile: broken },
    }), 'utf8')

    const human = capture()
    expect(await runMain(['doctor', '--config', failing])).toBe(1)
    expect(human.logs.join('\n')).toContain('✗')
    expect(human.logs.at(-1)).toBe('doctor: failed')
  })

  it('turns a doctor startup failure into a JSON diagnostic and exit 1', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, 'host: [unclosed\n', 'utf8')

    const asJson = capture()
    expect(await runMain(['doctor', '--config', path, '--json'])).toBe(1)
    expect(asJson.json()).toMatchObject({ ok: false, error: { stage: 'config' } })
    vi.restoreAllMocks()

    const human = capture()
    expect(await runMain(['doctor', '--config', path])).toBe(1)
    expect(human.errors[0]).toContain('aifudogs: config failed')
  })

  it('dispatches keys to the identity file it was given', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const output = capture()
    expect(await runMain(['keys', 'list', '--identity', identity, '--json'])).toBe(0)
    expect(output.json()).toEqual([])
  })

  it('dispatches cache lint and propagates its finding verdict', async () => {
    const directory = await workspace()
    const prompt = join(directory, 'prompt.txt')
    await writeFile(prompt, 'You are a helpful assistant.\n', 'utf8')

    const clean = capture()
    expect(await runMain(['cache', 'lint', prompt, '--json'])).toBe(0)
    expect(clean.json()).toMatchObject({ file: prompt, clean: true, findings: [] })
    vi.restoreAllMocks()

    await writeFile(prompt, 'at 2026-11-13T10:00:00Z\n', 'utf8')
    const dirty = capture()
    expect(await runMain(['cache', 'lint', prompt, '--json'])).toBe(1)
    expect((dirty.json() as { findings: unknown[] }).findings.length).toBeGreaterThan(0)
  })

  it('dispatches registry validate beside the deployment config', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9004 } }), 'utf8')

    const output = capture()
    expect(await runMain(['registry', 'validate', '--config', config])).toBe(0)
    expect(output.logs[0]).toBe(`✓ ${join(directory, 'registry.yaml')}`)
    expect(output.logs.join('\n')).toContain('the registry would install')
  })

  it('hands serve the config, host, and port', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9005 } }), 'utf8')

    const output = capture()
    expect(await runMain(['serve', '--config', config, '--host', '127.0.0.1', '--port', '9999'])).toBe(0)
    expect(output.logs).toHaveLength(0)
    expect(serveCalls[0]).toMatchObject({ configPath: config, host: '127.0.0.1', port: 9999 })
  })

  it('hands the force-prune flag to serve', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9006 } }), 'utf8')

    expect(await runMain(['serve', '--config', config, '--force-prune-bundles'])).toBe(0)
    expect(serveCalls[0]).toMatchObject({ configPath: config, forcePruneBundles: true })
  })

  it('announces the console for admin and lets the config supply the port', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 8123 } }), 'utf8')

    const output = capture()
    expect(await runMain(['admin', '--config', config])).toBe(0)
    expect(output.logs).toHaveLength(0)
    expect(serveCalls[0]).toMatchObject({ configPath: config, open: true })
    expect('port' in serveCalls[0]!).toBe(false)
  })

  it('hands control serve its org and admin token', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9080 } }), 'utf8')

    expect(await runMain(['control', 'serve', '--config', config, '--host', '127.0.0.1', '--port', '9099',
      '--org', 'acme', '--admin', 'tok'])).toBe(0)
    expect(controlCalls[0]).toMatchObject({ configPath: config, host: '127.0.0.1', port: 9099, org: 'acme', admin: 'tok' })
  })

  it('propagates the reconcile exit code instead of flattening it to zero', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9080 } }), 'utf8')

    expect(await runMain(['control', 'reconcile', '--config', config, '--period', '2026-10', '--invoice', 'invoice.json'])).toBe(3)
    expect(reconcileCalls[0]!.command).toMatchObject({ period: '2026-10', invoice: 'invoice.json' })
  })

  it('exits 2 on a usage error and prints the next command', async () => {
    const output = capture()
    expect(await runMain(['wat'])).toBe(2)
    expect(output.errors[0]).toBe('aifudogs: unknown command "wat"')
    expect(output.errors[1]).toBe('next: aifudogs --help')
  })

  it('exits 1 and renders a startup diagnostic from a command', async () => {
    const directory = await workspace()
    const output = capture()
    expect(await runMain(['keys', 'rotate', '--identity', join(directory, 'identity.json')])).toBe(1)
    expect(output.errors[0]).toContain('aifudogs: usage failed')
    expect(output.errors.join('\n')).toContain('next:       aifudogs keys list')
  })

  it('exits 1 and names an unexpected failure rather than swallowing it', async () => {
    const directory = await workspace()
    const output = capture()
    expect(await runMain(['keys', 'revoke', '--identity', join(directory, 'identity.json'), '--id', 'nope'])).toBe(1)
    expect(output.errors[0]).toBe('unexpected failure: the key "nope" does not exist')
  })
})

describe('the org tree helper', () => {
  it('creates every node of a path, of any kind (D81)', () => {
    const tree = ensureOrgTreePath({ orgId: 'acme' }, 'acme/holdings/emea', ['group', 'subsidiary'])
    expect(tree.units?.map(unit => [unit.kind, unit.id, unit.path])).toEqual([
      ['org', 'acme', 'acme'],
      ['group', 'holdings', 'acme/holdings'],
      ['subsidiary', 'emea', 'acme/holdings/emea'],
    ])
  })

  it('is idempotent', () => {
    const once = ensureOrgTreePath({ orgId: 'acme' }, 'acme/eng/platform')
    expect(ensureOrgTreePath(once, 'acme/eng/platform')).toEqual(once)
  })

  it('preserves the siblings already in the tree', () => {
    const existing = ensureOrgTreePath({ orgId: 'acme' }, 'acme/eng/platform', ['dept', 'team'])
    const extended = ensureOrgTreePath(existing, 'acme/eng/billing', ['dept', 'team'])
    expect(extended.units?.filter(unit => unit.kind === 'team').map(unit => unit.id)).toEqual(['platform', 'billing'])
  })

  it('refuses a path that is not under the organization', () => {
    expect(() => ensureOrgTreePath({ orgId: 'acme' }, 'other/eng')).toThrow(/not under/)
  })
})

describe('the keys command', () => {
  it('says there are no keys for an identity file that does not exist yet', async () => {
    const directory = await workspace()
    const output = capture()
    expect(await runKeys(keysCommand(['list', '--identity', join(directory, 'identity.json')]), 'unused.json')).toBe(0)
    expect(output.logs).toEqual(['no keys'])
  })

  it('prints the created key once as JSON and persists no plaintext', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const output = capture()
    const code = await runKeys(keysCommand(['create', '--identity', identity, '--name', 'ci', '--org', 'acme',
      '--department', 'eng', '--team', 'platform', '--project', 'gateway', '--application', 'api',
      '--budget-tag', 'team-a', '--json']), 'unused.json')
    expect(code).toBe(0)

    const issued = output.json() as { id: string; name: string; orgId: string; secret: string }
    expect(issued).toMatchObject({ name: 'ci', orgId: 'acme' })
    expect(issued.secret).toMatch(/^sk-gw-live-/)

    const persisted = await readFile(identity, 'utf8')
    expect(persisted).not.toContain(issued.secret)
    expect(persisted).not.toContain(issued.secret.split('.')[1]!)
    const document = JSON.parse(persisted) as { version: number; org: unknown; keys: Array<{ id: string }> }
    expect(document.version).toBe(2)
    expect(document.keys.map(record => record.id)).toEqual([issued.id])
    expect(document.org).toMatchObject({
      units: expect.arrayContaining([
        expect.objectContaining({ id: 'eng', kind: 'dept', path: 'acme/eng' }),
        expect.objectContaining({ id: 'api', kind: 'app', path: 'acme/eng/platform/gateway/api' }),
      ]),
    })
  })

  it('issues a custom-kind, region-bound key and declares its path in the tree', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const output = capture()
    const code = await runKeys(keysCommand(['create', '--identity', identity, '--name', 'cell',
      '--org', 'acme', '--path', 'acme/eu', '--data-region', 'eu-west-1', '--json']), 'unused.json')
    expect(code).toBe(0)

    const issued = output.json() as { id: string; secret: string }
    const document = JSON.parse(await readFile(identity, 'utf8')) as {
      version: number
      org: { units?: Array<{ path: string }> }
      keys: Array<{ id: string; path?: string; orgUnitId?: string; dataRegion?: string }>
    }
    expect(issued.secret).toMatch(/^sk-gw-live-/)
    expect(document.keys[0]).toMatchObject({
      id: issued.id, path: 'acme/eu', orgUnitId: 'eu', dataRegion: 'eu-west-1',
    })
    // Without the node in the tree the resolver would deny the key it minted.
    expect(document.org.units?.map(unit => unit.path)).toContain('acme/eu')
  })

  it('prints the secret once on the human path with the store-it-now warning', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const output = capture()
    expect(await runKeys(keysCommand(['create', '--identity', identity]), 'unused.json')).toBe(0)

    expect(output.logs).toHaveLength(3)
    expect(output.logs[0]).toMatch(/^created key \S+ \(default\)$/)
    expect(output.logs[1]).toMatch(/^ {2}secret: sk-gw-live-/)
    expect(output.logs[2]).toBe('  (shown once — store it now)')
  })

  it('lists every record as JSON without a secret field', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const created = capture()
    await runKeys(keysCommand(['create', '--identity', identity, '--name', 'ci', '--budget-tag', 'team-a', '--json']), 'unused.json')
    const issued = created.json() as { id: string }
    vi.restoreAllMocks()

    const listed = capture()
    expect(await runKeys(keysCommand(['list', '--identity', identity, '--json']), 'unused.json')).toBe(0)
    expect(listed.json()).toEqual([{
      id: issued.id,
      name: 'ci',
      disabled: false,
      createdAt: expect.any(String),
      orgId: 'default',
      orgUnitId: 'default',
      path: 'default',
      budgetTagId: 'team-a',
    }])
    expect(listed.logs.join('\n')).not.toContain('secret')
  })

  it('marks a revoked key in the human listing', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const created = capture()
    await runKeys(keysCommand(['create', '--identity', identity, '--json']), 'unused.json')
    const issued = created.json() as { id: string }
    vi.restoreAllMocks()

    await runKeys(keysCommand(['revoke', '--identity', identity, '--id', issued.id]), 'unused.json')
    vi.restoreAllMocks()

    const listed = capture()
    expect(await runKeys(keysCommand(['list', '--identity', identity]), 'unused.json')).toBe(0)
    expect(listed.logs[0]).toContain('✗')
    expect(listed.logs[0]).toContain(issued.id)
  })

  it('rotates a key to a new secret and keeps the id', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const created = capture()
    await runKeys(keysCommand(['create', '--identity', identity, '--json']), 'unused.json')
    const issued = created.json() as { id: string; secret: string }
    vi.restoreAllMocks()

    const rotated = capture()
    expect(await runKeys(keysCommand(['rotate', '--identity', identity, '--id', issued.id, '--overlap-ms', '1000', '--json']), 'unused.json')).toBe(0)
    const result = rotated.json() as { id: string; secret: string }
    expect(result.id).toBe(issued.id)
    expect(result.secret).not.toBe(issued.secret)
    expect(result.secret).toMatch(/^sk-gw-live-/)
  })

  it('prints the new secret on the human rotate path', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const created = capture()
    await runKeys(keysCommand(['create', '--identity', identity, '--json']), 'unused.json')
    const issued = created.json() as { id: string }
    vi.restoreAllMocks()

    const rotated = capture()
    expect(await runKeys(keysCommand(['rotate', '--identity', identity, '--id', issued.id]), 'unused.json')).toBe(0)
    expect(rotated.logs[0]).toBe(`rotated key ${issued.id}`)
    expect(rotated.logs[1]).toMatch(/^ {2}new secret: sk-gw-live-/)
  })

  it('refuses rotate without an id before touching the file', async () => {
    const directory = await workspace()
    const error = await startupError(runKeys(keysCommand(['rotate', '--identity', join(directory, 'identity.json')]), 'unused.json'))
    expect(error.diagnostic.stage).toBe('usage')
    expect(error.diagnostic.next).toBe('aifudogs keys list')
  })

  it('surfaces an unknown rotate id as a failure', async () => {
    const directory = await workspace()
    await expect(runKeys(keysCommand(['rotate', '--identity', join(directory, 'identity.json'), '--id', 'nope']), 'unused.json'))
      .rejects.toThrow(/does not exist/)
  })

  it('revokes a key as JSON and reports the disabled flag', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const created = capture()
    await runKeys(keysCommand(['create', '--identity', identity, '--json']), 'unused.json')
    const issued = created.json() as { id: string }
    vi.restoreAllMocks()

    const revoked = capture()
    expect(await runKeys(keysCommand(['revoke', '--identity', identity, '--id', issued.id, '--json']), 'unused.json')).toBe(0)
    expect(revoked.json()).toEqual({ id: issued.id, disabled: true })
  })

  it('names the revoked key and its id on the human path', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    const created = capture()
    await runKeys(keysCommand(['create', '--identity', identity, '--name', 'ci', '--json']), 'unused.json')
    const issued = created.json() as { id: string }
    vi.restoreAllMocks()

    const revoked = capture()
    expect(await runKeys(keysCommand(['revoke', '--identity', identity, '--id', issued.id]), 'unused.json')).toBe(0)
    expect(revoked.logs[0]).toBe(`revoked key ${issued.id} (ci)`)
  })

  it('rejects an unknown revoke id rather than reporting success', async () => {
    const directory = await workspace()
    await expect(runKeys(keysCommand(['revoke', '--identity', join(directory, 'identity.json'), '--id', 'nope']), 'unused.json'))
      .rejects.toThrow(/does not exist/)
  })

  it('reads a bare version-2 document as an empty key list', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    await writeFile(identity, JSON.stringify({ version: 2, org: { orgId: 'acme' }, keys: [] }), 'utf8')

    const output = capture()
    expect(await runKeys(keysCommand(['list', '--identity', identity, '--json']), 'unused.json')).toBe(0)
    expect(output.json()).toEqual([])
  })

  it('refuses a document with an unsupported version', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    await writeFile(identity, JSON.stringify({ version: 3, org: { orgId: 'acme' }, keys: [] }), 'utf8')

    const error = await startupError(runKeys(keysCommand(['list', '--identity', identity]), 'unused.json'))
    expect(error.diagnostic.stage).toBe('identity')
    expect(error.diagnostic.received).toBe('unsupported version')
    expect(error.diagnostic.path).toBe(identity)
  })

  it('refuses an unparseable document and quotes the parse error', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    await writeFile(identity, '{ not json', 'utf8')

    const error = await startupError(runKeys(keysCommand(['list', '--identity', identity]), 'unused.json'))
    expect(error.diagnostic.stage).toBe('identity')
    expect(error.diagnostic.received).toMatch(/JSON|Unexpected|Expected/i)
  })
})

describe('the cache command', () => {
  it('reports a clean template as clean with exit zero', async () => {
    const directory = await workspace()
    const prompt = join(directory, 'prompt.txt')
    await writeFile(prompt, 'You are a helpful assistant.\n', 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['lint', prompt, '--json']))).toBe(0)
    expect(output.json()).toEqual({ file: prompt, clean: true, findings: [] })
  })

  it('reports every volatile span with its position and exits 1', async () => {
    const directory = await workspace()
    const prompt = join(directory, 'prompt.txt')
    await writeFile(prompt, 'system at 2026-11-13T10:00:00Z\n', 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['lint', prompt, '--json']))).toBe(1)
    const report = output.json() as {
      file: string
      clean: boolean
      findings: Array<{ kind: string; text: string; line: number; column: number; start: number; end: number }>
    }
    expect(report.clean).toBe(false)
    expect(report.findings.map(finding => finding.kind)).toContain('timestamp')
    expect(report.findings[0]).toMatchObject({ line: 1, text: '2026-11-13T10:00:00Z' })
    expect(report.findings[0]!.column).toBeGreaterThan(1)
    expect(report.findings[0]!.end - report.findings[0]!.start).toBe('2026-11-13T10:00:00Z'.length)
  })

  it('renders the finding location on the human path', async () => {
    const directory = await workspace()
    const prompt = join(directory, 'prompt.txt')
    await writeFile(prompt, 'system at 2026-11-13T10:00:00Z\n', 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['lint', prompt]))).toBe(1)
    expect(output.logs[0]).toMatch(/^1:\d+ timestamp "2026-11-13T10:00:00Z" — /)
  })

  it('accepts the file as a positional or as --file', () => {
    expect(parseArgs(['cache', 'lint', 'prompt.txt'])).toMatchObject({ kind: 'cache', sub: 'lint', file: 'prompt.txt' })
    expect(parseArgs(['cache', 'lint', '--file', 'prompt.txt'])).toMatchObject({ kind: 'cache', sub: 'lint', file: 'prompt.txt' })
    expect(parseArgs(['cache', 'lint', '--json', 'prompt.txt'])).toMatchObject({ kind: 'cache', sub: 'lint', file: 'prompt.txt', json: true })
  })

  it('names an unreadable prompt file and the next command', async () => {
    const directory = await workspace()
    const error = await startupError(runCache(cacheCommand(['lint', join(directory, 'absent.txt')])))
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.received).toContain('absent.txt')
    expect(error.diagnostic.next).toContain('pass - for stdin')
  })

  it('prices a worthwhile prefix from the registry rate card', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, REGISTRY_WITH_CACHE_PRICES, 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['advisor', '--model', 'priced', '--registry', registry,
      '--prefix-tokens', '10000', '--calls', '5', '--json']))).toBe(0)
    const answer = output.json() as {
      model: string
      prefixTokens: number
      calls: number
      readMultiplier: number
      writeMultiplier: number
      worthwhile: boolean
      savingsMicros: number
      breakEven: { reads: number; exact: number } | null
    }
    expect(answer).toMatchObject({ model: 'priced', prefixTokens: 10000, calls: 5, readMultiplier: 0.1, writeMultiplier: 1.25, worthwhile: true })
    expect(answer.savingsMicros).toBeGreaterThan(0)
    expect(answer.breakEven!.reads).toBeGreaterThanOrEqual(1)
  })

  it('renders the same advisor answer for a human', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, REGISTRY_WITH_CACHE_PRICES, 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['advisor', '--model', 'priced', '--registry', registry]))).toBe(0)
    expect(output.logs[0]).toBe('model            priced')
    expect(output.logs[1]).toBe('prefix tokens    10000')
    expect(output.logs[2]).toBe('calls            5')
    expect(output.logs.join('\n')).toContain('break-even')
    expect(output.logs.join('\n')).toContain('saving           $')
  })

  it('reports that one call loses money instead of claiming a saving', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, REGISTRY_WITH_CACHE_PRICES, 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['advisor', '--model', 'priced', '--registry', registry,
      '--prefix-tokens', '10000', '--calls', '1']))).toBe(0)
    expect(output.logs.join('\n')).toContain('(caching loses money at this call count)')
  })

  it('says caching cannot pay off when reads cost as much as input', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, REGISTRY_WITH_CACHE_AT_INPUT_RATE, 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['advisor', '--model', 'flat', '--registry', registry]))).toBe(0)
    expect(output.logs.join('\n')).toContain('caching cannot pay off: the rate card prices cache reads at or above the input rate')
  })

  it('requires a model for the advisor', async () => {
    const error = await startupError(runCache(cacheCommand(['advisor'])))
    expect(error.diagnostic.expected).toContain('cache advisor --model')
  })

  it('names a model the registry does not declare', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, REGISTRY_WITH_CACHE_PRICES, 'utf8')

    const error = await startupError(runCache(cacheCommand(['advisor', '--model', 'nope', '--registry', registry])))
    expect(error.diagnostic.cause).toContain('no model "nope"')
    expect(error.diagnostic.received).toBe('nope')
  })

  it('refuses a model whose input price is zero', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: zero',
      '    capabilities:',
      '      - chat',
      '    priceSource: registry',
      '    pricing:',
      '      inputPer1k: 0',
      '      outputPer1k: 0.01',
      '    targets:',
      '      - provider: mock',
      '        weight: 1',
      '',
    ].join('\n'), 'utf8')

    const error = await startupError(runCache(cacheCommand(['advisor', '--model', 'zero', '--registry', registry])))
    expect(error.diagnostic.cause).toContain('no input price')
  })

  it('resolves the registry beside the deployment config when none is given', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9008 } }), 'utf8')
    await writeFile(join(directory, 'registry.yaml'), REGISTRY_WITH_CACHE_PRICES, 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['advisor', '--model', 'priced', '--config', config, '--json']))).toBe(0)
    expect(output.json()).toMatchObject({ model: 'priced', worthwhile: true })
  })

  it('refuses an unpriced model rather than guessing multipliers', async () => {
    const directory = await workspace()
    const error = await startupError(runCache(cacheCommand(['advisor', '--model', 'mock-chat',
      '--registry', join(directory, 'absent.yaml')])))
    expect(error.diagnostic.cause).toContain('no input price')
    expect(error.diagnostic.next).toContain('registry.yaml')
  })

  it('requires a namespace for purge', async () => {
    const error = await startupError(runCache(cacheCommand(['purge'])))
    expect(error.diagnostic.expected).toContain('purge --namespace')
  })

  it('refuses a purge that names no URL for a memory or Redis L1 store', async () => {
    for (const store of ['memory', 'redis'] as const) {
      const directory = await workspace()
      const config = join(directory, 'gateway.config.yaml')
      await writeFile(config, sixKey({
        deploymentConfig: { cache: { l1: { store } } },
      }), 'utf8')

      const error = await startupError(runCache(cacheCommand(['purge', '--namespace', 'acme', '--config', config])))
      expect(error.diagnostic.received).toBe(store)
      expect(error.diagnostic.cause).toContain('shared (Redis) L1 store')
    }
  })

  it('treats an absent cache section as a memory store', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { dataDir: join(directory, 'data') } }), 'utf8')

    const error = await startupError(runCache(cacheCommand(['purge', '--namespace', 'acme', '--config', config])))
    expect(error.diagnostic.received).toBe('memory')
    expect(error.diagnostic.resolvedConfig).toBe(config)
  })

  it('clears a Redis namespace and records the erasure in the ledger', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    const dataDir = join(directory, 'data')
    await writeFile(config, sixKey({
      bootstrap: { dataDir, state: { redis: { url: 'redis://127.0.0.1:6379' } } },
      deploymentConfig: { cache: { l1: { store: 'redis' } } },
    }), 'utf8')
    redisState.namespaces.set('acme', ['a', 'b'])

    const output = capture()
    expect(await runCache(cacheCommand(['purge', '--namespace', 'acme', '--actor', 'ops@example.com',
      '--config', config, '--json']))).toBe(0)
    expect(output.json()).toMatchObject({ type: 'cache.purge', namespace: 'acme', removed: 2, actor: 'ops@example.com', store: 'redis' })

    expect(redisState.urls).toEqual(['redis://127.0.0.1:6379'])
    expect(redisState.deletedKeys).toEqual(['aifudogs:cache:entry:a', 'aifudogs:cache:entry:b', 'aifudogs:cache:ns:acme'])
    expect(redisState.disconnects).toBe(1)

    const lines = (await readFile(join(dataDir, 'cache-purge.jsonl'), 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ namespace: 'acme', removed: 2, actor: 'ops@example.com' })
  })

  it('pluralizes a single removed entry on the human path', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    const dataDir = join(directory, 'data')
    await writeFile(config, sixKey({
      bootstrap: { dataDir, state: { redis: { url: 'redis://127.0.0.1:6379' } } },
      deploymentConfig: { cache: { l1: { store: 'redis' } } },
    }), 'utf8')
    redisState.namespaces.set('solo', ['only'])

    const output = capture()
    expect(await runCache(cacheCommand(['purge', '--namespace', 'solo', '--actor', 'ops@example.com', '--config', config]))).toBe(0)
    expect(output.logs[0]).toBe('purged 1 entry from namespace solo')
    expect(output.logs[1]).toContain('(actor: ops@example.com)')
  })

  it('falls back to AIFUDOGS_OPERATOR for the purge actor', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({
      bootstrap: {
        dataDir: join(directory, 'data'),
        state: { redis: { url: 'redis://127.0.0.1:6379' } },
      },
      deploymentConfig: { cache: { l1: { store: 'redis' } } },
    }), 'utf8')
    vi.stubEnv('AIFUDOGS_OPERATOR', 'ops@env')

    const output = capture()
    expect(await runCache(cacheCommand(['purge', '--namespace', 'empty', '--config', config, '--json']))).toBe(0)
    expect(output.json()).toMatchObject({ namespace: 'empty', removed: 0, actor: 'ops@env' })
  })
})

describe('the registry command', () => {
  it('requires a provider for discover', async () => {
    const error = await runRegistry(registryCommand(['discover']), 'gateway.config.yaml').catch(caught => caught)
    expect(error).toBeInstanceOf(UsageError)
    expect((error as Error).message).toContain('--provider <id> is required')
  })

  it('requires --from for generate', async () => {
    await expect(runRegistry(registryCommand(['generate', '--provider', 'mock']), 'gateway.config.yaml'))
      .rejects.toThrow(/--from <file> is required/)
  })

  it('names a provider the registry does not declare', async () => {
    const directory = await workspace()
    const error = await startupError(runRegistry(registryCommand(['discover', '--provider', 'nope']),
      join(directory, 'gateway.config.yaml')))
    expect(error.diagnostic.cause).toContain('no provider "nope"')
    expect(error.diagnostic.received).toBe('mock')
  })

  it('refuses to rewrite a registry file that does not exist', async () => {
    const directory = await workspace()
    await expect(runRegistry(registryCommand(['group', '--write']), join(directory, 'gateway.config.yaml')))
      .rejects.toThrow(/no .*registry\.yaml to rewrite/)
  })

  it('validates the built-in registry as JSON and as a human report', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9006 } }), 'utf8')

    const asJson = capture()
    expect(await runRegistry(registryCommand(['validate', '--json']), config)).toBe(0)
    expect(asJson.json()).toMatchObject({ ok: true, found: false, models: 1, problems: [] })
    vi.restoreAllMocks()

    const human = capture()
    expect(await runRegistry(registryCommand(['validate']), config)).toBe(0)
    expect(human.logs.join('\n')).toContain('found         no (the built-in mock registry)')
    expect(human.logs.join('\n')).toContain('virtualModels 0')
    expect(human.logs.at(-1)).toContain('the registry would install')
  })

  it('turns an unparseable registry into a failing validation, not a crash', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9007 } }), 'utf8')
    await writeFile(join(directory, 'registry.yaml'), 'models: [unclosed\n', 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['validate']), config)).toBe(1)
    const report = output.logs.join('\n')
    expect(report).toContain('✗')
    expect(report).toContain('config:')
    expect(report).toContain('next:')
  })
})
