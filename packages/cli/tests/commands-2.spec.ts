// SPDX-License-Identifier: Apache-2.0
/**
 * Round two of the CLI coverage work: the reconciliation
 * job, the registry command's rendering paths, and the argument-parser
 * residuals.
 *
 * The properties are the ones an operator's cron entry and monitoring depend
 * on: `reconcile`'s exit code is the alert (0 reconciled, 3 drift/hold, 2
 * usage), a hold is sticky until a named human clears it, a registry command
 * prints the same object for a human that it emits as JSON, and every
 * `--flag=value` form parses like `--flag value`.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump } from 'js-yaml'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ensureOrgTreePath } from '@aifudogs/gateway-identity'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import { StartupError } from '../src/diagnostics.ts'
import { controlDatabasePath, runControlReconcile } from '../src/reconcile.ts'
import type { ReconcileCommand } from '../src/reconcile.ts'
import { loadConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { runRegistry } from '../src/commands/registry.ts'
import { runKeys } from '../src/keys.ts'
import { runCache } from '../src/commands/cache.ts'
import { main } from '../src/main.ts'

/**
 * The data plane is not started here; the one test that needs it only wants a
 * failure that is not an `Error`, so the entry point's last branch is proved.
 */
vi.mock('../src/serve.ts', () => ({
  runServe: async () => {
    throw 'socket exploded'
  },
}))

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []
let previousExitCode: number | string | undefined

