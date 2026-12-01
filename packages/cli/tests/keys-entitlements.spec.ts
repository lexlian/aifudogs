// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import Ajv from 'ajv'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  ControlKeyService,
  ControlPlaneStore,
  MIGRATE_ENTITLEMENTS_ACTION,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { EntitlementCatalogue, TenantScope } from '@aifudogs/gateway-control'
import { isOperation } from '@aifudogs/gateway-policy'
import type { KeyHasher, VirtualKeyRecord } from '@aifudogs/gateway-identity'
import { parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import { catalogueOf, foldEntitlement, openControlKeys, runKeys } from '../src/keys.ts'
import type { ControlKeys, KeysContext } from '../src/keys.ts'

/**
 * `keys` against the control-plane key record (v3 entitlements §3.1).
 *
 * The store under test is the control plane's own `ControlKeyService` over an
 * in-memory SQLite database, so "the record the listener receives" means the
 * record the admin API and the signed bundle read: there is no second
 * validator and no fake to keep in step.
 */

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A cheap deterministic hasher; Argon2id's cost is not what these tests check. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

const scope: TenantScope = { orgId: 'acme' }

/**
 * The registry catalogue, in the shape the composition root injects.
 *
 * `v_all` is the migration virtual model; `v_chat` pins one provider. A direct
 * ref is legal only while its pair appears in some virtual model (the catalogue
 * ceiling, Q10).
 */
const CATALOGUE: EntitlementCatalogue = {
  groups: [
    { id: 'v_all', models: [{ model: 'gpt-4o' }, { model: 'deepseek-v4-flash' }] },
    { id: 'v_chat', models: [{ model: 'gpt-4o', providers: ['azure-us'] }] },
  ],
  models: [
    // `capabilities` makes the `|O_effective| >= 1` guard capability-aware, as
    // the real catalogue projection does.
    { id: 'gpt-4o', targets: [{ provider: 'azure-us' }, { provider: 'azure-eu' }], capabilities: ['chat'] },
    { id: 'deepseek-v4-flash', targets: [{ provider: 'volc-ark' }], capabilities: ['chat'] },
  ],
}

interface Harness {
  readonly control: ControlKeys
  readonly store: ControlPlaneStore
}

/** A key service, audit and store over one fresh in-memory database. */
async function harness(): Promise<Harness> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const keys = new ControlKeyService(store, { hasher, entitlements: CATALOGUE, isOperation })
  return { control: { keys, audit, catalogue: CATALOGUE, scope }, store }
}

/** The parsed `keys` command for an argv. */
function keysCommand(args: readonly string[]): Extract<Command, { kind: 'keys' }> {
  const command = parseArgs(['keys', ...args])
  if (command.kind !== 'keys') throw new Error('the parser did not produce a keys command')
  return command
}

/** Capture the lines a command logs. */
function capture(): { readonly lines: string[]; readonly json: () => unknown } {
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(argument => (typeof argument === 'string' ? argument : String(argument))).join(' '))
  })
  return { lines, json: () => JSON.parse(lines.join('\n')) as unknown }
}

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-keys-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A pre-v2 key record: no entitlement at all. */
function legacyRecord(id: string, overrides: Partial<VirtualKeyRecord> = {}): VirtualKeyRecord {
  return {
    id,
    name: id,
    role: 'user',
    environment: 'live',
    principalId: `svc_${id}`,
    principalType: 'service_account',
    orgId: scope.orgId,
    roles: [],
    disabled: false,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    secrets: [],
    ...overrides,
  }
}

/** Run a command against the harness, as `main.ts` would. */
async function run(
  harnessed: Harness,
  args: readonly string[],
): Promise<{ code: number; lines: string[]; json: () => unknown }> {
  const captured = capture()
  const context: KeysContext = { identityFile: 'unused.json', control: harnessed.control }
  const code = await runKeys(keysCommand(args), context)
  return { code, ...captured }
}

