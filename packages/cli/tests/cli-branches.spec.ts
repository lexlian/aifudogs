// SPDX-License-Identifier: Apache-2.0
/**
 * Targeted branch coverage for the four CLI modules the ratchet still flags:
 * `doctor.ts`, `org.ts`, `main.ts` and `control.ts`.
 *
 * Every test drives a public seam (`runDoctor`/`*Check`, `runOrg`, `main`,
 * `openConsole`, `printAdminTokenHint`) and asserts an observable result: a
 * status, a rendered line, an exit code, an injected-call argument or a thrown
 * error. No server is opened — the two listeners and the browser launcher are
 * injected through module mocks, and Redis is replaced by a recording fake.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump } from 'js-yaml'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { canonicalJson, createHmacSigner } from '@aifudogs/gateway-plugin'
import { compilePolicyBundle, DEFAULT_ROLES } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import { pluginPlanCheck, runDoctor, stateCheck } from '../src/doctor.ts'
import { OrgRequestError, runOrg } from '../src/org.ts'
import { openConsole, printAdminTokenHint } from '../src/control.ts'
import { runControlAuditPrune } from '../src/audit-prune.ts'
import { runControlUpgradeRegistry } from '../src/upgrade-registry.ts'
import { main } from '../src/main.ts'

/** The fake Redis the doctor's state probe reaches for. */
const redisState = vi.hoisted(() => ({
  behavior: 'ok' as 'ok' | 'connect-fail' | 'ping-string' | 'load-fail',
  urls: [] as string[],
  options: [] as Array<{ retryStrategy?: (attempt: number) => number | null }>,
  disconnects: 0,
}))

vi.mock('ioredis', () => {
  class FakeRedis {
    readonly options: { retryStrategy?: (attempt: number) => number | null }

    constructor(url: string, options: { retryStrategy?: (attempt: number) => number | null }) {
      redisState.urls.push(url)
      redisState.options.push(options)
      this.options = options
    }

    async connect(): Promise<void> {
      if (redisState.behavior === 'connect-fail') throw new Error('connect boom')
    }

    async ping(): Promise<string> {
      if (redisState.behavior === 'ping-string') throw 'ping exploded'
      return 'PONG'
    }

    disconnect(): void {
      redisState.disconnects += 1
    }
  }
  return {
    get Redis() {
      if (redisState.behavior === 'load-fail') throw new Error('ioredis is not installed')
      return FakeRedis
    },
  }
})

/** The data-plane listener, captured instead of started. */
const serveState = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }))
vi.mock('../src/serve.ts', () => ({
  runServe: async (options: Record<string, unknown>) => { serveState.calls.push(options) },
}))

/** The budgets runner: the mode decides which error path `main` must render. */
const budgetState = vi.hoisted(() => ({
  mode: 'ok' as 'ok' | 'error' | 'startup' | 'string',
  calls: [] as Array<{ command: unknown; options: unknown }>,
}))
vi.mock('../src/budgets.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../src/budgets.ts')>()
  return {
    ...original,
    runBudgets: async (command: unknown, options: unknown) => {
      budgetState.calls.push({ command, options })
      if (budgetState.mode === 'error') throw new Error('budget exploded')
      if (budgetState.mode === 'string') throw 'budget string failure'
      if (budgetState.mode === 'startup') {
        const { StartupError: SE } = await import('../src/diagnostics.ts')
        throw new SE({ stage: 'budget', cause: 'budget misconfigured', next: 'aifudogs budgets show' })
      }
      return 0
    },
  }
})

/** The control-plane listener, captured instead of started. */
const controlState = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }))
vi.mock('../src/control.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../src/control.ts')>()
  return {
    ...original,
    runControlServe: async (options: Record<string, unknown>) => { controlState.calls.push(options) },
  }
})

/** The three control subcommands that would otherwise open a database. */
const subState = vi.hoisted(() => ({
  reconcile: [] as unknown[],
  audit: [] as unknown[],
  upgrade: [] as unknown[],
}))
vi.mock('../src/reconcile.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/reconcile.ts')>()),
  runControlReconcile: vi.fn(async (...args: unknown[]) => { subState.reconcile.push(args); return 3 }),
}))
vi.mock('../src/audit-prune.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/audit-prune.ts')>()),
  runControlAuditPrune: vi.fn(async (...args: unknown[]) => { subState.audit.push(args); return 0 }),
}))
vi.mock('../src/upgrade-registry.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/upgrade-registry.ts')>()),
  runControlUpgradeRegistry: vi.fn(async (...args: unknown[]) => { subState.upgrade.push(args); return 0 }),
}))

/**
 * The two audit families are exercised end to end in `tests/integration`; here
 * they are captured so the entry point's routing, not the evidence work, is the
 * property under test.
 */
