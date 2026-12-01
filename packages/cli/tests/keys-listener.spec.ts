// SPDX-License-Identifier: Apache-2.0
/**
 * `keys` through the control-plane listener.
 *
 * The invariant under test: **the control-plane process is the only publisher
 * of the signed bundle.** A key command therefore goes through the admin API
 * whenever the plane answers, and a direct store write is only the fallback —
 * which says so, because the data plane keeps serving the last published
 * bundle either way.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { EntitlementCatalogue, PublicKeyRecord, TenantScope } from '@aifudogs/gateway-control'
import { parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import { AdminApiError } from '../src/admin-client.ts'
import { runKeys } from '../src/keys.ts'
import type { ControlKeys, KeyListener, KeysContext } from '../src/keys.ts'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(() => {
  vi.restoreAllMocks()
})

type KeysCommand = Extract<Command, { kind: 'keys' }>

const scope: TenantScope = { orgId: 'acme' }

const CATALOGUE: EntitlementCatalogue = {
  groups: [{ id: 'v_chat', models: [{ model: 'gpt-4o' }] }],
  models: [{ id: 'gpt-4o', targets: [{ provider: 'azure-us' }], capabilities: ['chat'] }],
}

/** One stored key, in the public shape both writers return. */
function record(overrides: Partial<PublicKeyRecord> = {}): PublicKeyRecord {
  return {
    id: 'k_abc123',
    name: 'ci',
    orgId: 'acme',
    disabled: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    models: [],
    virtualModels: ['v_chat'],
    operations: ['chat:complete'],
    budgetTags: [],
    ...overrides,
  } as PublicKeyRecord
}

/** Parse a real command line, so the flags under test are the shipped ones. */
function command(...argv: string[]): KeysCommand {
  return parseArgs(['keys', ...argv]) as KeysCommand
}

/** A captured line, with the stream it went to. */
interface Line {
  readonly stream: 'out' | 'err'
  readonly text: string
}

/** Capture `console.log`/`console.error` for the duration of a call. */
function capture(): Line[] {
  const lines: Line[] = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push({ stream: 'out', text: args.map(arg => String(arg)).join(' ') })
  })
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    lines.push({ stream: 'err', text: args.map(arg => String(arg)).join(' ') })
  })
  return lines
}

/** One request the fake plane received. */
interface Received {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

/** A `Response` shaped the way the admin client reads it. */
function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

/**
 * A fake plane: a route table keyed by `METHOD /path` under the admin prefix.
 *
 * An unrouted request fails the test rather than answering, so a command that
 * calls a route it should not is a failure, not a passing stub.
 */
function plane(routes: Readonly<Record<string, () => Response>>): { fetch: typeof fetch; calls: Received[] } {
  const calls: Received[] = []
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = new URL(String(input))
    const path = url.pathname.replace('/admin/api/admin', '')
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, path, body })
    const route = routes[`${method} ${path}`]
    if (route === undefined) throw new Error(`the plane received an unrouted request: ${method} ${path}`)
    return route()
  }) as unknown as typeof fetch
  return { fetch: fake, calls }
}

/** The store the fallback path uses; every call is recorded. */
function store(overrides: Partial<Record<keyof ControlKeys['keys'], unknown>> = {}): {
  control: ControlKeys
  used: string[]
} {
  const used: string[] = []
  const track = <T>(name: string, value: () => T): (() => Promise<T>) => async () => {
    used.push(name)
    return value()
  }
  const keys = {
    list: track('list', () => [record()]),
    issue: track('issue', () => ({ record: record(), plaintext: 'sk-gw-live-k_abc123.secret' })),
    update: track('update', () => record()),
    rotate: track('rotate', () => ({ record: record(), plaintext: 'sk-gw-live-k_abc123.rotated' })),
    revoke: track('revoke', () => record({ disabled: true })),
    ...overrides,
  } as unknown as ControlKeys['keys']
  return { control: { keys, audit: {} as ControlKeys['audit'], catalogue: CATALOGUE, scope }, used }
}