describe('the control-plane catalogue', () => {
  it('projects the loaded registry onto the injected shape', () => {
    const catalogue = catalogueOf({
      models: [{ id: 'm', capabilities: ['chat'], targets: [{ provider: 'p1', weight: 1 }, { provider: 'p2', weight: 1 }] }],
      providers: [],
      virtualModels: [{ id: 'v_x', models: [{ model: 'm' }] }],
      groups: [],
      path: '/tmp/registry.yaml',
      found: true,
    })
    // The v3 shape: `virtualModels`, and each model's capabilities so the
    // `|O_effective| >= 1` guard is capability-aware rather than the v2
    // non-emptiness fallback.
    expect(catalogue).toEqual({
      virtualModels: [{ id: 'v_x', models: [{ model: 'm' }] }],
      models: [{
        id: 'm',
        targets: [{ provider: 'p1' }, { provider: 'p2' }],
        capabilities: ['chat'],
      }],
    })
  })

  it('opens the database even when its parent directory does not exist yet', async () => {
    const directory = await workspace()
    const path = join(directory, 'nested', 'data', 'control.sqlite')
    const control = await openControlKeys({ database: path, orgId: 'acme', catalogue: CATALOGUE })
    try {
      expect(await control.keys.list(control.scope)).toEqual([])
    } finally {
      await control.close?.()
    }
    expect(existsSync(path)).toBe(true)
  })
})

describe('the entitlement flags', () => {
  it('accepts repeated, comma-separated and mixed forms', () => {
    const command = keysCommand([
      'create',
      '--model', 'azure-us/gpt-4o,volc-ark/deepseek-v4-flash',
      '--model=azure-eu/gpt-4o',
      '--virtual-model', 'v_chat',
      '--virtual-model=v_all',
      '--operations', 'chat:complete,models:list',
      '--operations=embeddings:create',
      '--budget-tag', 'bt_prod',
      '--budget-tag=bt_team',
    ])
    expect(command.models).toEqual(['azure-us/gpt-4o', 'volc-ark/deepseek-v4-flash', 'azure-eu/gpt-4o'])
    expect(command.virtualModels).toEqual(['v_chat', 'v_all'])
    expect(command.operations).toEqual(['chat:complete', 'models:list', 'embeddings:create'])
    expect(command.budgetTags).toEqual(['bt_prod', 'bt_team'])
  })

  it('de-duplicates after case folding, keeping the first occurrence', () => {
    const folded = foldEntitlement(keysCommand([
      'create',
      '--model', 'Azure-US/GPT-4o,azure-us/gpt-4o',
      '--virtual-model', 'V_Chat,v_chat',
      '--operations', 'Chat:Complete,chat:complete',
    ]))
    expect(folded.models).toEqual(['azure-us/gpt-4o'])
    expect(folded.virtualModels).toEqual(['v_chat'])
    expect(folded.operations).toEqual(['chat:complete'])
  })

  it('refuses an empty element, a malformed address, a bare model and an unknown operation', () => {
    expect(() => parseArgs(['keys', 'create', '--model='])).toThrow(UsageError)
    expect(() => parseArgs(['keys', 'create', '--model', 'a/b,,c/d'])).toThrow(UsageError)
    expect(() => parseArgs(['keys', 'create', '--model'])).toThrow(UsageError)

    expect(() => foldEntitlement(keysCommand(['create', '--model', 'gpt-4o']))).toThrow(/address/)
    // A two-segment ref is grammar-legal; whether the first segment is a
    // provider is the registry's classification, so the service —
    // not this fold — refuses a virtual-model first segment.
    expect(foldEntitlement(keysCommand(['create', '--model', 'v_chat/gpt-4o'])).models)
      .toEqual(['v_chat/gpt-4o'])
    expect(() => foldEntitlement(keysCommand(['create', '--model', 'a/b/c']))).toThrow(/address/)
    // A virtual-model id is one slash-free segment; `--model` is not its flag.
    expect(() => foldEntitlement(keysCommand(['create', '--virtual-model', 'v_chat/model']))).toThrow(/virtual-model id/)
    expect(() => foldEntitlement(keysCommand(['create', '--operations', 'chat:fly']))).toThrow(/vocabulary/)
    expect(() => foldEntitlement(keysCommand(['create', '--operations', 'All,chat:complete']))).toThrow(UsageError)
  })

  it('reads `--group` as the deprecated alias of `--virtual-model`', () => {
    // v3 §7: the flag is `--virtual-model`; `--group` keeps a script working
    // for one release and folds into the same list.
    const command = keysCommand(['create', '--group', 'V_Chat', '--virtual-model', 'v_other'])
    expect(command.virtualModels).toEqual(['V_Chat', 'v_other'])
    expect(foldEntitlement(command).virtualModels).toEqual(['v_chat', 'v_other'])
  })

  it('refuses a named axis together with its clearing flag', () => {
    expect(() => foldEntitlement(keysCommand(['update', '--model', 'azure-us/gpt-4o', '--no-models'])))
      .toThrow(/cannot be combined/)
    expect(() => foldEntitlement(keysCommand(['update', '--virtual-model', 'v_chat', '--no-virtual-models'])))
      .toThrow(/cannot be combined/)
    // The deprecated alias clears the same axis.
    expect(() => foldEntitlement(keysCommand(['update', '--group', 'v_chat', '--no-groups'])))
      .toThrow(/cannot be combined/)
  })

  it('refuses a clearing flag on create', () => {
    expect(() => foldEntitlement(keysCommand(['create', '--no-models']))).toThrow(/clears an axis on update/)
  })

  it('treats --dry-run as the migration default and refuses it elsewhere', () => {
    expect(() => parseArgs(['keys', 'migrate-entitlements', '--dry-run', '--apply'])).toThrow(/mutually exclusive/)
    expect(() => parseArgs(['keys', 'create', '--dry-run'])).toThrow(/migrate-entitlements flag/)
    expect(parseArgs(['keys', 'migrate-entitlements', '--dry-run'])).toMatchObject({ sub: 'migrate-entitlements', apply: false })
  })
})

