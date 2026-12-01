// SPDX-License-Identifier: Apache-2.0
/**
 * Targeted branch coverage for the two CLI modules the ratchet still flags:
 * `args.ts` (the structural parser) and `control.ts` (the composition root's
 * pure/IO-injected seams).
 *
 * Every test drives a public seam and asserts an observable result: a parsed
 * command, a resolved login, an audit verdict, an injected fetch call or a
 * thrown error. No listener is bound and no browser is opened — the fetch
 * transport is injected or stubbed, and the SQLite witnesses use an in-memory
 * database.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import type { AuditCheckpoint } from '@aifudogs/gateway-audit'
import type { ModelProvider } from '@aifudogs/gateway-registry'
import {
  UsageError,
  commandKeys,
  parseArgs,
  parseConfigBundle,
} from '../src/args.ts'
import type { Translate } from '../src/args.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import {
  SqlAuditHighWaterMark,
  SqlAuditWitness,
  derivedAuditEvidenceOf,
  openConsole,
  providerHealthPort,
  providerModelsPort,
  resolveConsoleLogin,
  startControlPlane,
} from '../src/control.ts'

/** The opener is stubbed: `openConsole` must never spawn a real browser. */
vi.mock('../src/open.ts', () => ({
  consoleLoginUrl: (url: string): string => url,
  openBrowser: vi.fn(async () => ({ opened: false, message: 'headless' })),
}))

/** A deterministic translator: the keys are the messages under assertion. */
const translate: Translate = (key) => key

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-control-branches-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A valid unsigned checkpoint, shaped exactly as `parseCheckpoint` returns. */
function checkpoint(seq: number, hash: string): AuditCheckpoint {
  return {
    version: 1,
    chainId: 'chain-a',
    ledgerId: 'dp-1',
    genesis: '0'.repeat(64),
    seq,
    hash,
    at: '2026-01-01T00:00:00.000Z',
    records: seq,
  }
}

/** The same seed registry the control-plane tests use, written beside the config. */
function registryYaml(): string {
  return [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    '  - id: mock-chat',
    '    capabilities: [chat]',
    '    tiers: [balanced]',
    '    targets:',
    '      - provider: mock',
    '        weight: 1',
    '',
  ].join('\n')
}