beforeEach(() => {
  previousExitCode = process.exitCode
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  process.exitCode = previousExitCode
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-commands2-'))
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

/** Capture what a command writes to the console. */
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

function reconcileCommand(argv: readonly string[]): ReconcileCommand {
  const command = parseArgs(['control', 'reconcile', ...argv])
  if (command.kind !== 'control' || command.sub !== 'reconcile') throw new Error('not a reconcile command')
  return command
}

function registryCommand(argv: readonly string[]): Extract<Command, { kind: 'registry' }> {
  const command = parseArgs(['registry', ...argv])
  if (command.kind !== 'registry') throw new Error('not a registry command')
  return command
}

function keysCommand(argv: readonly string[]): Extract<Command, { kind: 'keys' }> {
  const command = parseArgs(['keys', ...argv])
  if (command.kind !== 'keys') throw new Error('not a keys command')
  return command
}

function cacheCommand(argv: readonly string[]): Extract<Command, { kind: 'cache' }> {
  const command = parseArgs(['cache', ...argv])
  if (command.kind !== 'cache') throw new Error('not a cache command')
  return command
}

/** A deployment with a control-plane database inside the temp directory. */
async function deployment(): Promise<{ directory: string; configPath: string; config: CliConfig }> {
  const directory = await workspace()
  const configPath = join(directory, 'gateway.config.yaml')
  await writeFile(configPath, sixKey({
    bootstrap: {
      dataDir: directory,
      controlPlane: { database: join(directory, 'control.sqlite') },
    },
    accessPolicy: { org: 'acme' },
  }), 'utf8')
  return { directory, configPath, config: loadConfig(configPath).config }
}

/** One usage row, priced unless `costMicros` is omitted. */
interface SeedRow {
  readonly requestId?: string
  readonly costMicros?: number
  readonly skuId?: string
}

/** Seed usage rows the reconciler reads back. */
async function seed(config: CliConfig, rows: readonly SeedRow[]): Promise<void> {
  const database = new SqliteDatabase(controlDatabasePath(config))
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  await store.upsertUsage({ orgId: 'acme' }, rows.map((row, index) => ({
    requestId: row.requestId ?? `req-${index}`,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    estimated: false,
    outcome: 'completed' as const,
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-10-05T10:00:00.000Z',
    completedAt: '2026-10-05T10:00:01.000Z',
    durationMs: 10,
    skuId: row.skuId ?? 'mock:mock-chat:-:-:text',
    ...(row.costMicros === undefined ? {} : { costMicros: row.costMicros }),
  })))
  await database.close()
}

/** Write an invoice document and return its path. */
async function invoiceFile(directory: string, document: unknown, name = 'invoice.json'): Promise<string> {
  const path = join(directory, name)
  await writeFile(path, JSON.stringify(document), 'utf8')
  return path
}

/** The exit code and the JSON a reconcile wrote to stdout. */
interface ReconcileOutcome {
  readonly code: number
  readonly written: string[]
}

async function runReconcile(config: CliConfig, argv: readonly string[]): Promise<ReconcileOutcome> {
  const written: string[] = []
  // Every JSON branch writes through printJson/console.log. Delegate to
  // whatever console.log is already installed (the human-path capture() spy)
  // instead of nesting a second vi.spyOn, which would hide that capture.
  const previous = console.log
  console.log = ((...args: unknown[]) => {
    written.push(`${args.map(String).join(' ')}\n`)
    previous(...args)
  }) as typeof console.log
  try {
    const code = await runControlReconcile(reconcileCommand(argv), config)
    return { code, written }
  } finally {
    console.log = previous
  }
}

function jsonOf(outcome: ReconcileOutcome): Record<string, unknown> {
  return JSON.parse(outcome.written.join('')) as Record<string, unknown>
}

/** Await a run that must fail with a usage error. */
async function usageError(run: Promise<unknown>): Promise<UsageError> {
  try {
    await run
  } catch (error) {
    if (error instanceof UsageError) return error
    throw error
  }
  throw new Error('expected a UsageError')
}

/** Await a run that must fail with a startup diagnostic. */
async function startupError(run: Promise<unknown>): Promise<StartupError> {
  try {
    await run
  } catch (error) {
    if (error instanceof StartupError) return error
    throw error
  }
  throw new Error('expected a StartupError')
}

const SKU = 'mock:mock-chat:-:-:text'

describe('the reconciliation database', () => {
  it('resolves the config path, the dataDir default, and ignores a malformed section', () => {
    expect(controlDatabasePath({ dataDir: 'state', controlPlane: { database: '/tmp/x.sqlite' } }))
      .toBe('/tmp/x.sqlite')
    expect(controlDatabasePath({ dataDir: 'state' })).toBe(`${process.cwd()}/state/control.sqlite`)
    expect(controlDatabasePath({ dataDir: 'state', controlPlane: [] as never }))
      .toBe(`${process.cwd()}/state/control.sqlite`)
    expect(controlDatabasePath({})).toBe(`${process.cwd()}/data/control.sqlite`)
  })
})

describe('the reconciliation status', () => {
  it('reports open price writes and no run for an untouched organization', async () => {
    const { config } = await deployment()
    const output = capture()
    expect(await runReconcile(config, ['--status'])).toMatchObject({ code: 0 })
    expect(output.logs[0]).toBe('    price writes open')
    expect(output.logs[1]).toBe('  no reconciliation has run for this organization')
  })

  it('reports status as JSON for the requested month and for the whole organization', async () => {
    const { config } = await deployment()

    const forMonth = capture()
    const withPeriod = await runReconcile(config, ['--status', '--period', '2026-10', '--json'])
    expect(withPeriod.code).toBe(0)
    expect(jsonOf(withPeriod)).toMatchObject({ orgId: 'acme', period: '2026-10', freeze: { frozen: false }, run: null })
    // The one printer writes the same bytes through both capture seams.
    expect(JSON.parse(forMonth.logs.join('\n'))).toEqual(jsonOf(withPeriod))

    const overall = await runReconcile(config, ['--status', '--json'])
    expect(overall.code).toBe(0)
    expect(jsonOf(overall)).toMatchObject({ period: null, run: null })
  })

  it('reports the newest run for the month it was given', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 1_000 }])
    await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job', '--json'])

    const asJson = await runReconcile(config, ['--status', '--period', '2026-10', '--json'])
    expect(asJson.code).toBe(0)
    expect(jsonOf(asJson)).toMatchObject({ run: { period: '2026-10', runs: 1 } })

    const human = capture()
    await runReconcile(config, ['--status', '--period', '2026-10'])
    expect(human.logs.join('\n')).toContain('last run')
    expect(human.logs.join('\n')).toContain('2026-10')
  })

  it('renders a frozen hold whose details were never recorded', async () => {
    const { config } = await deployment()
    // The first status migrates the schema; then a hold is inserted with every
    // optional detail absent, as an older control plane would have left it.
    await runReconcile(config, ['--status', '--json'])
    const database = new SqliteDatabase(controlDatabasePath(config))
    await database.run('INSERT INTO price_freeze (org_id, frozen, updated_at) VALUES (?, ?, ?)',
      ['acme', 1, '2026-11-01T00:00:00.000Z'])
    await database.close()

    const output = capture()
    expect(await runReconcile(config, ['--status'])).toMatchObject({ code: 3 })
    expect(output.logs[0]).toContain('price writes frozen')
  })
})