const auditState = vi.hoisted(() => ({
  exportPack: [] as unknown[],
  run: [] as unknown[],
}))
vi.mock('../src/audit-export-pack.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/audit-export-pack.ts')>()),
  runAuditExportPack: async (command: unknown) => { auditState.exportPack.push(command); return 0 },
}))
vi.mock('../src/audit-verify.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/audit-verify.ts')>()),
  runAuditCommand: async (command: unknown) => { auditState.run.push(command); return 1 },
}))

/** The browser launcher: headless in every case. */
const openState = vi.hoisted(() => ({
  urls: [] as string[],
  opened: false,
  message: 'no desktop',
}))
vi.mock('../src/open.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/open.ts')>()),
  openBrowser: async (url: string) => {
    openState.urls.push(url)
    return { opened: openState.opened, ...(openState.message === undefined ? {} : { message: openState.message }) }
  },
}))

const directories: string[] = []
let previousExitCode: number | string | undefined

beforeAll(async () => { await initI18n('en') })

beforeEach(() => {
  vi.clearAllMocks()
  previousExitCode = process.exitCode
  redisState.behavior = 'ok'
  redisState.urls.length = 0
  redisState.options.length = 0
  redisState.disconnects = 0
  budgetState.mode = 'ok'
  budgetState.calls.length = 0
  serveState.calls.length = 0
  controlState.calls.length = 0
  subState.reconcile.length = 0
  subState.audit.length = 0
  subState.upgrade.length = 0
  auditState.exportPack.length = 0
  auditState.run.length = 0
  openState.urls.length = 0
  openState.opened = false
  openState.message = 'no desktop'
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  process.exitCode = previousExitCode
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-cli-branches-'))
  directories.push(directory)
  return directory
}

/** Capture stdout/stderr and parse the combined stdout as JSON. */
function capture(): { logs: string[]; errors: string[]; json: () => unknown } {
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

async function runMain(argv: readonly string[]): Promise<number | string | undefined> {
  process.exitCode = undefined
  await main(argv)
  return process.exitCode
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** A fetch that routes by URL suffix and records every URL it saw. */
function router(
  handlers: ReadonlyArray<{ match: (url: string) => boolean; reply: () => Response | Promise<Response> }>,
): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = []
  const doFetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    const handler = handlers.find(entry => entry.match(url))
    if (handler === undefined) throw new Error(`unexpected URL: ${url}`)
    return handler.reply()
  }) as typeof fetch
  return { fetch: doFetch, urls }
}

function modelList(): Record<string, unknown> {
  return { data: [{ id: 'served-model' }] }
}

function policyDocument(): PolicyDocument {
  return {
    roles: Object.values(DEFAULT_ROLES).map(role => ({
      name: role.name, actions: role.actions, resources: role.resources,
    })),
    grants: [],
    denies: [],
    abac: [],
  }
}

// ---------------------------------------------------------------------------
// doctor.ts
// ---------------------------------------------------------------------------