describe('args.ts structural branches', () => {
  it('commandKeys lists each distinct verb/sub exactly once', () => {
    const keys = commandKeys()
    expect(keys).toContain('serve')
    expect(keys).toContain('control:serve')
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('serve and admin refuse an unknown --only plane', () => {
    expect(() => parseArgs(['serve', '--only', 'side-plane'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['admin', '--only', 'side-plane'], translate))
      .toThrow('cli.serve.onlyInvalid')
  })

  it('control serve carries every optional connection flag', () => {
    const command = parseArgs([
      'control', 'serve',
      '--host', '0.0.0.0', '--port', '9443', '--config', 'c.yaml',
      '--registry', 'r.yaml', '--org', 'acme', '--admin', 'root',
    ], translate)
    expect(command).toMatchObject({
      kind: 'control', sub: 'serve',
      host: '0.0.0.0', port: 9443, config: 'c.yaml',
      registry: 'r.yaml', org: 'acme', admin: 'root',
    })
  })

  it('control serve omits every optional field when none is supplied', () => {
    expect(parseArgs(['control', 'serve'], translate)).toEqual({
      kind: 'control', sub: 'serve',
    })
  })

  it('config bundle positionals skip single-dash tokens and value flags', () => {
    const command = parseConfigBundle(
      ['set', '-x', '--file', 'budgets.yaml', 'path.to.key'], translate,
    )
    expect(command).toMatchObject({ kind: 'configBundle', sub: 'set', path: 'path.to.key' })
  })

  it('parseConfigBundle accepts a valid subcommand', () => {
    expect(parseConfigBundle(['history'], translate)).toMatchObject({
      kind: 'configBundle', sub: 'history',
    })
  })

  it('parseConfigBundle refuses a missing subcommand with an empty got value', () => {
    expect(() => parseConfigBundle([], translate))
      .toThrow('config: expected import, export, diff, validate, publish, activate, rollback, history, get, set, unset, dump, got ""')
  })

  it('a bundle command carries every optional numeric and string flag', () => {
    const command = parseConfigBundle([
      'activate',
      '--url', 'http://control.test', '--token', 'tok',
      '--against', '2', '--to', '5', '--value', 'v', '--out', 'out.json',
    ], translate)
    expect(command).toMatchObject({
      kind: 'configBundle', sub: 'activate',
      url: 'http://control.test', token: 'tok',
      against: 2, to: 5, value: 'v', out: 'out.json',
    })
  })

  it('audit export-pack refuses --key with --unsigned and accepts --key alone', () => {
    expect(() => parseArgs(['audit', 'export-pack', '--key', 'k', '--unsigned'], translate))
      .toThrow(UsageError)
    const command = parseArgs(['audit', 'export-pack', '--key', 'k'], translate)
    expect(command).toMatchObject({ kind: 'audit', sub: 'export-pack', key: 'k', unsigned: false })
  })

  it('audit reports an unknown subcommand, including a missing one', () => {
    expect(() => parseArgs(['audit', 'bogus'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['audit'], translate)).toThrow(UsageError)
  })

  it('budgets refuses an unknown sub and carries --file/--config', () => {
    expect(() => parseArgs(['budgets', 'bogus'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['budgets'], translate)).toThrow(UsageError)
    const command = parseArgs(['budgets', 'sync', '--file', 'b.yaml', '--config', 'c.yaml'], translate)
    expect(command).toMatchObject({ kind: 'budgets', sub: 'sync', file: 'b.yaml', config: 'c.yaml' })
  })

  it('budgets omits its config path when the flag is absent', () => {
    expect(parseArgs(['budgets', 'show'], translate)).toEqual({
      kind: 'budgets', sub: 'show', json: false, dryRun: false,
    })
  })

  it('keys reads a positional past single-dash tokens and carries its optionals', () => {
    const command = parseArgs([
      'keys', 'show', '-x', 'key-1',
      '--config', 'c.yaml', '--unit', 'u', '--kind', 'k',
    ], translate)
    expect(command).toMatchObject({
      kind: 'keys', sub: 'show', id: 'key-1',
      config: 'c.yaml', unit: 'u', unitKind: 'k',
    })
  })

  it('org refuses an unknown collection and an unknown action', () => {
    expect(() => parseArgs(['org', 'bogus'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['org', 'units', 'bogus'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['org'], translate)).toThrow(UsageError)
  })

  it('org accepts list, add, remove and rename actions', () => {
    expect(parseArgs(['org', 'units'], translate)).toMatchObject({ action: 'list' })
    expect(parseArgs(['org', 'units', '--json'], translate)).toMatchObject({ action: 'list' })
    expect(parseArgs(['org', 'units', 'add'], translate)).toMatchObject({ action: 'add' })
    expect(parseArgs(['org', 'units', 'remove'], translate)).toMatchObject({ action: 'remove' })
    expect(parseArgs(['org', 'units', 'rename'], translate)).toMatchObject({ action: 'rename' })
  })

  it('org refuses a negative or fractional rank and accepts an integer', () => {
    expect(() => parseArgs(['org', 'kinds', 'add', '--rank', '-1'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['org', 'kinds', 'add', '--rank', '1.5'], translate)).toThrow(UsageError)
    expect(parseArgs(['org', 'kinds', 'add', '--rank', '3'], translate)).toMatchObject({ rank: 3 })
  })

  it('org carries its connection, identity and hierarchy flags', () => {
    const command = parseArgs([
      'org', 'units', 'add',
      '--url', 'u', '--token', 'tok', '--kind', 'k', '--segment', 's',
      '--parents', ' p1, p2 ', '--rank', '4', '--singleton',
      '--parent', 'parent-1', '--id', 'id-1', '--name', 'nm',
    ], translate)
    expect(command).toMatchObject({
      kind: 'org', sub: 'units', action: 'add',
      url: 'u', token: 'tok', unitKind: 'k', segment: 's',
      parents: ['p1', 'p2'], rank: 4, singleton: true,
      parentId: 'parent-1', id: 'id-1', name: 'nm',
    })
  })

  it('control audit-prune and upgrade-registry-bundle carry their optionals', () => {
    expect(parseArgs(['control', 'audit-prune', '--org', 'o'], translate))
      .toMatchObject({ kind: 'control', sub: 'audit-prune', org: 'o' })
    expect(parseArgs(['control', 'upgrade-registry-bundle', '--config', 'c', '--actor', 'a'], translate))
      .toMatchObject({ sub: 'upgrade-registry-bundle', dryRun: true, config: 'c', actor: 'a' })
    expect(parseArgs(['control', 'upgrade-registry-bundle', '--apply'], translate))
      .toMatchObject({ sub: 'upgrade-registry-bundle', dryRun: false })
  })

  it('cache skips value flags and refuses an unknown or missing subcommand', () => {
    expect(parseArgs(['cache', 'lint', '--file', 'f.json'], translate))
      .toMatchObject({ kind: 'cache', sub: 'lint', file: 'f.json' })
    expect(parseArgs(['cache', 'lint', '--json', 'f.json'], translate))
      .toMatchObject({ kind: 'cache', sub: 'lint', json: true, file: 'f.json' })
    expect(parseArgs(['cache', 'lint', '--model', 'm', 'f.json'], translate))
      .toMatchObject({ kind: 'cache', sub: 'lint', model: 'm', file: 'f.json' })
    expect(() => parseArgs(['cache', 'bogus'], translate)).toThrow(UsageError)
    expect(() => parseArgs(['cache'], translate)).toThrow(UsageError)
  })

  it('registry virtual-models carries its config path', () => {
    expect(parseArgs(['registry', 'virtual-models', '--config', 'c.yaml'], translate))
      .toMatchObject({ kind: 'registry', sub: 'virtual-models', action: 'list', config: 'c.yaml' })
  })
})

describe('control.ts transport seams', () => {
  it('providerModelsPort omits credentialRef and an injected env when neither is supplied', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ id: 'gemma' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const port = providerModelsPort({ fetch: fetchMock as unknown as typeof fetch })

    const report = await port({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' })

    expect(report.models).toEqual([{ id: 'gemma' }])
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect((init.headers as Record<string, string>).authorization).toBeUndefined()
  })

  it('providerHealthPort fills omitted probe fields and falls back to the global fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }))
    try {
      const provider: ModelProvider = {
        id: 'omlx', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', probe: {},
      }
      const port = providerHealthPort({ providers: () => [provider] })

      const report = await port({ provider: 'omlx' })

      expect(report?.state).toBe('ready')
      expect(report?.required).toBe(false)
      expect(fetchSpy).toHaveBeenCalledOnce()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

describe('control.ts credential and audit seams', () => {
  it('resolveConsoleLogin returns undefined when no login is configured', () => {
    expect(resolveConsoleLogin(undefined, '/gateway.config.yaml')).toBeUndefined()
  })

  it('resolveConsoleLogin refuses an incomplete login pair', () => {
    expect(() => resolveConsoleLogin({ principal: '  ', credential: 'pw' }, '/c.yaml'))
      .toThrow(StartupError)
    expect(() => resolveConsoleLogin({ principal: 'admin', credential: '  ' }, '/c.yaml'))
      .toThrow(StartupError)
  })

  it('resolveConsoleLogin treats non-string principal and credential as missing', () => {
    const login = { principal: 7, credential: 9 } as unknown as Parameters<typeof resolveConsoleLogin>[0]
    expect(() => resolveConsoleLogin(login, '/c.yaml')).toThrow(StartupError)
  })

  it('resolveConsoleLogin trims the principal and keeps a literal credential', () => {
    expect(resolveConsoleLogin({ principal: ' admin ', credential: 'pw' }, '/c.yaml'))
      .toEqual({ principal: 'admin', credential: 'pw' })
  })

  it('resolveConsoleLogin resolves a ${ENV} reference and refuses an unset one', () => {
    const name = 'AIFUDOGS_TEST_CONSOLE_CREDENTIAL'
    process.env[name] = 'from-env'
    try {
      expect(resolveConsoleLogin(
        { principal: 'admin', credential: `\${${name}}` }, '/c.yaml',
      )).toEqual({ principal: 'admin', credential: 'from-env' })
    } finally {
      delete process.env[name]
    }
    expect(() => resolveConsoleLogin(
      { principal: 'admin', credential: '${AIFUDOGS_TEST_UNSET_CREDENTIAL_9F}' }, '/c.yaml',
    )).toThrow(StartupError)
  })

  it('SqlAuditWitness is idempotent for the same checkpoint and refuses a fork', async () => {
    const database = new SqliteDatabase(':memory:')
    try {
      const witness = new SqlAuditWitness(database)
      const first = checkpoint(1, 'a'.repeat(64))

      await witness.append(first)
      await witness.append(first)
      expect(await witness.read('chain-a')).toEqual([first])
      expect(await witness.latest('chain-a')).toEqual(first)
      await expect(witness.append(checkpoint(1, 'b'.repeat(64))))
        .rejects.toThrow(/forks the stored checkpoint/)
    } finally {
      await database.close()
    }
  })

  it('SqlAuditHighWaterMark advances, stays unchanged, forks and rolls back', async () => {
    const database = new SqliteDatabase(':memory:')
    try {
      const mark = new SqlAuditHighWaterMark(database)
      expect(await mark.observe('chain-a', { seq: 1, hash: 'a'.repeat(64) })).toBe('advanced')
      expect(await mark.observe('chain-a', { seq: 1, hash: 'a'.repeat(64) })).toBe('unchanged')
      expect(await mark.observe('chain-a', { seq: 1, hash: 'c'.repeat(64) })).toBe('fork')
      expect(await mark.observe('chain-a', { seq: 2, hash: 'b'.repeat(64) })).toBe('advanced')
      expect(await mark.observe('chain-a', { seq: 1, hash: 'a'.repeat(64) })).toBe('rollback')
      expect(await mark.read('chain-a')).toEqual({ seq: 2, hash: 'b'.repeat(64) })
    } finally {
      await database.close()
    }
  })

  it('openConsole warns once when the browser opener declines to launch', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await openConsole('http://127.0.0.1:9080', 'tok')
      expect(log).toHaveBeenCalledTimes(2)
      expect(log.mock.calls[1]![0]).toContain('headless')
    } finally {
      log.mockRestore()
    }
  })

  it('derivedAuditEvidenceOf returns an explicit control-plane audit section outright', async () => {
    const directory = await workspace()
    const explicit: NonNullable<CliConfig['controlPlane']>['audit'] = {
      chains: [{ id: 'explicit', ledger: '/ledger.jsonl', anchors: '/anchors.jsonl' }],
      defaultChainId: 'explicit',
    }
    const derived = derivedAuditEvidenceOf(
      { dataDir: directory, controlPlane: { audit: explicit } },
      join(directory, 'gateway.config.yaml'),
    )
    expect(derived).toBe(explicit)
  })

  it('derivedAuditEvidenceOf returns undefined when the data-plane chain is disabled', async () => {
    const directory = await workspace()
    const derived = derivedAuditEvidenceOf(
      { dataDir: directory, audit: { enabled: false } },
      join(directory, 'gateway.config.yaml'),
    )
    expect(derived).toBeUndefined()
  })

  it('derivedAuditEvidenceOf omits the keyring and witness when neither is configured', async () => {
    const directory = await workspace()
    const derived = derivedAuditEvidenceOf(
      { dataDir: directory, auditCheckpoint: { unsigned: true } },
      join(directory, 'gateway.config.yaml'),
    )
    expect(derived).toMatchObject({ defaultChainId: 'default' })
    expect(derived?.chains[0]).toMatchObject({ id: 'default' })
    expect(derived).not.toHaveProperty('keyring')
    expect(derived).not.toHaveProperty('witness')
  })

  it('startup refuses an invalid approvals mode before any listener is bound', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml())
    const databasePath = join(directory, 'control.sqlite')
    const seeded = new SqliteDatabase(databasePath)
    try {
      await ControlPlaneStore.migrate(seeded)
      const store = new ControlPlaneStore(seeded)
      await store.saveScim({ orgId: 'default' }, { users: [], groups: [] })
      await store.saveGuardrailPolicy({ orgId: 'default' }, { rules: [] })
    } finally {
      await seeded.close()
    }
    const config = {
      host: '127.0.0.1',
      dataDir: directory,
      deployEnv: 'dev',
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: databasePath,
        adminToken: 'approvals-test-token',
        config: { approvals: 'bogus' },
      },
    } as unknown as CliConfig

    await expect(startControlPlane({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
    })).rejects.toThrow(/approvals must be single or two/)
  })

  it('startup defaults deployEnv to prod when a signing key is named', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registryYaml())
    const config = {
      host: '127.0.0.1',
      dataDir: directory,
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        database: join(directory, 'control.sqlite'),
        adminToken: 'deploy-env-test-token',
        config: { signingKey: join(directory, 'absent.pem'), kid: 'test-kid' },
      },
    } as unknown as CliConfig

    await expect(startControlPlane({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
    })).rejects.toThrow(/absent\.pem/)
  })
})