describe('a reconciliation run', () => {
  it('reconciles a matching invoice and renders the report', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, { period: '2026-10', lines: [{ skuId: SKU, costMicros: 1_000 }] })

    const output = capture()
    expect(await runReconcile(config, ['--invoice', invoice, '--actor', 'job'])).toMatchObject({ code: 0 })
    const report = output.logs.join('\n')
    expect(report).toContain('reconciling 2026-10 against the invoice')
    expect(report).toContain('outcome      reconciled')
    expect(report).toContain('price writes open')
    expect(report).toContain('run          ')
  })

  it('raises a hold on drift and exits three', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, { lines: [{ skuId: SKU, costMicros: 500 }] })

    const output = capture()
    expect(await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job']))
      .toMatchObject({ code: 3 })
    const report = output.logs.join('\n')
    expect(report).toContain(`outside      ${SKU}`)
    expect(report).toContain('price writes frozen')
    expect(report).toContain('by job')

    const status = await runReconcile(config, ['--status', '--period', '2026-10', '--json'])
    expect(status.code).toBe(3)
    expect(jsonOf(status)).toMatchObject({ freeze: { frozen: true, period: '2026-10', frozenBy: 'job' } })
  })

  it('marks a month with unpriced requests as incomplete and exits three', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ skuId: SKU }])
    const invoice = await invoiceFile(directory, { lines: [] })

    const output = capture()
    expect(await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job']))
      .toMatchObject({ code: 3 })
    const report = output.logs.join('\n')
    expect(report).toContain('could not be priced')
    expect(report).toContain('outcome      incomplete')
  })

  it('takes the lines from a bare array invoice', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 1_000 }])

    const outcome = await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job', '--json'])
    expect(outcome.code).toBe(0)
    expect(jsonOf(outcome)).toMatchObject({ outcome: 'reconciled', period: '2026-10', freeze: { frozen: false } })
  })

  it('honours the threshold and timezone flags', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 1_000 }])

    const outcome = await runReconcile(config, ['--period', '2026-10', '--invoice', invoice,
      '--actor', 'job', '--threshold', '0.5%', '--timezone', 'Europe/Berlin', '--json'])
    expect(outcome.code).toBe(0)
    expect(jsonOf(outcome)).toMatchObject({ threshold: 0.005, timezone: 'Europe/Berlin' })
  })

  it('defaults the actor to the job environment', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 1_000 }])
    vi.stubEnv('AIFUDOGS_ACTOR', 'cron@env')

    await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--json'])
    const database = new SqliteDatabase(controlDatabasePath(config))
    const row = await database.get<{ actor: string }>('SELECT actor FROM invoice_reconciliation LIMIT 1')
    await database.close()
    expect(row?.actor).toBe('cron@env')
  })

  it('lets --org override the config, and defaults the org when neither names one', async () => {
    const { config } = await deployment()
    const overridden = await runReconcile(config, ['--status', '--org', 'globex', '--json'])
    expect(jsonOf(overridden)).toMatchObject({ orgId: 'globex' })

    const directory = await workspace()
    const bareConfig = join(directory, 'gateway.config.yaml')
    await writeFile(bareConfig, sixKey({ bootstrap: { dataDir: directory } }), 'utf8')
    const implicit = await runReconcile(loadConfig(bareConfig).config, ['--status', '--json'])
    expect(jsonOf(implicit)).toMatchObject({ orgId: 'default' })
  })

  it('refuses a run with no invoice, and an invoice with no month', async () => {
    const { directory, config } = await deployment()
    expect((await usageError(runReconcile(config, []))).message).toContain('needs --invoice PATH')

    const undated = await invoiceFile(directory, [])
    expect((await usageError(runReconcile(config, ['--invoice', undated]))).message).toContain('needs --period')
  })

  it('rejects every malformed invoice shape with a usage error', async () => {
    const { directory, config } = await deployment()
    const badPeriod = await invoiceFile(directory, { period: 'October', lines: [] }, 'bad-period.json')
    expect((await usageError(runReconcile(config, ['--invoice', badPeriod]))).message).toContain('YYYY-MM')

    const noLines = await invoiceFile(directory, { period: '2026-10', lines: 'nope' }, 'no-lines.json')
    expect((await usageError(runReconcile(config, ['--invoice', noLines]))).message).toContain('an invoice is an array')

    const nullDocument = await invoiceFile(directory, null, 'null.json')
    expect((await usageError(runReconcile(config, ['--invoice', nullDocument]))).message).toContain('an invoice is an array')

    const emptySku = await invoiceFile(directory, { lines: [{ skuId: '', costMicros: 1 }] }, 'empty-sku.json')
    expect((await usageError(runReconcile(config, ['--period', '2026-10', '--invoice', emptySku]))).message)
      .toContain('invoice line 1')

    const fractional = await invoiceFile(directory, { lines: [{ skuId: 'x', costMicros: 1.5 }] }, 'fractional.json')
    expect((await usageError(runReconcile(config, ['--period', '2026-10', '--invoice', fractional]))).message)
      .toContain('invoice line 1')
  })
})