describe('doctor.ts — upstream resolution branches', () => {
  it('reads a provider map and falls back to config.upstream when no target has an endpoint', async () => {
    const directory = await workspace()
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', '')
    const { fetch, urls } = router([
      { match: url => url.endsWith('/admin/api/status'), reply: () => jsonResponse({}, 404) },
      { match: url => url.includes('/models'), reply: () => jsonResponse(modelList()) },
    ])
    vi.stubGlobal('fetch', fetch)

    const providers = new Map<string, ModelProvider>([
      ['p', { id: 'p', protocol: 'openai', baseUrl: 'http://map-provider.test/v1' }],
    ])
    const models: ModelDescriptor[] = [{ id: 'no-targets', capabilities: ['chat'] }]
    const config: CliConfig = {
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      upstream: { baseUrl: 'http://fallback.test/v1' },
    }

    const report = await runDoctor(config, join(directory, 'gateway.config.yaml'), models, providers)
    expect(report.checks.find(check => check.name === 'upstream')).toMatchObject({ status: 'ok' })
    expect(urls.some(url => url.startsWith('http://fallback.test/v1'))).toBe(true)
    expect(urls.some(url => url.startsWith('http://map-provider.test/v1'))).toBe(false)
  })

  it('sends no authorization header for a provider with a base URL but no credential reference', async () => {
    const directory = await workspace()
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', '')
    const { fetch, urls } = router([
      { match: url => url.endsWith('/admin/api/status'), reply: () => jsonResponse({}, 404) },
      { match: url => url.includes('/models'), reply: () => jsonResponse(modelList()) },
    ])
    vi.stubGlobal('fetch', fetch)

    const provider: ModelProvider = { id: 'local', protocol: 'openai', baseUrl: 'http://local.test/v1' }
    const model: ModelDescriptor = { id: 'm', capabilities: ['chat'], targets: [{ provider: 'local' }] }
    const config: CliConfig = { dataDir: directory, ledger: join(directory, 'usage.jsonl') }

    const report = await runDoctor(config, join(directory, 'gateway.config.yaml'), [model], [provider])
    expect(report.checks.find(check => check.name === 'upstream')).toMatchObject({ status: 'ok' })
    expect(urls.some(url => url.startsWith('http://local.test/v1'))).toBe(true)
  })

  it('skips a target whose provider is unknown or has an empty base URL', async () => {
    const directory = await workspace()
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', '')
    const { fetch, urls } = router([
      { match: url => url.endsWith('/admin/api/status'), reply: () => jsonResponse({}, 404) },
      { match: url => url.includes('/models'), reply: () => jsonResponse(modelList()) },
    ])
    vi.stubGlobal('fetch', fetch)

    const empty: ModelProvider = { id: 'empty', protocol: 'openai', baseUrl: '' }
    const model: ModelDescriptor = {
      id: 'm',
      capabilities: ['chat'],
      targets: [{ provider: 'not-in-the-map' }, { provider: 'empty' }],
    }
    const config: CliConfig = {
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      upstream: { baseUrl: 'http://fallback.test/v1' },
    }

    const report = await runDoctor(config, join(directory, 'gateway.config.yaml'), [model], [empty])
    expect(report.checks.find(check => check.name === 'upstream')).toMatchObject({ status: 'ok' })
    expect(urls.some(url => url.startsWith('http://fallback.test/v1'))).toBe(true)
  })

  it('reports a failed upstream probe with a non-Error cause', async () => {
    const directory = await workspace()
    vi.stubGlobal('fetch', router([
      { match: url => url.endsWith('/admin/api/status'), reply: () => jsonResponse({}, 404) },
      { match: () => true, reply: async () => { throw 'upstream offline' } },
    ]).fetch)

    const provider: ModelProvider = { id: 'p', protocol: 'openai', baseUrl: 'http://broken.test/v1' }
    const model: ModelDescriptor = { id: 'm', capabilities: ['chat'], targets: [{ provider: 'p' }] }
    const config: CliConfig = { dataDir: directory, ledger: join(directory, 'usage.jsonl') }

    const report = await runDoctor(config, join(directory, 'gateway.config.yaml'), [model], [provider])
    const upstream = report.checks.find(check => check.name === 'upstream')!
    expect(upstream.status).toBe('fail')
    expect(upstream.detail).toContain('upstream offline')
  })
})

describe('doctor.ts — state probe branches', () => {
  it('fails a redis section whose URL is missing', async () => {
    const check = await stateCheck({ state: { redis: {} } as CliConfig['state'] } as CliConfig)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('state.redis.url')
  })

  it('connects to a configured redis and exercises the retry strategy', async () => {
    const check = await stateCheck({ state: { redis: { url: 'redis://127.0.0.1:6379' } } } as CliConfig)
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('redis://127.0.0.1:6379')
    expect(redisState.urls).toEqual(['redis://127.0.0.1:6379'])
    const retry = redisState.options.at(-1)!.retryStrategy!
    expect(retry(1)).toBe(200)
    expect(retry(3)).toBeNull()
  })

  it('fails and disconnects when the redis connection throws', async () => {
    redisState.behavior = 'connect-fail'
    const check = await stateCheck({ state: { redis: { url: 'redis://down.test' } } } as CliConfig)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('connect boom')
    expect(redisState.disconnects).toBe(1)
  })

  it('renders a non-Error ping failure as text', async () => {
    redisState.behavior = 'ping-string'
    const check = await stateCheck({ state: { redis: { url: 'redis://odd.test' } } } as CliConfig)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('ping exploded')
  })

  it('fails when the redis driver cannot be imported', async () => {
    redisState.behavior = 'load-fail'
    const check = await stateCheck({ state: { redis: { url: 'redis://nodriver.test' } } } as CliConfig)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('needs the ioredis package')
  })
})

describe('doctor.ts — plugin plan probe branches', () => {
  it('sends the configured console key and accepts an empty plan', async () => {
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', 'console-secret')
    let authorization: string | null = null
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get('authorization')
      return jsonResponse({ plugins: { plan: [] } })
    }) as typeof fetch)

    const check = await pluginPlanCheck({ host: '127.0.0.1', port: 8080 })
    expect(check.status).toBe('ok')
    expect(authorization).toBe('Bearer console-secret')
    expect(check.detail).toContain('0')
  })

  it('warns with the text of a non-Error fetch failure', async () => {
    vi.stubGlobal('fetch', (async () => { throw 'socket gone' }) as unknown as typeof fetch)
    const check = await pluginPlanCheck({})
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('socket gone')
  })

  it('warns when the status route reports no plan', async () => {
    vi.stubGlobal('fetch', (async () => jsonResponse({ plugins: {} })) as typeof fetch)
    const check = await pluginPlanCheck({})
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('no plan')
  })

  it('accepts a plan entry with no phases and reports zero handlers', async () => {
    vi.stubGlobal('fetch', (async () => jsonResponse({
      plugins: { plan: [{ name: 'passive' }] },
    })) as typeof fetch)
    const check = await pluginPlanCheck({})
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('0 phase handler(s)')
  })

  it('names an anonymous plugin and an empty phase in a fail', async () => {
    vi.stubGlobal('fetch', (async () => jsonResponse({
      plugins: { plan: [{ phases: [{ phase: 42 }] }] },
    })) as typeof fetch)
    const check = await pluginPlanCheck({})
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('a plugin')
    expect(check.detail).toContain('(empty)')
  })
})

