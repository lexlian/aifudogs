// SPDX-License-Identifier: Apache-2.0
/** The `config` bundle CLI: parser, --key rejection, runner errors and path helpers. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { CliConfig } from '../src/config.ts'
import { CONFIG_BUNDLE_SUBS, parseArgs, UsageError } from '../src/args.ts'
import type { ConfigBundleSub } from '../src/args.ts'
import {
  BundleApiError,
  diffDocuments,
  getAtPath,
  parseScalarValue,
  probeBundleChannel,
  readManagedDocument,
  runConfigBundle,
  setAtPath,
  unsetAtPath,
  withProvenance,
} from '../src/config-bundle.ts'
import type { ConfigBundleCommand, RunConfigBundleOptions } from '../src/config-bundle.ts'

beforeAll(async () => { await initI18n('en') })

/** Build a parsed command without going through the full parser. */
function command(sub: ConfigBundleSub, extra: Partial<ConfigBundleCommand> = {}): ConfigBundleCommand {
  return { kind: 'configBundle', sub, json: true, yes: true, ...extra } as ConfigBundleCommand
}

/** A captured `--json` emission. */
interface Emission {
  readonly value: unknown
}

/** Build runner options with an injectable fetch and JSON sink. */
function options(emitted: Emission[], overrides: Partial<RunConfigBundleOptions> = {}): RunConfigBundleOptions {
  return {
    url: 'http://127.0.0.1:9080',
    org: 'default',
    config: {} as CliConfig,
    configPath: '/tmp/gateway.config.yaml',
    found: true,
    writeJson: (value) => { emitted.push({ value }) },
    ...overrides,
  }
}

/** A minimal fetch Response for the injected transport. */
function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

/** Pull the structured error out of an emission. */
function errorOf(emitted: Emission[]): { stage: string; cause: string; received?: string } {
  const value = emitted.at(-1)?.value as { ok: boolean; error: { stage: string; cause: string; received?: string } }
  expect(value.ok).toBe(false)
  return value.error
}

describe('config bundle parser', () => {
  it('keeps check/dump byte-identical and routes provenance to the bundle runner', () => {
    expect(parseArgs(['config', 'dump'])).toEqual({ kind: 'config', sub: 'dump', json: false, yaml: false })
    expect(parseArgs(['config', 'check'])).toEqual({ kind: 'config', sub: 'check', json: false, yaml: false })
    expect(parseArgs(['config', 'dump', '--provenance', '--json'])).toEqual({
      kind: 'configBundle', sub: 'dump', json: true, yes: false,
    })
  })

  it('parses the import form with --from and the numeric options', () => {
    expect(parseArgs(['config', 'import', '--file', 'managed.yaml', '--from', '3', '--json'])).toEqual({
      kind: 'configBundle', sub: 'import', json: true, yes: false, file: 'managed.yaml', from: 3,
    })
  })

  it('parses activate with its CAS, reason, approver and confirmation flags', () => {
    expect(parseArgs([
      'config', 'activate', '--version', '7', '--expected-active', '6',
      '--reason', 'rotate policy', '--approver', 'alice', '--yes', '--json',
    ])).toEqual({
      kind: 'configBundle', sub: 'activate', json: true, yes: true,
      version: 7, expectedActive: 6, reason: 'rotate policy', approver: 'alice',
    })
  })

  it('parses rollback with --force and keeps it off activate', () => {
    expect(parseArgs([
      'config', 'rollback', '--to', '3', '--reason', 'revert', '--force', '--yes', '--json',
    ])).toEqual({
      kind: 'configBundle', sub: 'rollback', json: true, yes: true,
      to: 3, reason: 'revert', force: true,
    })
    expect(parseArgs(['config', 'activate', '--version', '3', '--reason', 'ship']))
      .not.toHaveProperty('force')
  })

  it('parses dotted paths and values as positionals for get/set/unset', () => {
    expect(parseArgs(['config', 'get', 'deploymentConfig.cache.l0.enabled'])).toMatchObject({
      kind: 'configBundle', sub: 'get', path: 'deploymentConfig.cache.l0.enabled',
    })
    expect(parseArgs(['config', 'set', 'deploymentConfig.cache.l0.enabled', 'false'])).toMatchObject({
      kind: 'configBundle', sub: 'set', path: 'deploymentConfig.cache.l0.enabled', value: 'false',
    })
    expect(parseArgs(['config', 'unset', '--path', 'deploymentConfig.cache.l0.enabled'])).toMatchObject({
      kind: 'configBundle', sub: 'unset', path: 'deploymentConfig.cache.l0.enabled',
    })
  })

  it('rejects --key on every bundle subcommand', () => {
    for (const sub of CONFIG_BUNDLE_SUBS) {
      if (sub === 'dump') continue // the plain `config dump` command is unchanged
      expect(() => parseArgs(['config', sub, '--key', 'private.pem']), sub).toThrow(UsageError)
    }
    expect(() => parseArgs(['config', 'dump', '--provenance', '--key', 'private.pem'])).toThrow(UsageError)
  })

  it('rejects an unknown bundle subcommand and a malformed number', () => {
    expect(() => parseArgs(['config', 'promote'])).toThrow(UsageError)
    expect(() => parseArgs(['config', 'activate', '--version', 'nope'])).toThrow(UsageError)
  })

  it('parses publish with its reason and confirmation flags', () => {
    expect(parseArgs(['config', 'publish', '--reason', 'ship it', '--yes', '--json'])).toEqual({
      kind: 'configBundle', sub: 'publish', json: true, yes: true, reason: 'ship it',
    })
  })
})