describe('clearing a price hold', () => {
  it('says there is nothing to clear while prices are open', async () => {
    const { config } = await deployment()

    const asJson = await runReconcile(config, ['--accept', '--actor', 'cfo', '--json'])
    expect(asJson.code).toBe(0)
    expect(jsonOf(asJson)).toMatchObject({ accepted: false, freeze: { frozen: false } })

    const human = capture()
    await runReconcile(config, ['--accept', '--actor', 'cfo'])
    expect(human.logs[0]).toContain('nothing to clear')
  })

  it('clears a hold with the actor and records the reason', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 500 }])
    await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job'])

    const cleared = await runReconcile(config, ['--accept', '--actor', 'cfo', '--reason', 'credit note', '--json'])
    expect(cleared.code).toBe(0)
    expect(jsonOf(cleared)).toMatchObject({
      accepted: true,
      freeze: { frozen: false, clearedBy: 'cfo', clearedReason: 'credit note' },
    })

    const after = await runReconcile(config, ['--status', '--json'])
    expect(after.code).toBe(0)
    expect(jsonOf(after)).toMatchObject({ freeze: { frozen: false } })

    const human = capture()
    await runReconcile(config, ['--accept', '--actor', 'cfo'])
    expect(human.logs[0]).toContain('nothing to clear')
  })

  it('names the human who cleared the hold on the human path', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 500 }])
    await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job'])

    const output = capture()
    expect(await runReconcile(config, ['--accept', '--actor', 'cfo'])).toMatchObject({ code: 0 })
    expect(output.logs[0]).toBe('price freeze cleared by cfo')
  })

  it('requires a named actor to clear a hold', async () => {
    const { config } = await deployment()
    vi.stubEnv('AIFUDOGS_ACTOR', '')
    const error = await usageError(runReconcile(config, ['--accept']))
    expect(error.message).toContain('needs --actor')
    expect(error.next).toContain('--accept --actor')
  })

  it('falls back to AIFUDOGS_ACTOR for the clearing actor', async () => {
    const { directory, config } = await deployment()
    await seed(config, [{ costMicros: 1_000 }])
    const invoice = await invoiceFile(directory, [{ skuId: SKU, costMicros: 500 }])
    await runReconcile(config, ['--period', '2026-10', '--invoice', invoice, '--actor', 'job'])
    vi.stubEnv('AIFUDOGS_ACTOR', 'cfo@env')

    const cleared = await runReconcile(config, ['--accept', '--json'])
    expect(jsonOf(cleared)).toMatchObject({ accepted: true, freeze: { clearedBy: 'cfo@env' } })
  })
})

const DISCOVERY_REGISTRY = [
  'version: 1',
  'providers:',
  '  - id: omlx',
  '    protocol: openai',
  '    baseUrl: http://127.0.0.1:8000/v1',
  '    credentialRef: OMLX_API_KEY',
  'models:',
  '  - id: served',
  '    capabilities: [chat]',
  '    targets:',
  '      - provider: omlx',
  '',
].join('\n')