describe('doctor.ts — ledger probe branch', () => {
  it('fails when the ledger directory cannot be created', async () => {
    const directory = await workspace()
    const blocker = join(directory, 'a-regular-file')
    await writeFile(blocker, 'not a directory\n')
    const config: CliConfig = {
      dataDir: directory,
      ledger: join(blocker, 'usage.jsonl'),
    }
    const report = await runDoctor(config, join(directory, 'gateway.config.yaml'), [], new Map())
    expect(report.ok).toBe(false)
    const ledger = report.checks.find(check => check.name === 'ledger')!
    expect(ledger.status).toBe('fail')
    expect(ledger.detail).toContain(blocker)
  })
})

// ---------------------------------------------------------------------------
// org.ts
// ---------------------------------------------------------------------------

const ORG_URL = 'http://127.0.0.1:9080'

/** A fetch that records requests and answers with a fixed body. */
function orgFetch(body: unknown = {}, status = 200): {
  fetch: typeof fetch
  calls: Array<{ url: string; method: string; body?: string; authorization?: string; contentType?: string }>
} {
  const calls: Array<{ url: string; method: string; body?: string; authorization?: string; contentType?: string }> = []
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      authorization: headers.authorization,
      contentType: headers['content-type'],
    })
    return status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { fetch: doFetch, calls }
}

function out(): { write: (line: string) => void; writeJson: (value: unknown) => void; lines: string[]; json: unknown[] } {
  const lines: string[] = []
  const json: unknown[] = []
  return { write: line => lines.push(line), writeJson: value => json.push(value), lines, json }
}

describe('org.ts — kind rendering and validation branches', () => {
  it('renders a root singleton kind and a child kind differently', async () => {
    const { fetch } = orgFetch([
      { kind: 'org', segment: 'org', allowedParents: [], rank: 0, singletonPerParent: true },
      { kind: 'team', segment: 'team', allowedParents: ['org'], rank: 5, singletonPerParent: false },
    ])
    const sink = out()
    expect(await runOrg({ sub: 'kinds', action: 'list', json: false }, { url: ORG_URL, fetch, ...sink })).toBe(0)
    expect(sink.lines[0]).toBe('org            org          root  (one per parent)')
    expect(sink.lines[1]).toBe('team           team         org')
  })

  it('refuses a kind add that is missing --kind', async () => {
    await expect(runOrg(
      { sub: 'kinds', action: 'add', json: false, segment: 'team' },
      { url: ORG_URL, fetch: orgFetch().fetch, ...out() },
    )).rejects.toThrow(/--kind and --segment/)
  })

  it('refuses a kind add that is missing --segment', async () => {
    await expect(runOrg(
      { sub: 'kinds', action: 'add', json: false, unitKind: 'team' },
      { url: ORG_URL, fetch: orgFetch().fetch, ...out() },
    )).rejects.toThrow(/--kind and --segment/)
  })

  it('defaults parents and rank when a kind is added without them', async () => {
    const { fetch, calls } = orgFetch({ kind: 'team' })
    await runOrg({ sub: 'kinds', action: 'add', json: false, unitKind: 'team', segment: 'team' },
      { url: ORG_URL, fetch, ...out() })
    expect(JSON.parse(calls[0]!.body!)).toEqual({ kind: 'team', segment: 'team', allowedParents: [], rank: 99 })
  })

  it('sends singletonPerParent only for a singleton kind', async () => {
    const { fetch, calls } = orgFetch({ kind: 'team' })
    await runOrg({ sub: 'kinds', action: 'add', json: false, unitKind: 'team', segment: 'team', singleton: true },
      { url: ORG_URL, fetch, ...out() })
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ singletonPerParent: true })
  })

  it('writes a created kind as JSON or as one human line', async () => {
    const asJson = out()
    await runOrg({ sub: 'kinds', action: 'add', json: true, unitKind: 'team', segment: 'team' },
      { url: ORG_URL, fetch: orgFetch({ kind: 'team' }).fetch, ...asJson })
    expect(asJson.json[0]).toEqual({ kind: 'team' })

    const human = out()
    await runOrg({ sub: 'kinds', action: 'add', json: false, unitKind: 'team', segment: 'team' },
      { url: ORG_URL, fetch: orgFetch({ kind: 'team' }).fetch, ...human })
    expect(human.lines).toEqual(['defined the kind team (segment team)'])
  })

  it('refuses to delete a kind without naming it', async () => {
    await expect(runOrg({ sub: 'kinds', action: 'remove', json: false },
      { url: ORG_URL, fetch: orgFetch().fetch, ...out() })).rejects.toThrow(/which kind\? pass --kind/)
  })

  it('writes a deleted kind as JSON or as one human line', async () => {
    const asJson = out()
    await runOrg({ sub: 'kinds', action: 'remove', json: true, unitKind: 'team' },
      { url: ORG_URL, fetch: orgFetch({}).fetch, ...asJson })
    expect(asJson.json[0]).toEqual({ deleted: 'team' })

    const human = out()
    await runOrg({ sub: 'kinds', action: 'remove', json: false, unitKind: 'team' },
      { url: ORG_URL, fetch: orgFetch({}).fetch, ...human })
    expect(human.lines).toEqual(['deleted the kind team'])
  })
})