/** A listener pointed at the fake plane. */
function listenerOf(fetchImpl: typeof fetch, overrides: Partial<KeyListener> = {}): KeyListener {
  return { url: 'http://127.0.0.1:9080', token: 'admin-token', fetch: fetchImpl, ...overrides }
}

const mode = (): Response => respond(200, { strictVersionMode: false, deployEnv: 'dev' })

describe('keys through the listener', () => {
  it('lists from the plane and shows each key publication state', async () => {
    const { fetch, calls } = plane({
      'GET /bundle/mode': mode,
      'GET /keys': () => respond(200, [{ ...record(), state: 'active' }]),
    })
    const lines = capture()
    const { control, used } = store()

    expect(await runKeys(command('list'), { identityFile: '/tmp/id.json', control, listener: listenerOf(fetch) })).toBe(0)
    // The store is never opened when the plane answers.
    expect(used).toEqual([])
    expect(calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET /bundle/mode', 'GET /keys'])
    expect(lines[0]!.stream).toBe('out')
    expect(lines[0]!.text).toContain('active')
    expect(lines[0]!.text).toContain('k_abc123')
  })

  it('keeps `state` out of the --json document, which has its own schema', async () => {
    const { fetch } = plane({
      'GET /bundle/mode': mode,
      'GET /keys': () => respond(200, [{ ...record(), state: 'drafted' }]),
    })
    const lines = capture()
    const { control } = store()

    await runKeys(command('list', '--json'), { identityFile: '/tmp/id.json', control, listener: listenerOf(fetch) })
    const document = JSON.parse(lines[0]!.text) as readonly Record<string, unknown>[]
    expect(document).toHaveLength(1)
    expect(document[0]).not.toHaveProperty('state')
  })

  it('creates through the plane and reports the published version', async () => {
    const { fetch, calls } = plane({
      'GET /bundle/mode': mode,
      'POST /keys': () => respond(201, { record: record(), plaintext: 'sk-gw-live-k_abc123.secret' }),
      'GET /bundle/versions': () => respond(200, [{ version: 7, state: 'active' }]),
    })
    const lines = capture()
    const { control, used } = store()

    expect(await runKeys(
      command('create', '--name', 'ci', '--virtual-model', 'v_chat', '--operations', 'chat:complete'),
      { identityFile: '/tmp/id.json', control, listener: listenerOf(fetch) },
    )).toBe(0)

    expect(used).toEqual([])
    const posted = calls.find(call => call.path === '/keys')
    expect(posted?.method).toBe('POST')
    expect(posted?.body).toMatchObject({ name: 'ci', virtualModels: ['v_chat'], operations: ['chat:complete'] })
    expect(lines.map(line => line.text).join('\n')).toContain('published: active bundle v7')
  })

  it('reports a staged draft with the command that activates it', async () => {
    const { fetch } = plane({
      'GET /bundle/mode': () => respond(200, { strictVersionMode: true, deployEnv: 'prod' }),
      'POST /keys': () => respond(201, { record: record(), plaintext: 'sk-gw-live-k_abc123.secret' }),
      'GET /bundle/versions': () => respond(200, [{ version: 9, state: 'draft' }]),
    })
    const lines = capture()
    const { control } = store()

    await runKeys(command('create', '--name', 'ci'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch),
    })
    const text = lines.map(line => line.text).join('\n')
    expect(text).toContain('draft bundle v9')
    expect(text).toContain('config activate --version 9')
  })

  it('sends the publication line to stderr under --json', async () => {
    const { fetch } = plane({
      'GET /bundle/mode': () => respond(200, { strictVersionMode: true, deployEnv: 'prod' }),
      'POST /keys': () => respond(201, { record: record(), plaintext: 'sk-gw-live-k_abc123.secret' }),
      'GET /bundle/versions': () => respond(200, [{ version: 9, state: 'draft' }]),
    })
    const lines = capture()
    const { control } = store()

    await runKeys(command('create', '--name', 'ci', '--json'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch),
    })
    const out = lines.filter(line => line.stream === 'out')
    const err = lines.filter(line => line.stream === 'err')
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0]!.text)).toMatchObject({ id: 'k_abc123' })
    expect(err.map(line => line.text).join('\n')).toContain('draft bundle v9')
    expect(err.map(line => line.text).join('\n')).toContain('config activate --version 9')
  })

  it('turns a refused input into a usage error, not an internal failure', async () => {
    const { fetch } = plane({
      'GET /bundle/mode': mode,
      'POST /keys': () => respond(400, { error: { code: 'invalid_request', message: 'unknown model "gpt-4o"' } }),
    })
    const { control, used } = store()

    await expect(runKeys(
      command('create', '--name', 'ci', '--model', 'azure-us/gpt-4o'),
      { identityFile: '/tmp/id.json', control, listener: listenerOf(fetch) },
    )).rejects.toThrow(UsageError)
    // A refusal is not a reason to write the store behind the plane's back.
    expect(used).toEqual([])
  })

  it('reports an authentication refusal instead of falling back to the store', async () => {
    const unauthorised = (): Response => respond(401, { error: { code: 'unauthenticated', message: 'a bearer token is required' } })
    const { fetch } = plane({ 'GET /bundle/mode': unauthorised, 'GET /keys': unauthorised })
    const { control, used } = store()

    await expect(runKeys(command('list'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch),
    })).rejects.toBeInstanceOf(AdminApiError)
    expect(used).toEqual([])
  })

  it('writes the store and says so when nothing is listening', async () => {
    const fetch = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    const lines = capture()
    const { control, used } = store()

    expect(await runKeys(command('create', '--name', 'ci'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch),
    })).toBe(0)
    expect(used).toEqual(['issue'])
    const text = lines.map(line => line.text).join('\n')
    expect(text).toContain('not published')
    expect(text).toContain('aifudogs config publish')
  })

  it('treats a plane without the bundle API as absent', async () => {
    const { fetch } = plane({ 'GET /bundle/mode': () => respond(404, { error: { code: 'not_found' } }) })
    const lines = capture()
    const { control, used } = store()

    expect(await runKeys(command('revoke', '--id', 'k_abc123'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch),
    })).toBe(0)
    expect(used).toEqual(['revoke'])
    expect(lines.map(line => line.text).join('\n')).toContain('not published')
  })

  it('`--offline` writes the store without probing the plane', async () => {
    const fetch = vi.fn()
    const lines = capture()
    const { control, used } = store()

    expect(await runKeys(command('rotate', '--id', 'k_abc123', '--offline'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch as unknown as typeof fetch),
    })).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
    expect(used).toEqual(['rotate'])
    expect(lines.map(line => line.text).join('\n')).toContain('offline')
  })

  it('keeps a `--json` document parseable by sending the note to stderr', async () => {
    const fetch = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    const lines = capture()
    const { control } = store()

    await runKeys(command('create', '--name', 'ci', '--json'), {
      identityFile: '/tmp/id.json',
      control,
      listener: listenerOf(fetch),
    })
    const out = lines.filter(line => line.stream === 'out').map(line => line.text)
    expect(out).toHaveLength(1)
    expect(() => JSON.parse(out[0]!)).not.toThrow()
    expect(lines.some(line => line.stream === 'err' && line.text.includes('not published'))).toBe(true)
  })

  it('refuses the contradictory connection flags at parse time', () => {
    expect(() => command('list', '--offline', '--url', 'http://127.0.0.1:9080')).toThrow(UsageError)
    expect(() => command('list', '--identity', 'id.json', '--offline')).toThrow(UsageError)
    expect(() => command('list', '--identity', 'id.json', '--token', 't')).toThrow(UsageError)
  })
})

describe('keys without a listener', () => {
  it('stays quiet and uses the store when the caller names no plane', async () => {
    const lines = capture()
    const { control, used } = store()
    const context: KeysContext = { identityFile: '/tmp/id.json', control }

    expect(await runKeys(command('create', '--name', 'ci'), context)).toBe(0)
    expect(used).toEqual(['issue'])
    expect(lines.some(line => line.text.includes('not published'))).toBe(false)
  })
})