/** A discovery endpoint that serves two models, one of them with an owner. */
function discoveryFetch(): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => new Response(JSON.stringify({
    data: [{ id: 'a', owned_by: 'lab' }, { id: 'b' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', mock)
  return mock
}

describe('registry discover output', () => {
  it('prints the provider, endpoint, credential label, and every model', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    await writeFile(join(directory, 'registry.yaml'), DISCOVERY_REGISTRY, 'utf8')
    vi.stubEnv('OMLX_API_KEY', 'sk-local')
    const fetchMock = discoveryFetch()

    const output = capture()
    expect(await runRegistry(registryCommand(['discover', '--provider', 'omlx']), configPath)).toBe(0)
    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://127.0.0.1:8000/v1/models')
    expect(output.logs[0]).toBe('omlx · http://127.0.0.1:8000/v1 · credential OMLX_API_KEY · 2 model(s)')
    expect(output.logs[1]).toBe('  a  (owned_by lab)')
    expect(output.logs[2]).toBe('  b')
    expect(output.logs[3]).toContain('!')
  })

  it('emits the same report as JSON', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    await writeFile(join(directory, 'registry.yaml'), DISCOVERY_REGISTRY, 'utf8')
    vi.stubEnv('OMLX_API_KEY', 'sk-local')
    discoveryFetch()

    const output = capture()
    expect(await runRegistry(registryCommand(['discover', '--provider', 'omlx', '--json']), configPath)).toBe(0)
    const report = output.json() as { provider: string; models: Array<{ id: string }>; capabilitiesInferred: boolean }
    expect(report.provider).toBe('omlx')
    expect(report.models.map(model => model.id)).toEqual(['a', 'b'])
    expect(report.capabilitiesInferred).toBe(false)
  })

  it('honours an endpoint override for a provider the registry does not declare', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    const fetchMock = discoveryFetch()

    const output = capture()
    expect(await runRegistry(registryCommand(['discover', '--provider', 'fresh',
      '--base-url', 'http://fresh.example/v1']), configPath)).toBe(0)
    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://fresh.example/v1/models')
    expect(output.logs[0]).toBe('fresh · http://fresh.example/v1 · no credential · 2 model(s)')
  })

  it('lets an endpoint override replace the registry endpoint', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    await writeFile(join(directory, 'registry.yaml'), DISCOVERY_REGISTRY, 'utf8')
    vi.stubEnv('OMLX_API_KEY', 'sk-local')
    const fetchMock = discoveryFetch()

    await runRegistry(registryCommand(['discover', '--provider', 'omlx', '--base-url', 'http://override/v1']), configPath)
    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://override/v1/models')
  })

  it('uses the credential reference the operator names', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'gateway.config.yaml')
    await writeFile(join(directory, 'registry.yaml'), DISCOVERY_REGISTRY, 'utf8')
    vi.stubEnv('OTHER_KEY', 'sk-other')
    const fetchMock = discoveryFetch()

    await runRegistry(registryCommand(['discover', '--provider', 'omlx', '--credential-ref', 'OTHER_KEY']), configPath)
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer sk-other')
  })
})