describe('config publish', () => {
  /** Route the injected transport: the mode read, then the publish. */
  function planeStrict(strictVersionMode: boolean | undefined, status = 200) {
    const calls: string[] = []
    const bodies: unknown[] = []
    const fetch = (async (input: unknown, init: RequestInit) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/bundle/mode')) {
        return response(status, strictVersionMode === undefined ? {} : { strictVersionMode })
      }
      bodies.push(init.body === undefined ? undefined : JSON.parse(String(init.body)))
      return response(200, { ok: true, activeVersion: 4, generation: 'gen-4' })
    }) as typeof fetch
    return { calls, bodies, fetch }
  }

  it('refuses while the plane reports strictVersionMode on, before any publish', async () => {
    const emitted: Emission[] = []
    const plane = planeStrict(true)
    const code = await runConfigBundle(
      command('publish', { reason: 'bypass' }),
      options(emitted, { config: { deployEnv: 'dev' } as CliConfig, fetch: plane.fetch }),
    )
    expect(code).toBe(1)
    expect(errorOf(emitted).cause).toContain('strictVersionMode')
    expect(plane.calls).toEqual(['http://127.0.0.1:9080/admin/api/admin/bundle/mode'])
    expect(plane.bodies).toEqual([])
  })

  it('publishes with the reason when the plane reports strict mode off', async () => {
    const emitted: Emission[] = []
    const plane = planeStrict(false)
    const code = await runConfigBundle(
      command('publish', { reason: 'ship it' }),
      options(emitted, { config: { deployEnv: 'test' } as CliConfig, fetch: plane.fetch }),
    )
    expect(code).toBe(0)
    expect(plane.calls.at(-1)).toBe('http://127.0.0.1:9080/admin/api/admin/bundle/publish')
    expect(plane.bodies).toEqual([{ reason: 'ship it' }])
    expect(emitted.at(-1)?.value).toEqual({ ok: true, activeVersion: 4, generation: 'gen-4' })
  })

  it('requires --reason outside dev even when strict mode is off', async () => {
    const emitted: Emission[] = []
    const plane = planeStrict(false)
    const code = await runConfigBundle(
      command('publish'),
      options(emitted, { config: { deployEnv: 'test' } as CliConfig, fetch: plane.fetch }),
    )
    expect(code).toBe(1)
    expect(errorOf(emitted).cause).toContain('--reason')
    expect(plane.calls).toHaveLength(1)
    expect(plane.bodies).toEqual([])
  })

  it('falls back to the config file when the plane does not serve the mode route', async () => {
    const emitted: Emission[] = []
    const plane = planeStrict(undefined, 404)
    const code = await runConfigBundle(
      command('publish'),
      options(emitted, { config: { deployEnv: 'dev' } as CliConfig, fetch: plane.fetch }),
    )
    expect(code).toBe(0)
    expect(plane.bodies).toEqual([{}])
  })
})