describe('org.ts — unit and transport branches', () => {
  it('renders a unit list for a human', async () => {
    const sink = out()
    await runOrg({ sub: 'units', action: 'list', json: false },
      { url: ORG_URL, fetch: orgFetch([{ id: 'u', kind: 'team', path: 'acme/team' }]).fetch, ...sink })
    expect(sink.lines).toEqual(['team           acme/team'])
  })

  it('uses the global fetch and the default renderers when none are injected', async () => {
    let listed = false
    vi.stubGlobal('fetch', (async () => {
      listed = true
      return jsonResponse([{ id: 'u', kind: 'team', path: 'acme/team' }])
    }) as typeof fetch)
    const output = capture()
    expect(await runOrg({ sub: 'units', action: 'list', json: false }, { url: ORG_URL })).toBe(0)
    expect(listed).toBe(true)
    expect(output.logs).toEqual(['team           acme/team'])
    vi.restoreAllMocks()

    vi.stubGlobal('fetch', (async () => jsonResponse([{ id: 'u' }])) as typeof fetch)
    const asJson = capture()
    expect(await runOrg({ sub: 'units', action: 'list', json: true }, { url: ORG_URL })).toBe(0)
    expect(asJson.json()).toEqual([{ id: 'u' }])
  })

  it('sends an explicit id when creating a unit', async () => {
    const { fetch, calls } = orgFetch({ id: 'explicit', path: 'acme/team' })
    await runOrg({
      sub: 'units', action: 'add', json: false, parentId: 'acme', unitKind: 'team', name: 'Team', id: 'explicit',
    }, { url: ORG_URL, fetch, ...out() })
    expect(JSON.parse(calls[0]!.body!)).toEqual({ parentId: 'acme', kind: 'team', name: 'Team', id: 'explicit' })
  })

  it('writes a created unit as JSON', async () => {
    const sink = out()
    await runOrg({
      sub: 'units', action: 'add', json: true, parentId: 'acme', unitKind: 'team', name: 'Team',
    }, { url: ORG_URL, fetch: orgFetch({ id: 'u', path: 'acme/team' }).fetch, ...sink })
    expect(sink.json[0]).toEqual({ id: 'u', path: 'acme/team' })
  })

  it('refuses a rename without a name', async () => {
    await expect(runOrg({ sub: 'units', action: 'rename', json: false, id: 'u' },
      { url: ORG_URL, fetch: orgFetch().fetch, ...out() })).rejects.toThrow(/--name/)
  })

  it('writes a renamed unit as JSON', async () => {
    const sink = out()
    await runOrg({ sub: 'units', action: 'rename', json: true, id: 'u', name: 'Renamed' },
      { url: ORG_URL, fetch: orgFetch({ id: 'u' }).fetch, ...sink })
    expect(sink.json[0]).toEqual({ id: 'u' })
  })

  it('writes a removal as JSON', async () => {
    const sink = out()
    await runOrg({ sub: 'units', action: 'remove', json: true, id: 'u' },
      { url: ORG_URL, fetch: orgFetch({ outcome: 'deactivated' }).fetch, ...sink })
    expect(sink.json[0]).toEqual({ outcome: 'deactivated' })
  })

  it('reports a plain deletion and a 204 removal as deleted', async () => {
    const archived = out()
    await runOrg({ sub: 'units', action: 'remove', json: false, id: 'u' },
      { url: ORG_URL, fetch: orgFetch({ outcome: 'archived' }).fetch, ...archived })
    expect(archived.lines).toEqual(['deleted u'])

    const empty = out()
    await runOrg({ sub: 'units', action: 'remove', json: false, id: 'u' },
      { url: ORG_URL, fetch: orgFetch(undefined, 204).fetch, ...empty })
    expect(empty.lines).toEqual(['deleted u'])
  })

  it('keeps the HTTP status when the error body has no message', async () => {
    await expect(runOrg({ sub: 'units', action: 'list', json: false },
      { url: ORG_URL, fetch: orgFetch({ error: { code: 'DENIED' } }, 403).fetch, ...out() }))
      .rejects.toMatchObject({ status: 403, message: 'HTTP 403' })
  })

  it('keeps the HTTP status when the error body is not JSON', async () => {
    const doFetch = (async () => new Response('not json', { status: 502 })) as typeof fetch
    await expect(runOrg({ sub: 'units', action: 'list', json: false },
      { url: ORG_URL, fetch: doFetch, ...out() })).rejects.toBeInstanceOf(OrgRequestError)
    await expect(runOrg({ sub: 'units', action: 'list', json: false },
      { url: ORG_URL, fetch: doFetch, ...out() })).rejects.toMatchObject({ status: 502, message: 'HTTP 502' })
  })

  it('omits the bearer header for an empty token and normalizes a trailing slash', async () => {
    const { fetch, calls } = orgFetch([])
    await runOrg({ sub: 'units', action: 'list', json: true },
      { url: `${ORG_URL}/`, token: '', fetch, ...out() })
    expect(calls[0]!.url).toBe(`${ORG_URL}/admin/api/admin/org/units`)
    expect(calls[0]!.authorization).toBeUndefined()
    expect(calls[0]!.contentType).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// main.ts
// ---------------------------------------------------------------------------

async function configFile(document: {
  bootstrap?: Record<string, unknown>
  deploymentConfig?: Record<string, unknown>
  accessPolicy?: Record<string, unknown>
  budget?: Record<string, unknown>
}): Promise<string> {
  const directory = await workspace()
  const path = join(directory, 'gateway.config.yaml')
  // The loader accepts only the strict six-key schema; the sections a test
  // does not name are still written as empty mappings so the shape is whole.
  await writeFile(path, dump({
    bootstrap: { instanceId: 'test-gateway', ...document.bootstrap },
    deploymentConfig: document.deploymentConfig ?? {},
    ...(document.accessPolicy === undefined ? {} : { accessPolicy: document.accessPolicy }),
    ...(document.budget === undefined ? {} : { budget: document.budget }),
    modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: { authority: 'report' },
  }, { noRefs: true }), 'utf8')
  return path
}

describe('main.ts — dispatch branches', () => {
  it('renders a failing doctor report for a human with exit 1', async () => {
    const directory = await workspace()
    const config = await configFile({ bootstrap: { dataDir: directory } })
    vi.stubGlobal('fetch', (async () => jsonResponse({
      plugins: { plan: [{ name: 'rogue', phases: [{ phase: 'bogus' }] }] },
    })) as typeof fetch)

    const output = capture()
    expect(await runMain(['doctor', '--config', config])).toBe(1)
    expect(output.logs.join('\n')).toContain('✗')
    expect(output.logs.at(-1)).toBe('doctor: failed')
  })

  it('exits 0 when every unreachable live check is only a warning', async () => {
    // the black-box run saw `doctor` exit 0 with the gateway stopped and
    // read that as "no liveness signal". The owner decision keeps `warn` at
    // exit 0 — an absent/unreachable optional surface is not a failed check —
    // and moves the liveness gate to `--strict` (asserted next).
    const directory = await workspace()
    const config = await configFile({ bootstrap: { dataDir: directory } })
    vi.stubGlobal('fetch', (async () => { throw new Error('fetch failed') }) as typeof fetch)

    const output = capture()
    expect(await runMain(['doctor', '--config', config])).toBe(0)
    expect(output.logs.join('\n')).toContain('the data plane did not report its plan: fetch failed')
    expect(output.logs.at(-1)).toBe('doctor: ok')
  })

  it('exits 1 under --strict when the only defect is a warning, and reports ok:false', async () => {
    const directory = await workspace()
    const config = await configFile({ bootstrap: { dataDir: directory } })
    vi.stubGlobal('fetch', (async () => { throw new Error('fetch failed') }) as typeof fetch)

    const human = capture()
    expect(await runMain(['doctor', '--config', config, '--strict'])).toBe(1)
    expect(human.logs.at(-1)).toBe('doctor: failed')

    const json = capture()
    expect(await runMain(['doctor', '--config', config, '--strict', '--json'])).toBe(1)
    const report = json.json() as { ok: boolean; checks: Array<{ status: string }> }
    expect(report.ok).toBe(false)
    expect(report.checks.some(check => check.status === 'warn')).toBe(true)
    expect(report.checks.some(check => check.status === 'fail')).toBe(false)
  })

  it('dispatches budgets with connection overrides and JSON error output', async () => {
    const config = await configFile({
      bootstrap: { dataDir: 'budget-data' },
      budget: { enabled: true },
    })
    const output = capture()
    expect(await runMain(['budgets', 'show', '--config', config, '--url', 'http://c.test:1', '--token', 'tok', '--json'])).toBe(0)
    expect(budgetState.calls[0]!.options).toMatchObject({ url: 'http://c.test:1', token: 'tok' })
    // The retired HMAC secret is not passed to the command any more.
    expect('secret' in budgetState.calls[0]!.options).toBe(false)
    expect('cachePath' in budgetState.calls[0]!.options).toBe(false)
    expect(output.logs).toHaveLength(0)
  })

  it('dispatches budgets with no overrides and the config defaults', async () => {
    const config = await configFile({ budget: { enabled: true } })
    expect(await runMain(['budgets', 'show', '--config', config])).toBe(0)
    const options = budgetState.calls[0]!.options as Record<string, unknown>
    expect(options.url).toBe('http://127.0.0.1:9080')
    expect('token' in options).toBe(false)
  })

  it('reports a plain budgets failure for a human and for JSON', async () => {
    const config = await configFile({ budget: { enabled: true } })
    budgetState.mode = 'error'
    const human = capture()
    expect(await runMain(['budgets', 'show', '--config', config])).toBe(1)
    expect(human.errors[0]).toBe('aifudogs: budgets: budget exploded')

    budgetState.mode = 'error'
    const asJson = capture()
    expect(await runMain(['budgets', 'show', '--config', config, '--json'])).toBe(1)
    expect(asJson.json()).toEqual({ ok: false, error: 'budget exploded' })
  })

  it('reports a non-Error budgets failure with String(error)', async () => {
    const config = await configFile({ budget: { enabled: true } })
    budgetState.mode = 'string'
    const output = capture()
    expect(await runMain(['budgets', 'show', '--config', config])).toBe(1)
    expect(output.errors[0]).toBe('aifudogs: budgets: budget string failure')
  })

  it('rethrows a budgets StartupError to the entry point diagnostic', async () => {
    const config = await configFile({ budget: { enabled: true } })
    budgetState.mode = 'startup'
    const output = capture()
    expect(await runMain(['budgets', 'show', '--config', config, '--json'])).toBe(1)
    expect(output.logs).toHaveLength(0)
    expect(output.errors.join('\n')).toContain('budget')
    expect(output.errors.join('\n')).toContain('next:')
  })

  it('dispatches org with a token and reports its failure', async () => {
    const output = capture()
    expect(await runMain(['org', 'units', '--url', 'http://org.test:9', '--token', 'tok'])).toBe(1)
    expect(output.errors[0]).toContain('the control plane refused the request')
  })

  it('dispatches org without a token', async () => {
    const calls: Array<{ url: string; authorization?: string }> = []
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization') ?? undefined,
      })
      return jsonResponse({ error: { message: 'token required' } }, 403)
    }) as typeof fetch)
    const output = capture()
    expect(await runMain(['org', 'units', '--url', 'http://org.test:9'])).toBe(1)
    expect(calls).toEqual([{
      url: 'http://org.test:9/admin/api/admin/org/units',
      authorization: undefined,
    }])
    expect(output.errors).toHaveLength(1)
    expect(output.errors[0]).toContain('the control plane refused the request:')
    expect(output.errors[0]).toContain('token required')
    expect(output.logs.join('\n')).not.toContain('token required')
  })

  it('dispatches the cache command', async () => {
    const directory = await workspace()
    const prompt = join(directory, 'prompt.txt')
    await writeFile(prompt, 'You are a helpful assistant.\n', 'utf8')
    const output = capture()
    expect(await runMain(['cache', 'lint', prompt, '--json'])).toBe(0)
    expect(output.json()).toMatchObject({ file: prompt, clean: true })
  })

  it('passes serve the registry and the only flag', async () => {
    const config = await configFile({ bootstrap: { port: 9005 } })
    const registry = join(await workspace(), 'registry.yaml')
    const output = capture()
    expect(await runMain(['serve', '--config', config, '--registry', registry, '--only', 'data-plane'])).toBe(0)
    expect(output.logs).toHaveLength(0)
    expect(serveState.calls[0]).toMatchObject({ registryPath: registry, only: 'data-plane' })
  })

  it('does not open the console for admin --no-open', async () => {
    const config = await configFile({ bootstrap: { port: 8123 } })
    expect(await runMain(['admin', '--config', config, '--no-open'])).toBe(0)
    expect('open' in serveState.calls[0]!).toBe(false)
  })

  it('dispatches control audit-prune and upgrade-registry-bundle', async () => {
    const config = await configFile({ bootstrap: { port: 9080 } })
    const before = '2026-11-17T04:00:00.000Z'
    expect(await runMain(['control', 'audit-prune', '--config', config, '--before', before])).toBe(0)
    expect(vi.mocked(runControlAuditPrune)).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'control', sub: 'audit-prune', before, config }),
      expect.objectContaining({ port: 9080 }),
    )

    expect(await runMain(['control', 'upgrade-registry-bundle', '--config', config])).toBe(0)
    expect(vi.mocked(runControlUpgradeRegistry)).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'control', sub: 'upgrade-registry-bundle', config }),
      expect.objectContaining({ port: 9080 }),
      config,
    )
  })

  it('passes control serve every listener override', async () => {
    const config = await configFile({ bootstrap: { port: 9080 } })
    const registry = join(await workspace(), 'registry.yaml')
    expect(await runMain(['control', 'serve', '--config', config, '--registry', registry,
      '--host', '127.0.0.1', '--port', '9099', '--org', 'acme', '--admin', 'ops'])).toBe(0)
    expect(controlState.calls[0]).toMatchObject({
      registryPath: registry, host: '127.0.0.1', port: 9099, org: 'acme', admin: 'ops',
    })
  })

  it('refuses budgets when the config enables no budget source', async () => {
    const config = await configFile({})
    const output = capture()
    expect(await runMain(['budgets', 'show', '--config', config, '--json'])).toBe(1)
    expect(output.logs).toHaveLength(0)
    expect(output.errors.join('\n')).toContain('budgets are not enabled')
    expect(budgetState.calls).toHaveLength(0)
  })

  it('routes config dump --provenance through the bundle runner, not the plain dump', async () => {
    const directory = await workspace()
    const config = await configFile({ bootstrap: { dataDir: directory } })
    // The channel probe is best effort; a 501 is a reachable plane with nothing
    // to report, so the dump still renders the file-sourced document.
    vi.stubGlobal('fetch', (async () => jsonResponse({}, 501)) as typeof fetch)

    const output = capture()
    expect(await runMain(['config', 'dump', '--provenance', '--json', '--config', config])).toBe(0)
    const document = output.json() as { bootstrap: { instanceId: { value: string; source: string } } }
    expect(document.bootstrap.instanceId).toEqual({ value: 'test-gateway', source: 'file' })
  })

  it('routes audit export-pack to the pack producer and verify/status to the verifier', async () => {
    const out = join(await workspace(), 'evidence-pack')
    expect(await runMain(['audit', 'export-pack', '--out', out, '--unsigned', '--json'])).toBe(0)
    expect(auditState.exportPack).toEqual([
      expect.objectContaining({ kind: 'audit', sub: 'export-pack', out, unsigned: true, json: true }),
    ])
    expect(auditState.run).toHaveLength(0)

    expect(await runMain(['audit', 'verify', out, '--json'])).toBe(1)
    expect(auditState.run.at(-1)).toMatchObject({ kind: 'audit', sub: 'verify', path: out })

    expect(await runMain(['audit', 'status', '--json'])).toBe(1)
    expect(auditState.run.at(-1)).toMatchObject({ kind: 'audit', sub: 'status' })
    expect(auditState.exportPack).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// control.ts — pure helpers (no listener)
// ---------------------------------------------------------------------------

describe('control.ts — helper branches', () => {
  it('warns in the log when a browser cannot be opened', async () => {
    const output = capture()
    await openConsole('http://127.0.0.1:9080/console', 'tok')
    expect(output.logs[0]).toContain('http://127.0.0.1:9080/console')
    expect(output.logs.at(-1)).toContain('no desktop')
    expect(openState.urls).toHaveLength(1)
    expect(openState.urls[0]).toContain('token=tok')
  })

  it('stays quiet when the browser accepted the URL', async () => {
    openState.opened = true
    openState.message = undefined
    const output = capture()
    await openConsole('http://127.0.0.1:9080/console', undefined)
    expect(output.logs).toEqual(['aifudogs: opening the console at http://127.0.0.1:9080/console'])
    expect(output.logs.join('\n')).not.toContain('could not open the browser')
    expect(output.logs.join('\n')).not.toContain('token=')
    expect(openState.urls).toEqual(['http://127.0.0.1:9080/console'])
    expect(openState.urls[0]).not.toContain('token=')
  })

  it('prints the generated token once or names the configured source', async () => {
    const generated = capture()
    printAdminTokenHint({ generatedAdminToken: 'generated-token' })
    expect(generated.logs.join('\n')).toContain('generated-token')
    expect(generated.logs.join('\n')).toContain('shown once')
    vi.restoreAllMocks()

    const configured = capture()
    printAdminTokenHint({})
    expect(configured.logs).toEqual([
      '  admin token  configured (controlPlane.adminToken or AIFUDOGS_CONTROL_ADMIN_KEY); the console signs in with it, or paste it at /console',
    ])
    expect(configured.logs.join('\n')).not.toContain('shown once')
    expect(configured.logs.join('\n')).not.toContain('generated-token')
  })
})