describe('registry generate output', () => {
  /** A models.dev catalogue that resolves only the model named `a`. */
  const catalogue = {
    omlx: {
      id: 'omlx',
      models: {
        a: {
          id: 'a',
          type: 'chat',
          tool_call: false,
          reasoning: false,
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    },
  }

  it('refuses an unreadable discovery file with a structured diagnostic', async () => {
    const directory = await workspace()
    const error = await startupError(runRegistry(registryCommand(['generate', '--provider', 'omlx',
      '--from', join(directory, 'absent.json')]), join(directory, 'gateway.config.yaml')))
    expect(error.diagnostic.cause).toBe('the file could not be read')
    expect(error.diagnostic.path).toContain('absent.json')
  })

  it('refuses a catalogue that is not YAML or JSON', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.txt')
    const badCatalogue = join(directory, 'catalogue.yaml')
    await writeFile(from, 'a\n', 'utf8')
    await writeFile(badCatalogue, 'models: [\n', 'utf8')

    const error = await startupError(runRegistry(registryCommand(['generate', '--provider', 'omlx',
      '--from', from, '--catalogue', badCatalogue]), join(directory, 'gateway.config.yaml')))
    expect(error.diagnostic.cause).toBe('the catalogue is not valid YAML or JSON')
  })

  it('refuses a per-model assignment that is not ID=VALUE', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.txt')
    await writeFile(from, 'a\n', 'utf8')

    const error = await usageError(runRegistry(registryCommand(['generate', '--provider', 'omlx',
      '--from', from, '--capability', 'chat']), join(directory, 'gateway.config.yaml')))
    expect(error.message).toContain('ID=VALUE')
  })

  it('requires a provider', async () => {
    const error = await usageError(runRegistry(registryCommand(['generate']), 'gateway.config.yaml'))
    expect(error.message).toContain('--provider <id> is required')
  })

  it('prints the draft YAML when no --out is given', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.txt')
    await writeFile(from, 'a\n', 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['generate', '--provider', 'omlx', '--from', from,
      '--capabilities', 'chat']), join(directory, 'gateway.config.yaml'))).toBe(0)
    expect(output.logs[0]).toContain('- id: a')
    expect(output.logs[0]).toContain('providers:')
  })

  it('summarises an --out write and names each withheld model', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.txt')
    const cataloguePath = join(directory, 'catalogue.json')
    const out = join(directory, 'registry.draft.yaml')
    await writeFile(from, 'a\nb\n', 'utf8')
    await writeFile(cataloguePath, JSON.stringify(catalogue), 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['generate', '--provider', 'omlx', '--from', from,
      '--catalogue', cataloguePath, '--out', out]), join(directory, 'gateway.config.yaml'))).toBe(0)
    expect(output.logs[0]).toBe(`${out}: 1 model(s) emitted, 1 withheld`)
    expect(output.logs[1]).toContain('withheld b:')
  })

  it('takes the endpoint from the registry when one is declared', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.txt')
    await writeFile(from, 'a\n', 'utf8')
    await writeFile(join(directory, 'registry.yaml'), DISCOVERY_REGISTRY, 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['generate', '--provider', 'omlx', '--from', from,
      '--capabilities', 'chat', '--json']), join(directory, 'gateway.config.yaml'))).toBe(0)
    expect(output.json()).toMatchObject({ provider: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' })
  })
})

describe('registry group output', () => {
  const grouped = [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    '  - id: a',
    '    canonicalId: lab/x',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    '        model: m1',
    '  - id: b',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    '',
  ].join('\n')

  const ungrouped = [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    '  - id: a',
    '    canonicalId: lab/x',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    '  - id: b',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    '  - id: c',
    '    canonicalId: lab/x',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    '',
  ].join('\n')

  it('renders each group, its members, and the models that declare no canonical id', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, grouped, 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['group', '--registry', path]), join(directory, 'gateway.config.yaml'))).toBe(0)
    const report = output.logs.join('\n')
    expect(report).toContain('lab/x  ·  1 model(s)')
    expect(report).toContain('a  →  mock:m1')
    expect(report).toContain('— no canonicalId (declare one, D71)')
    expect(report).toContain('1 model(s) declare no canonicalId')
  })

  it('says the file is ungrouped without rewriting it', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, ungrouped, 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['group', '--registry', path]), join(directory, 'gateway.config.yaml'))).toBe(0)
    expect(output.logs.join('\n')).toContain('the file is not grouped; run with --write to rewrite it')
    expect(await readFile(path, 'utf8')).toBe(ungrouped)
  })

  it('does not offer a rewrite when the file is already grouped', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, grouped, 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['group', '--registry', path]), join(directory, 'gateway.config.yaml'))).toBe(0)
    expect(output.logs.join('\n')).not.toContain('run with --write')
    expect(await readFile(path, 'utf8')).toBe(grouped)
  })

  it('says it rewrote the file under --write', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, ungrouped, 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['group', '--registry', path, '--write']), join(directory, 'gateway.config.yaml'))).toBe(0)
    expect(output.logs.join('\n')).toContain(`rewrote ${path}`)
    const rewritten = await readFile(path, 'utf8')
    expect(rewritten.indexOf('id: c')).toBeLessThan(rewritten.indexOf('id: b'))
  })
})