describe('runConfigBundle errors with an injected fetch', () => {
  it('turns 401 and 403 into staged config refusals with a next step', async () => {
    for (const status of [401, 403]) {
      const emitted: Emission[] = []
      const code = await runConfigBundle(command('history'), options(emitted, {
        fetch: (async () => response(status, { error: { code: 'unauthorized', message: 'no token' } })) as typeof fetch,
      }))
      expect(code).toBe(1)
      const error = errorOf(emitted)
      expect(error.stage).toBe('config')
      expect(error.cause).toContain('no token')
      expect(error.received).toContain(`HTTP ${String(status)}`)
    }
  })

  it('turns a 409 into a CAS diagnostic naming --expected-active', async () => {
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('activate', { version: 2, reason: 'x', expectedActive: 1 }), options(emitted, {
      fetch: (async () => response(409, { error: { code: 'version_conflict', message: 'active is 5' } })) as typeof fetch,
    }))
    expect(code).toBe(1)
    const error = errorOf(emitted) as { expected?: string }
    expect(error.stage).toBe('config')
    expect(error.received).toContain('version_conflict')
    expect(error.expected).toContain('--expected-active')
  })

  it('turns the forward-only activation refusal into a rollback hint, not a CAS hint', async () => {
    // the control plane refuses an older target with the same
    // `version_conflict` code as a stale CAS. The details decide: `active`
    // means the monotonic rule, `expectedActive` means the CAS guard.
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('activate', { version: 2, reason: 'x' }), options(emitted, {
      fetch: (async () => response(409, {
        error: {
          code: 'version_conflict',
          message: 'bundle version 2 is not newer than the active version 5',
          details: { version: 2, active: 5 },
        },
      })) as typeof fetch,
    }))
    expect(code).toBe(1)
    const error = errorOf(emitted) as { expected?: string; next?: string; cause?: string }
    expect(error.cause).toContain('activation only moves forward')
    expect(error.expected).toContain('newer than the active version 5')
    expect(error.expected).toContain('aifudogs config rollback --to 2')
    expect(error.expected).not.toContain('--expected-active')
    expect(error.next).toContain('aifudogs config rollback --to 2')
  })

  it('keeps the CAS hint when the details name an expected active version', async () => {
    const emitted: Emission[] = []
    await runConfigBundle(command('activate', { version: 4, reason: 'x', expectedActive: 3 }), options(emitted, {
      fetch: (async () => response(409, {
        error: {
          code: 'version_conflict',
          message: 'another activation moved the active version',
          details: { version: 4, expectedActive: 3 },
        },
      })) as typeof fetch,
    }))
    const error = errorOf(emitted) as { expected?: string; next?: string }
    expect(error.expected).toContain('--expected-active')
    expect(error.next).toContain('config history')
  })

  it('refuses activate without --reason before touching the network', async () => {
    const emitted: Emission[] = []
    let calls = 0
    const code = await runConfigBundle(command('activate', { version: 2 }), options(emitted, {
      fetch: (async () => { calls++; return response(200, {}) }) as typeof fetch,
    }))
    expect(code).toBe(1)
    expect(calls).toBe(0)
    expect(errorOf(emitted).cause).toContain('--reason')
  })

  it('requires --yes outside dev and --approver in two-mode', async () => {
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('activate', { version: 2, reason: 'x', yes: false }), options(emitted))
    expect(code).toBe(1)
    expect(errorOf(emitted).cause).toContain('--yes')

    const two: Emission[] = []
    const approvals = await runConfigBundle(command('activate', { version: 2, reason: 'x' }), options(two, {
      config: { controlPlane: { config: { approvals: 'two' } } } as CliConfig,
    }))
    expect(approvals).toBe(1)
    expect(errorOf(two).cause).toContain('--approver')
  })

  it('posts the expected body to the activate route and returns 0', async () => {
    const emitted: Emission[] = []
    let url = ''
    let init: RequestInit | undefined
    const code = await runConfigBundle(
      command('activate', { version: 2, reason: 'rotate', expectedActive: 1, approver: 'alice' }),
      options(emitted, {
        token: 'sk-admin',
        fetch: (async (input: unknown, request: RequestInit) => {
          url = String(input)
          init = request
          return response(200, { version: 3, activated: true })
        }) as typeof fetch,
      }),
    )
    expect(code).toBe(0)
    expect(url).toBe('http://127.0.0.1:9080/admin/api/admin/bundle/versions/2/activate')
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer sk-admin')
    expect(JSON.parse(String(init!.body))).toEqual({ reason: 'rotate', expectedActive: 1, approver: 'alice' })
    expect(emitted.at(-1)?.value).toEqual({ version: 3, activated: true })
  })

  it('posts the rollback body with --force and names the dropped credentials on refusal', async () => {
    const emitted: Emission[] = []
    let init: RequestInit | undefined
    const code = await runConfigBundle(
      command('rollback', { to: 3, reason: 'revert', force: true }),
      options(emitted, {
        fetch: (async (_input: unknown, request: RequestInit) => {
          init = request
          return response(200, { version: 10, derivedFrom: 3 })
        }) as typeof fetch,
      }),
    )
    expect(code).toBe(0)
    expect(JSON.parse(String(init!.body))).toEqual({ reason: 'revert', force: true })

    const refused: Emission[] = []
    const refusedCode = await runConfigBundle(
      command('rollback', { to: 1, reason: 'revert' }),
      options(refused, {
        fetch: (async () => response(400, {
          error: {
            code: 'keys_would_be_revoked',
            message: 'rollback to version 1 would revoke 2 active key(s) the target bundle does not carry',
            details: { version: 1, keys: [{ id: 'k2', name: 'two' }, { id: 'k3', name: 'three' }] },
          },
        })) as typeof fetch,
      }),
    )
    expect(refusedCode).toBe(1)
    const error = errorOf(refused) as {
      cause: string
      expected: string
      next: string
      details?: { keys: unknown }
    }
    expect(error.cause).toContain('two (k2)')
    expect(error.cause).toContain('three (k3)')
    expect(error.expected).toContain('--force')
    expect(error.next).toContain('aifudogs config rollback --to 1')
    expect(error.next).toContain('--force')
    expect(error.details?.keys).toEqual([{ id: 'k2', name: 'two' }, { id: 'k3', name: 'three' }])
  })

  it('refuses --force on activate before touching the network', async () => {
    const emitted: Emission[] = []
    let calls = 0
    const code = await runConfigBundle(command('activate', { version: 2, reason: 'x', force: true }), options(emitted, {
      fetch: (async () => { calls++; return response(200, {}) }) as typeof fetch,
    }))
    expect(code).toBe(1)
    expect(calls).toBe(0)
    expect(errorOf(emitted).cause).toContain('does not take --force')
  })

  it('exposes a typed API error for callers that want it', () => {
    const error = new BundleApiError(409, 'version_conflict', 'conflict')
    expect(error.status).toBe(409)
    expect(error.code).toBe('version_conflict')
  })

  it('branches on the typed refusal code, not the HTTP status', async () => {
    // A 400 that carries the bundle CAS code is still a CAS refusal.
    const cas: Emission[] = []
    await runConfigBundle(command('activate', { version: 2, reason: 'x' }), options(cas, {
      fetch: (async () => response(400, { error: { code: 'version_conflict', message: 'stale active' } })) as typeof fetch,
    }))
    expect(errorOf(cas).expected).toContain('--expected-active')

    // A 409 carrying an unrelated code is not a CAS refusal.
    const other: Emission[] = []
    await runConfigBundle(command('history'), options(other, {
      fetch: (async () => response(409, { error: { code: 'approval_required', message: 'two approvals' } })) as typeof fetch,
    }))
    const unrelated = other.at(-1)?.value as { error: { expected?: string } }
    expect(unrelated.error.expected).toBeUndefined()

    // A non-JSON 403 carries no code, so the status fallback keeps the hint.
    const bare: Emission[] = []
    await runConfigBundle(command('history'), options(bare, {
      fetch: (async () => response(403, 'not json')) as unknown as typeof fetch,
    }))
    expect(errorOf(bare).expected).toContain('admin bearer token')
  })
})