describe('keys create against the control store', () => {
  it('sends exactly the lists the caller named', async () => {
    const harnessed = await harness()
    await harnessed.store.createBudgetTag(scope, { id: 'bt_prod', name: 'prod' })
    await harnessed.store.createBudgetTag(scope, { id: 'bt_team', name: 'team' })

    const result = await run(harnessed, [
      'create', '--name', 'ci',
      '--model', 'azure-us/gpt-4o',
      '--model', 'volc-ark/deepseek-v4-flash',
      '--virtual-model', 'v_chat',
      '--operations', 'chat:complete',
      '--operations', 'models:list',
      '--budget-tag', 'bt_prod',
      '--budget-tag', 'bt_team',
      '--json',
    ])

    expect(result.code).toBe(0)
    const document = result.json() as {
      id: string
      secret: string
      models: string[]
      virtualModels: string[]
      operations: string[]
      budgetTags: string[]
      effective: { pairs: string[]; operations: string[] }
    }
    expect(document.secret).toMatch(/^sk-gw-/)
    // The listener's record is the same one: the control store is the authority.
    const record = await harnessed.store.getKeyRecord(scope, document.id)
    expect(record).toMatchObject({
      models: ['azure-us/gpt-4o', 'volc-ark/deepseek-v4-flash'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: ['bt_prod', 'bt_team'],
      budgetTagId: 'bt_prod',
    })
    expect(document).toMatchObject({
      models: ['azure-us/gpt-4o', 'volc-ark/deepseek-v4-flash'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: ['bt_prod', 'bt_team'],
    })
    // Direct refs first, then the virtual model's live expansion (already held).
    expect(document.effective.pairs).toEqual(['azure-us/gpt-4o', 'volc-ark/deepseek-v4-flash'])
  })

  it('grants a virtual model through the deprecated `--group` spelling', async () => {
    const harnessed = await harness()
    const result = await run(harnessed, [
      'create', '--name', 'legacy-script', '--group', 'v_all', '--operations', 'chat:complete', '--json',
    ])
    expect(result.code).toBe(0)
    const document = result.json() as { id: string; virtualModels: string[] }
    // The response uses the v3 field whatever flag the caller spelled.
    expect(document.virtualModels).toEqual(['v_all'])
    expect(await harnessed.store.entitlementsOf(scope, document.id)).toMatchObject({
      virtualModels: ['v_all'],
    })
  })

  it('omits an axis the caller did not name', async () => {
    const harnessed = await harness()
    const result = await run(harnessed, ['create', '--name', 'bare', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json'])
    const document = result.json() as { id: string; models: string[]; budgetTags: string[] }
    const record = await harnessed.store.getKeyRecord(scope, document.id)
    expect(record?.models).toBeUndefined()
    expect(record?.budgetTags).toBeUndefined()
    expect(document.models).toEqual([])
    expect(document.budgetTags).toEqual([])
  })

  it('turns a listener refusal into a usage error, not a 400', async () => {
    const harnessed = await harness()
    await expect(run(harnessed, ['create', '--name', 'bad', '--virtual-model', 'v_gone', '--operations', 'chat:complete']))
      .rejects.toBeInstanceOf(UsageError)
    await expect(run(harnessed, ['create', '--name', 'bad', '--model', 'azure-us/gpt-4o', '--operations', 'chat:complete', '--budget-tag', 'bt_missing']))
      .rejects.toThrow(/budget tag/)
  })

  it('refuses --unit that names no existing node, writing no key', async () => {
    const harnessed = await harness()
    for (const unit of ['ffa4cc43-0000-4000-8000-000000000000', 'no/such/unit']) {
      await expect(run(harnessed, [
        'create', '--name', 'bad', '--unit', unit, '--virtual-model', 'v_all', '--operations', 'chat:complete',
      ])).rejects.toThrow(/materialized path of an existing unit|not a materialized org path/)
    }
    expect(await harnessed.store.listKeyRecords(scope)).toEqual([])
  })

  it('issues at a node path the tree actually wrote', async () => {
    const harnessed = await harness()
    const europe = await harnessed.store.createOrgUnit(scope, {
      parentId: 'acme', kind: 'department', name: 'Europe',
    })
    const result = await run(harnessed, [
      'create', '--name', 'eu', '--unit', europe.path,
      '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json',
    ])
    expect(result.code).toBe(0)
    const id = (result.json() as { id: string }).id
    expect(await harnessed.store.getKeyRecord(scope, id)).toMatchObject({
      path: europe.path,
      orgUnitId: europe.id,
    })
  })
})

describe('keys rotate and revoke at the edges', () => {
  it('refuses to rotate a revoked key, and names the state', async () => {
    const harnessed = await harness()
    const created = await run(harnessed, [
      'create', '--name', 'ci', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json',
    ])
    const id = (created.json() as { id: string }).id
    expect((await run(harnessed, ['revoke', '--id', id, '--json'])).code).toBe(0)

    await expect(run(harnessed, ['rotate', '--id', id, '--json'])).rejects.toThrow(/is revoked/)
  })

  it('refuses to rotate a key that does not exist', async () => {
    const harnessed = await harness()
    await expect(run(harnessed, ['rotate', '--id', 'missing', '--json'])).rejects.toThrow(/does not exist/)
  })

  it('revoking twice is idempotent and keeps the key revoked', async () => {
    const harnessed = await harness()
    const created = await run(harnessed, [
      'create', '--name', 'ci', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json',
    ])
    const id = (created.json() as { id: string }).id

    const first = await run(harnessed, ['revoke', '--id', id, '--json'])
    expect(first.code).toBe(0)
    expect(first.json()).toEqual({ id, disabled: true })

    const second = await run(harnessed, ['revoke', '--id', id, '--json'])
    expect(second.code).toBe(0)
    expect(second.json()).toEqual({ id, disabled: true })
    // The listener's record stays revoked after the second call.
    expect(await harnessed.store.getKeyRecord(scope, id)).toMatchObject({ disabled: true })
  })

  it('rotating --json returns the secret once and never echoes it in the record', async () => {
    const harnessed = await harness()
    const created = await run(harnessed, [
      'create', '--name', 'ci', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json',
    ])
    const id = (created.json() as { id: string }).id
    const rotated = await run(harnessed, ['rotate', '--id', id, '--json'])
    const document = rotated.json() as { id: string; secret: string }
    expect(document.id).toBe(id)
    expect(document.secret).toMatch(/^sk-gw-/)

    const record = await harnessed.store.getKeyRecord(scope, id)
    expect(record).toBeDefined()
    expect(JSON.stringify(record)).not.toContain(document.secret)
  })
})

describe('keys update', () => {
  it('clears one axis and leaves the others untouched', async () => {
    const harnessed = await harness()
    await harnessed.store.createBudgetTag(scope, { id: 'bt_prod', name: 'prod' })
    const created = await run(harnessed, [
      'create', '--name', 'ci',
      '--model', 'azure-us/gpt-4o',
      '--virtual-model', 'v_chat',
      '--operations', 'chat:complete',
      '--budget-tag', 'bt_prod',
      '--json',
    ])
    const id = (created.json() as { id: string }).id

    const updated = await run(harnessed, ['update', id, '--no-groups', '--json'])
    expect(updated.code).toBe(0)
    const record = await harnessed.store.getKeyRecord(scope, id)
    expect(record?.virtualModels ?? record?.groups).toBeUndefined()
    expect(record?.models).toEqual(['azure-us/gpt-4o'])
    expect(record?.operations).toEqual(['chat:complete'])
    expect(record?.budgetTags).toEqual(['bt_prod'])
    expect((updated.json() as { effective: { pairs: string[] } }).effective.pairs).toEqual(['azure-us/gpt-4o'])
  })

  it('leaves the entitlement untouched when no axis is named', async () => {
    const harnessed = await harness()
    const created = await run(harnessed, ['create', '--name', 'ci', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json'])
    const id = (created.json() as { id: string }).id

    await run(harnessed, ['update', id, '--name', 'renamed', '--operations', 'models:list', '--json'])
    const record = await harnessed.store.getKeyRecord(scope, id)
    expect(record?.name).toBe('renamed')
    expect(record?.virtualModels ?? record?.groups).toEqual(['v_all'])
    expect(record?.operations).toEqual(['models:list'])
  })

  it('refuses an update that names nothing and a conflicting clear', async () => {
    const harnessed = await harness()
    await expect(run(harnessed, ['update', 'key-1'])).rejects.toThrow(/nothing to change/)
    await expect(run(harnessed, ['update', 'key-1', '--model', 'azure-us/gpt-4o', '--no-models']))
      .rejects.toThrow(/cannot be combined/)
  })

  it('refuses an unknown key', async () => {
    const harnessed = await harness()
    await expect(run(harnessed, ['update', 'nope', '--name', 'x'])).rejects.toThrow(/no key "nope"/)
  })
})

describe('keys show and list', () => {
  it('shows the raw lists and the effective pairs/operations', async () => {
    const harnessed = await harness()
    const created = await run(harnessed, ['create', '--name', 'ci', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--json'])
    const id = (created.json() as { id: string }).id

    const shown = await run(harnessed, ['show', id, '--json'])
    const document = shown.json() as {
      id: string
      virtualModels: string[]
      effective: { pairs: string[]; operations: string[] }
    }
    expect(document.id).toBe(id)
    expect(document.virtualModels).toEqual(['v_all'])
    expect(document.effective.pairs).toEqual([
      'azure-us/gpt-4o',
      'azure-eu/gpt-4o',
      'volc-ark/deepseek-v4-flash',
    ])
    expect(document.effective.operations).toEqual(['chat:complete'])
    expect(JSON.stringify(document)).not.toContain('secret')
  })

  it('lists a compact entitlements column and an additive --json row', async () => {
    const harnessed = await harness()
    await run(harnessed, ['create', '--name', 'ci', '--virtual-model', 'v_chat', '--operations', 'chat:complete'])
    const human = await run(harnessed, ['list'])
    expect(human.lines.join('\n')).toContain('1 pair(s)')
    expect(human.lines.join('\n')).toContain('1 virtual model(s)')

    const machine = await run(harnessed, ['list', '--json'])
    const rows = machine.json() as Array<{
      models: string[]
      virtualModels: string[]
      operations: string[]
      effective: { pairs: string[] }
    }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.virtualModels).toEqual(['v_chat'])
    expect(rows[0]?.effective.pairs).toEqual(['azure-us/gpt-4o'])
  })

  it('marks a key with no entitlement at all as fail-closed', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))
    const human = await run(harnessed, ['list'])
    expect(human.lines.join('\n')).toContain('no entitlement (fail-closed)')

    const shown = await run(harnessed, ['show', 'key-legacy'])
    const text = shown.lines.join('\n')
    expect(text).toContain('effective      (no pairs)')
    expect(text).toContain('virtualModels  (none)')
  })

  it('reports a dead virtual-model ref as a grant with no pair', async () => {
    const harnessed = await harness()
    // The catalogue does not declare `v_gone`: the ref is live but contributes
    // nothing, so the key has a virtual model and no pair.
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-dead', { virtualModels: ['v_gone'] }))
    const human = await run(harnessed, ['list'])
    const text = human.lines.join('\n')
    expect(text).toContain('0 pair(s) · 0 direct ref(s) · 1 virtual model(s)')
    expect(text).not.toContain('no entitlement (fail-closed)')

    const shown = await run(harnessed, ['show', 'key-dead'])
    expect(shown.lines.join('\n')).toContain('effective      (no pairs)')
  })

  it('prints the All operations note for a key that holds the literal grant', async () => {
    const harnessed = await harness()
    const created = await run(harnessed, ['create', '--name', 'ci', '--virtual-model', 'v_chat', '--operations', 'All', '--json'])
    const id = (created.json() as { id: string }).id
    const shown = await run(harnessed, ['show', id])
    expect(shown.lines.join('\n')).toContain('All = every operation the model supports at request time')
  })
})

describe('keys migrate-entitlements', () => {
  it('dry-runs by default, writes nothing and reports each key', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const result = await run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'v_all',
      '--operations', 'chat:complete', '--actor', 'ops@acme', '--json',
    ])
    expect(result.code).toBe(0)
    const document = result.json() as { dryRun: boolean; migrated: number; keys: Array<{ keyId: string }> }
    expect(document.dryRun).toBe(true)
    expect(document.migrated).toBe(0)
    expect(document.keys.map(entry => entry.keyId)).toEqual(['key-legacy'])
    expect(await harnessed.store.entitlementsOf(scope, 'key-legacy')).toMatchObject({
      models: [], virtualModels: [], operations: [], budgetTags: [],
    })
    expect(await harnessed.control.audit.count(scope)).toBe(0)
  })

  it('applies with --apply and audits the actor', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const result = await run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--actor', 'ops@acme', '--apply', '--json',
    ])
    expect(result.code).toBe(0)
    expect((result.json() as { migrated: number }).migrated).toBe(1)
    expect(await harnessed.store.entitlementsOf(scope, 'key-legacy')).toMatchObject({
      models: [], virtualModels: ['v_all'], operations: ['chat:complete'], budgetTags: [],
    })
    const entries = await harnessed.control.audit.query(scope)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor: 'ops@acme', action: MIGRATE_ENTITLEMENTS_ACTION, target: 'key-legacy' })
  })

  it('is a no-op on a second run', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))
    await run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--actor', 'ops@acme', '--apply'])
    const second = await run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--actor', 'ops@acme', '--apply', '--json'])
    expect((second.json() as { migrated: number }).migrated).toBe(0)
    expect(await harnessed.control.audit.count(scope)).toBe(1)
  })

  it('accepts All only when it was passed explicitly', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))
    const dry = await run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'All', '--actor', 'ops@acme', '--json'])
    expect((dry.json() as { operations: string[] }).operations).toEqual(['All'])

    const applied = await run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'All', '--actor', 'ops@acme', '--apply', '--json'])
    expect(applied.code).toBe(0)
    const entries = await harnessed.control.audit.query(scope)
    expect(JSON.parse(entries[0]!.payload).allOperations).toBe(true)
  })

  it('refuses a missing operations, a missing actor and an unknown group as usage errors', async () => {
    const harnessed = await harness()
    await expect(run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_all', '--actor', 'ops@acme']))
      .rejects.toThrow(/operations is required/)
    await expect(run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete']))
      .rejects.toThrow(/actor is required/)
    await expect(run(harnessed, ['migrate-entitlements', '--operations', 'chat:complete', '--actor', 'ops@acme']))
      .rejects.toThrow(/exactly one --virtual-model/)
    await expect(run(harnessed, ['migrate-entitlements', '--virtual-model', 'v_gone', '--operations', 'chat:complete', '--actor', 'ops@acme']))
      .rejects.toThrow(/not in the loaded registry/)
  })

  it('refuses an id outside the virtual-model grammar', async () => {
    const harnessed = await harness()
    await expect(run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'Not An Id',
      '--operations', 'chat:complete', '--actor', 'ops@acme',
    ])).rejects.toThrow(/is not a virtual-model id/)
  })

  it('turns a refusal during a dry run into a usage error', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))
    // `All` plus an operation it implies has two readings; the service refuses
    // it before it reads a key, and a dry run has no exit-3 contract.
    await expect(run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'v_all',
      '--operations', 'All', '--operations', 'chat:complete',
      '--actor', 'ops@acme',
    ])).rejects.toThrow(/already covers "chat:complete"/)
  })

  it('prints the plan for a human, including an empty before and the All note', async () => {
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy'))

    const plan = await run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'v_all',
      '--operations', 'All', '--actor', 'ops@acme',
    ])
    expect(plan.code).toBe(0)
    const text = plan.lines.join('\n')
    expect(text).toContain('virtual model v_all')
    expect(text).toContain('operations    All  (All: every model-supported operation)')
    expect(text).toContain('mode          dry run (pass --apply to write)')
    // The legacy key has no entitlement, so the before side is explicit.
    expect(text).toContain('key-legacy  (no entitlement) → virtualModels=[v_all] operations=[All]')
  })

  it('exits 3 when --apply is refused', async () => {
    const harnessed = await harness()
    // The tag does not exist, so the write is refused after the preview.
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy', { budgetTags: ['bt_missing'] }))
    const result = await run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--actor', 'ops@acme', '--apply', '--json',
    ])
    expect(result.code).toBe(3)
    expect((result.json() as { ok: boolean; error: { message: string } }).ok).toBe(false)
    expect(await harnessed.control.audit.count(scope)).toBe(0)
  })

  it('prints a refusal in the shared code/message failure envelope', async () => {
    // The one shape the spawned-CLI gate cannot reach: a key whose budget tag
    // has vanished is a control-plane row, not a CLI invocation. Validated
    // against the same schema scripts/verify-cli-json.ts checks the other
    // shapes with, so the envelope stays one contract.
    const harnessed = await harness()
    await harnessed.store.saveKeyRecord(scope, legacyRecord('key-legacy', { budgetTags: ['bt_missing'] }))
    const result = await run(harnessed, [
      'migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--actor', 'ops@acme', '--apply', '--json',
    ])
    const output = result.json()
    const schema = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../docs/schemas/envelopes/error.json'), 'utf8'),
    ) as object
    const check = new Ajv().compile(schema)
    expect(check(output), JSON.stringify(check.errors)).toBe(true)
    const error = (output as { error: { code: string; message: string } }).error
    expect(error.code.length).toBeGreaterThan(0)
    expect(error.message.length).toBeGreaterThan(0)
  })

  it('refuses the local identity document', async () => {
    const directory = await workspace()
    capture()
    await expect(runKeys(keysCommand([
      'migrate-entitlements', '--virtual-model', 'v_all', '--operations', 'chat:complete', '--actor', 'ops@acme',
    ]), join(directory, 'identity.json'))).rejects.toThrow(/control-plane key store/)
  })
})

describe('the local identity document', () => {
  it('keeps the budget-tag axis and refuses the entitlement axes', async () => {
    const directory = await workspace()
    const identity = join(directory, 'identity.json')
    capture()
    const code = await runKeys(keysCommand(['create', '--identity', identity, '--name', 'ci', '--budget-tag', 'team-a']), identity)
    expect(code).toBe(0)
    const document = JSON.parse(await readFile(identity, 'utf8')) as {
      keys: Array<{ budgetTags?: string[]; budgetTagId?: string }>
    }
    expect(document.keys[0]).toMatchObject({ budgetTags: ['team-a'], budgetTagId: 'team-a' })

    await expect(runKeys(keysCommand(['create', '--identity', identity, '--model', 'azure-us/gpt-4o']), identity))
      .rejects.toThrow(/control-plane key store/)
    await expect(runKeys(keysCommand(['show', '--identity', identity, 'x']), identity))
      .rejects.toThrow(/no entitlement to show/)
  })
})