describe('registry validate output', () => {
  it('names every problem, the providers, and the unresolved canonical ids', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: m',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: nowhere',
      '',
    ].join('\n'), 'utf8')

    const output = capture()
    expect(await runRegistry(registryCommand(['validate', '--registry', path]), join(directory, 'gateway.config.yaml'))).toBe(1)
    const report = output.logs.join('\n')
    expect(report).toContain('providers     1  (mock)')
    expect(report).toContain('! 1 model(s) declare no canonicalId: m')
    expect(report).toContain('✗ m:')
    expect(report).toContain('problem(s): the registry would be rejected')
  })
})

describe('the argument parser residuals', () => {
  it('accepts --flag=value exactly like --flag value', () => {
    expect(parseArgs(['serve', '--host=127.0.0.1', '--port=9000', '--config=a.yaml'])).toEqual({
      kind: 'serve', host: '127.0.0.1', port: 9000, config: 'a.yaml',
    })
    expect(parseArgs(['keys', 'list', '--identity=id.json'])).toMatchObject({ kind: 'keys', identity: 'id.json' })
    expect(parseArgs(['registry', 'generate', '--capability=a=chat,tools'])).toMatchObject({
      kind: 'registry', capability: ['a=chat,tools'],
    })
  })

  it('treats a repeatable flag at the end of argv as having no value', () => {
    expect(parseArgs(['registry', 'group', '--capability'])).toMatchObject({ capability: [] })
  })

  it('parses serve and admin with and without their optional flags', () => {
    expect(parseArgs(['serve'])).toEqual({ kind: 'serve' })
    expect(parseArgs(['admin'])).toEqual({ kind: 'admin', noOpen: false })
    expect(parseArgs(['admin', '--host', '0.0.0.0', '--port', '9100', '--config', 'x.yaml'])).toEqual({
      kind: 'admin', noOpen: false, host: '0.0.0.0', port: 9100, config: 'x.yaml',
    })
    expect(parseArgs(['serve', '--only', 'data-plane'])).toEqual({ kind: 'serve', only: 'data-plane' })
    expect(parseArgs(['admin', '--no-open', '--only=control-plane'])).toEqual({
      kind: 'admin', noOpen: true, only: 'control-plane',
    })
    expect(parseArgs(['serve', '--force-prune-bundles'])).toEqual({
      kind: 'serve', forcePruneBundles: true,
    })
    expect(parseArgs(['admin', '--force-prune-bundles'])).toEqual({
      kind: 'admin', noOpen: false, forcePruneBundles: true,
    })
  })

  it('parses an explicit registry path for serve and admin', () => {
    expect(parseArgs(['serve', '--config', 'c.yaml', '--registry', 'models/registry.yaml'])).toEqual({
      kind: 'serve', config: 'c.yaml', registry: 'models/registry.yaml',
    })
    expect(parseArgs(['admin', '--registry=models/registry.yaml'])).toEqual({
      kind: 'admin', noOpen: false, registry: 'models/registry.yaml',
    })
  })

  it('parses control serve with every optional flag', () => {
    expect(parseArgs(['control', 'serve', '--host', '127.0.0.1', '--port', '9080',
      '--config', 'c.yaml', '--registry', 'r.yaml', '--org', 'acme', '--admin', 'tok'])).toEqual({
      kind: 'control', sub: 'serve', host: '127.0.0.1', port: 9080,
      config: 'c.yaml', registry: 'r.yaml', org: 'acme', admin: 'tok',
    })
  })

  it('parses the doctor config and registry overrides and their absence', () => {
    expect(parseArgs(['doctor', '--config', 'x.yaml'])).toEqual({ kind: 'doctor', json: false, strict: false, config: 'x.yaml' })
    expect(parseArgs(['doctor', '--config', 'x.yaml', '--registry', 'r.yaml'])).toEqual({
      kind: 'doctor', json: false, strict: false, config: 'x.yaml', registry: 'r.yaml',
    })
    expect(parseArgs(['doctor'])).toEqual({ kind: 'doctor', json: false, strict: false })
    expect(parseArgs(['doctor', '--strict'])).toEqual({ kind: 'doctor', json: false, strict: true })
  })

  it('names the missing subcommand for control, config, keys, and registry', () => {
    expect(() => parseArgs(['control'])).toThrow(/got ""/)
    expect(() => parseArgs(['config'])).toThrow(/expected "check" or "dump"/)
    expect(() => parseArgs(['keys'])).toThrow(/expected list, create, update, show, rotate, revoke, migrate-entitlements/)
    expect(() => parseArgs(['registry'])).toThrow(/expected discover, generate, group, virtual-models, or validate/)
  })

  it('reads a cache file from a positional past unknown flags and refuses a bare dash', () => {
    expect(parseArgs(['cache', 'lint', '--verbose', 'prompt.txt'])).toMatchObject({ kind: 'cache', file: 'prompt.txt' })
    expect(parseArgs(['cache', 'lint', '-'])).not.toHaveProperty('file')
    expect(parseArgs(['cache', 'lint', '--file', '-'])).toMatchObject({ kind: 'cache', file: '-' })
  })

  it('names the cache subcommand it received', () => {
    // The bundle's placeholder form is `{got}`; a doubled brace rendered `{wat}`.
    expect(() => parseArgs(['cache', 'wat']))
      .toThrow(/^cache: expected lint, advisor, or purge, got "wat"$/)
  })

  it('parses the reconcile config, org, timezone, and reason flags', () => {
    expect(parseArgs(['control', 'reconcile', '--config', 'c.yaml', '--org', 'acme',
      '--timezone', 'UTC', '--reason', 'note'])).toMatchObject({
      kind: 'control', sub: 'reconcile', config: 'c.yaml', org: 'acme', timezone: 'UTC', reason: 'note',
    })
  })

  it('parses every registry option and collects repeated assignments', () => {
    expect(parseArgs(['registry', 'discover', '--base-url', 'http://x', '--credential-ref', 'K',
      '--from', 'f.json', '--catalogue', 'c.json', '--out', 'o.yaml', '--capabilities', 'chat',
      '--capability', 'a=chat', '--capability=b=chat'])).toMatchObject({
      kind: 'registry',
      baseUrl: 'http://x',
      credentialRef: 'K',
      from: 'f.json',
      catalogue: 'c.json',
      out: 'o.yaml',
      capabilities: 'chat',
      capability: ['a=chat', 'b=chat'],
    })
  })
})