describe('managed-document helpers', () => {
  let dir: string

  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('reads a managed YAML document with the core schema', async () => {
    const file = join(dir, 'managed.yaml')
    await writeFile(file, 'created: 2026-11-23\nratio: 0.5\n')
    expect(await readManagedDocument(file)).toEqual({ created: '2026-11-23', ratio: 0.5 })
  })

  it('rejects a non-mapping managed document', async () => {
    const file = join(dir, 'managed.yaml')
    await writeFile(file, '- one\n- two\n')
    await expect(readManagedDocument(file)).rejects.toThrow(/not a YAML mapping/)
  })

  it('gets, sets and unsets section-prefixed dotted paths without mutating the source', () => {
    const source = { deploymentConfig: { cache: { l0: { enabled: true } } } }
    expect(getAtPath(source, 'deploymentConfig.cache.l0.enabled')).toBe(true)
    const next = setAtPath(source, 'deploymentConfig.cache.l0.enabled', false)
    expect(getAtPath(next, 'deploymentConfig.cache.l0.enabled')).toBe(false)
    expect(getAtPath(source, 'deploymentConfig.cache.l0.enabled')).toBe(true)
    const removed = unsetAtPath(next, 'deploymentConfig.cache.l0.enabled')
    expect(getAtPath(removed, 'deploymentConfig.cache.l0')).toEqual({})
  })

  it('rejects an unprefixed path', async () => {
    const emitted: Emission[] = []
    const file = join(dir, 'managed.yaml')
    await writeFile(file, 'cache:\n  l0:\n    enabled: true\n')
    const code = await runConfigBundle(command('set', { path: 'cache.l0.enabled', value: 'false', file }), options(emitted))
    expect(code).toBe(1)
    expect(errorOf(emitted).cause).toContain('section-prefixed')
  })

  it('rejects prototype keys at any depth', () => {
    expect(() => getAtPath({}, '__proto__.polluted')).toThrow(/prototype key/)
    expect(() => setAtPath({}, 'a.constructor.b', 1)).toThrow(/prototype key/)
    expect(() => unsetAtPath({}, 'prototype.x')).toThrow(/prototype key/)
  })

  it('parses scalars conservatively', () => {
    expect(parseScalarValue('true')).toBe(true)
    expect(parseScalarValue('false')).toBe(false)
    expect(parseScalarValue('null')).toBe(null)
    expect(parseScalarValue('42')).toBe(42)
    expect(parseScalarValue('0.5')).toBe(0.5)
    expect(parseScalarValue('[1,2]')).toEqual([1, 2])
    expect(parseScalarValue('plain text')).toBe('plain text')
  })

  it('diffs nested objects and arrays', () => {
    expect(diffDocuments({ a: 1, b: 2 }, { a: 1, c: 3 })).toEqual([
      { path: 'b', kind: 'removed', before: 2 },
      { path: 'c', kind: 'added', after: 3 },
    ])
    expect(diffDocuments({ xs: [1, 2] }, { xs: [1, 3] })).toEqual([
      { path: 'xs.1', kind: 'changed', before: 2, after: 3 },
    ])
    expect(diffDocuments({ a: 1 }, { a: 1 })).toEqual([])
  })
})

describe('config dump --provenance', () => {
  /** Pull the wrapped dump out of the last emission. */
  async function dump(overrides: Partial<RunConfigBundleOptions>): Promise<Record<string, any>> {
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('dump'), options(emitted, overrides))
    expect(code).toBe(0)
    return emitted.at(-1)!.value as Record<string, any>
  }

  it('labels explicit file keys and default keys separately', async () => {
    const value = await dump({
      config: {
        bootstrap: { instanceId: 'p', host: '0.0.0.0', port: 9100 },
        deploymentConfig: { maxAttempts: 3 },
      } as CliConfig,
      sources: { 'bootstrap.host': 'file', 'bootstrap.port': 'file', 'deploymentConfig.maxAttempts': 'default' },
    })
    expect(value.bootstrap.host).toEqual({ value: '0.0.0.0', source: 'file' })
    expect(value.bootstrap.port).toEqual({ value: 9100, source: 'file' })
    expect(value.deploymentConfig.maxAttempts).toEqual({ value: 3, source: 'default' })
    expect(value.notes).toEqual([{
      code: 'active-bundle-version-unavailable',
      message: expect.stringContaining('no active GatewayConfigBundle version'),
    }])
  })

  it('reports a managed key from the active bundle version, not the file', async () => {
    const value = await dump({
      config: { deploymentConfig: { cache: { l0: { enabled: true } } } } as CliConfig,
      sources: { 'deploymentConfig.cache': 'file' },
      bundleProvenance: { channelActive: true, reachable: true, activeVersion: 7 },
    })
    expect(value.deploymentConfig.cache.l0.enabled).toEqual({ value: true, source: 'database@v7' })
    expect(value.notes).toBeUndefined()
  })

  it('reports price-feed keys as feed and managed pricing multipliers as database', async () => {
    const value = await dump({
      config: {
        deploymentConfig: {
          pricing: { catalog: { url: 'https://feed.example/prices' }, serviceTier: 'batch' },
        },
        priceCatalog: { authority: 'report' },
      } as CliConfig,
      sources: { 'deploymentConfig.pricing': 'file', priceCatalog: 'file' },
      bundleProvenance: { channelActive: true, reachable: true, activeVersion: 3 },
    })
    expect(value.deploymentConfig.pricing.catalog.url).toEqual({ value: 'https://feed.example/prices', source: 'feed' })
    expect(value.deploymentConfig.pricing.serviceTier).toEqual({ value: 'batch', source: 'database@v3' })
    expect(value.priceCatalog.authority).toEqual({ value: 'report', source: 'feed' })
  })

  it('redacts secrets before wrapping, so no secret reaches the wrapper', async () => {
    const value = await dump({
      config: {
        bootstrap: { controlPlane: { adminToken: 'admin-token-abc' } },
        deploymentConfig: { audit: { export: { token: 'sk-super-secret' } } },
      } as CliConfig,
      sources: { 'deploymentConfig.audit': 'file', 'bootstrap.controlPlane': 'file' },
      bundleProvenance: { channelActive: true, reachable: true, activeVersion: 2 },
    })
    expect(value.deploymentConfig.audit.export.token).toEqual({ value: '[redacted]', source: 'database@v2' })
    expect(value.bootstrap.controlPlane.adminToken).toEqual({ value: '[redacted]', source: 'file' })
    expect(JSON.stringify(value)).not.toContain('sk-super-secret')
    expect(JSON.stringify(value)).not.toContain('admin-token-abc')
  })

  it('reports database@unknown only for an active but unreachable channel', async () => {
    const value = await dump({
      config: { deploymentConfig: { guardrail: { mode: 'monitor' } } } as CliConfig,
      sources: { 'deploymentConfig.guardrail': 'file' },
      bundleProvenance: { channelActive: true, reachable: false },
    })
    expect(value.deploymentConfig.guardrail.mode).toEqual({ value: 'monitor', source: 'database@unknown' })
    expect(value.notes?.[0]?.code).toBe('bundle-channel-unreachable')
  })

  it('falls back to file/default sources when no active version is available', async () => {
    const value = await dump({
      config: { deploymentConfig: { guardrail: { mode: 'monitor' } } } as CliConfig,
      sources: { 'deploymentConfig.guardrail': 'file' },
      bundleProvenance: { channelActive: false, reachable: true },
    })
    expect(value.deploymentConfig.guardrail.mode).toEqual({ value: 'monitor', source: 'file' })
    expect(value.notes?.[0]?.code).toBe('active-bundle-version-unavailable')
  })

  it('exports a wrapper that redacts first and wraps second', () => {
    const wrapped = withProvenance(
      { deploymentConfig: { audit: { export: { token: 'sk-secret' } } } } as CliConfig,
      { 'deploymentConfig.audit': 'file' },
      { channelActive: true, reachable: true, activeVersion: 1 },
    )
    expect(((wrapped.deploymentConfig as Record<string, any>).audit as Record<string, any>).export.token)
      .toEqual({ value: '[redacted]', source: 'database@v1' })
    expect(JSON.stringify(wrapped)).not.toContain('sk-secret')
  })
})