describe('residual key and cache branches', () => {
  it('uses the config identity path when --identity is omitted', async () => {
    const directory = await workspace()
    const output = capture()
    expect(await runKeys(keysCommand(['list', '--json']), join(directory, 'identity.json'))).toBe(0)
    expect(output.json()).toEqual([])
  })

  it('does not duplicate a node on a repeated path (D81)', () => {
    const path = 'acme/eng/platform/gateway/api'
    const once = ensureOrgTreePath({ orgId: 'acme' }, path)
    const twice = ensureOrgTreePath(once, path)
    expect(twice.units).toHaveLength(once.units!.length)
    expect(twice.units!.filter(unit => unit.path === path)).toHaveLength(1)
  })

  it('prices the five-minute cache write when that is the only write rate', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: ttl',
      '    capabilities: [chat]',
      '    priceSource: registry',
      '    pricing:',
      '      inputPer1k: 0.0025',
      '      outputPer1k: 0.01',
      '      cacheReadPer1k: 0.00025',
      '      cacheWrite5mPer1k: 0.003125',
      '    targets:',
      '      - provider: mock',
      '        weight: 1',
      '',
    ].join('\n'), 'utf8')

    const output = capture()
    expect(await runCache(cacheCommand(['advisor', '--model', 'ttl', '--registry', registry, '--json']))).toBe(0)
    expect(output.json()).toMatchObject({ writeMultiplier: 1.25, readMultiplier: 0.1 })
  })

})

describe('the entry point residuals', () => {
  it('uses the config dataDir identity file when no --identity is given', async () => {
    const output = capture()
    expect(await main(['keys', 'list', '--json'])).toBeUndefined()
    expect(process.exitCode).toBe(0)
    expect(Array.isArray(output.json())).toBe(true)
  })

  it('names a non-Error failure instead of swallowing it', async () => {
    const directory = await workspace()
    const config = join(directory, 'gateway.config.yaml')
    await writeFile(config, sixKey({ bootstrap: { port: 9001 } }), 'utf8')

    const output = capture()
    await main(['serve', '--config', config])
    expect(process.exitCode).toBe(1)
    expect(output.errors[0]).toBe('unexpected failure: socket exploded')
  })
})