describe('probing the bundle channel', () => {
  it('reads the active version from the current bundle route', async () => {
    const status = await probeBundleChannel(
      { gatewayBundle: { url: 'http://127.0.0.1:9080', publicKeys: {} } } as CliConfig,
      { url: 'http://127.0.0.1:9080', adminToken: 'sk-admin' },
      (async (input: unknown, init: RequestInit) => {
        expect(String(input)).toBe('http://127.0.0.1:9080/admin/api/admin/bundle')
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-admin')
        return response(200, { version: 7 })
      }) as typeof fetch,
    )
    expect(status).toEqual({ channelActive: true, reachable: true, activeVersion: 7 })
  })

  it('treats a network failure as unreachable and keeps the local channel fact', async () => {
    const status = await probeBundleChannel(
      { deployEnv: 'dev' } as CliConfig,
      { url: 'http://127.0.0.1:1' },
      (async () => { throw new Error('connection refused') }) as unknown as typeof fetch,
    )
    expect(status).toEqual({ channelActive: true, reachable: false })
  })

  it('treats a 501 as reachable but without an active version', async () => {
    const status = await probeBundleChannel(
      {} as CliConfig,
      { url: 'http://127.0.0.1:9080' },
      (async () => response(501, { error: { code: 'not_configured' } })) as typeof fetch,
    )
    expect(status).toEqual({ channelActive: false, reachable: true })
  })
})
