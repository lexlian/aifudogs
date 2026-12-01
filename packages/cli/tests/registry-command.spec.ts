// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import { StartupError } from '../src/diagnostics.ts'
import { loadRegistry, validateRegistryModel } from '../src/registry-config.ts'
import { DISCOVERY_WARNING, discoverProviderModels } from '../src/commands/registry-discover.ts'
import {
  buildDraft,
  findCatalogueEntry,
  groupByCanonicalId,
  parseCapabilityList,
  parseCatalogue,
  parseDiscovered,
} from '../src/commands/registry-generate.ts'
import type { CatalogueEntry } from '../src/commands/registry-generate.ts'
import { groupRegistry, rewriteGroupedModels } from '../src/commands/registry-group.ts'
import { validateLoadedRegistry } from '../src/commands/registry-validate.ts'
import { runRegistry } from '../src/commands/registry.ts'

/**
 * The registry commands.
 *
 * The property under test: discovery lists what one
 * provider key can see, generation emits only capabilities a catalogue or a
 * flag supplied, and a model whose capabilities cannot be resolved is withheld
 * with a reason rather than guessed.
 */

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-cmd-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** Capture the lines a command logs. */
function capture(): { readonly lines: string[]; readonly json: () => unknown } {
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(argument => (typeof argument === 'string' ? argument : String(argument))).join(' '))
  })
  return { lines, json: () => JSON.parse(lines.join('\n')) as unknown }
}

/** The parsed `registry` command for an argv. */
function registryCommand(args: readonly string[]): Extract<Command, { kind: 'registry' }> {
  const command = parseArgs(['registry', ...args])
  if (command.kind !== 'registry') throw new Error('the parser did not produce a registry command')
  return command
}

/** A provider declaration a discovery can use. */
const provider = { id: 'omlx', protocol: 'openai' as const, baseUrl: 'http://127.0.0.1:8000/v1', credentialRef: 'OMLX_API_KEY' }

describe('the registry argument parser', () => {
  it('parses all four subcommands into one union', () => {
    expect(parseArgs(['registry', 'validate'])).toMatchObject({ kind: 'registry', sub: 'validate', json: false, write: false })
    expect(parseArgs(['registry', 'group', '--write', '--json'])).toMatchObject({ kind: 'registry', sub: 'group', write: true, json: true })
    expect(parseArgs(['registry', 'discover', '--provider', 'omlx'])).toMatchObject({ kind: 'registry', sub: 'discover', provider: 'omlx' })
  })

  it('collects the repeatable per-model flags', () => {
    const command = registryCommand([
      'generate', '--provider', 'omlx', '--from', 'models.json',
      '--capability', 'a=chat,tools', '--capability=b=chat', '--canonical', 'a=lab/a',
    ])
    expect(command.capability).toEqual(['a=chat,tools', 'b=chat'])
    expect(command.canonical).toEqual(['a=lab/a'])
  })

  it('refuses an unknown subcommand with a next command', () => {
    expect(() => parseArgs(['registry', 'fetch'])).toThrow(UsageError)
  })
})

describe('registry discover', () => {
  it('lists ids only, with the curation warning and no inferred capability', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'gemma-4-e4b-it-4bit', owned_by: 'omlx' }, { id: 'whisper-large-v3' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const report = await discoverProviderModels({
      provider,
      env: { OMLX_API_KEY: 'sk-local' },
      fetch: fetchMock as unknown as typeof fetch,
    })

    expect(report.models.map(model => model.id)).toEqual(['gemma-4-e4b-it-4bit', 'whisper-large-v3'])
    expect(report.capabilitiesInferred).toBe(false)
    expect(report.warning).toBe(DISCOVERY_WARNING)
    expect(JSON.stringify(report)).not.toContain('capabilities":')
    // That provider's own credential, and only in a header.
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-local')
    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://127.0.0.1:8000/v1/models')
  })

  it('refuses a provider with no endpoint', async () => {
    await expect(discoverProviderModels({ provider: { id: 'mock', protocol: 'openai' }, env: {} })).rejects.toBeInstanceOf(StartupError)
  })

  it('refuses a credential reference the environment does not hold', async () => {
    await expect(discoverProviderModels({ provider, env: {} })).rejects.toThrow(/OMLX_API_KEY/)
  })

  it('reports an upstream refusal as a structured diagnostic', async () => {
    const fetchMock = vi.fn(async () => new Response('no', { status: 401 }))
    await expect(discoverProviderModels({
      provider,
      env: { OMLX_API_KEY: 'sk-local' },
      fetch: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/401/)
  })
})

describe('registry generate', () => {
  /** A models.dev-shaped catalogue, cut to the fields the generator reads. */
  const catalogue = {
    omlx: {
      id: 'omlx',
      models: {
        'gemma-4-e4b-it-4bit': {
          id: 'gemma-4-e4b-it-4bit',
          type: 'chat',
          tool_call: true,
          reasoning: false,
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 131072, output: 8192 },
          canonical_model_id: 'google/gemma-4-e4b',
        },
        'text-embedding-3-small': {
          id: 'text-embedding-3-small',
          type: 'embedding',
          tool_call: false,
          reasoning: false,
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 8191 },
        },
      },
    },
  }

  it('reads the three `--from` shapes', () => {
    expect(parseDiscovered('{"provider":"omlx","models":[{"id":"a"},{"id":"b"}]}', 'x').ids).toEqual(['a', 'b'])
    expect(parseDiscovered('["a","b"]', 'x').ids).toEqual(['a', 'b'])
    expect(parseDiscovered('# commentary\na\n\nb\n', 'x').ids).toEqual(['a', 'b'])
    expect(() => parseDiscovered('', 'x')).toThrow(StartupError)
  })

  it('reads the models.dev catalogue: canonical id and stated capabilities', () => {
    const entries = parseCatalogue(catalogue, 'catalogue.json')
    const gemma = findCatalogueEntry(entries, 'omlx', 'gemma-4-e4b-it-4bit')
    expect(gemma?.canonicalId).toBe('google/gemma-4-e4b')
    expect(gemma?.capabilities).toEqual(['chat', 'tools', 'vision'])
    expect(gemma?.contextWindow).toBe(131072)
    const embedding = findCatalogueEntry(entries, 'omlx', 'text-embedding-3-small')
    expect(embedding?.capabilities).toEqual(['embedding'])
  })

  it('matches exactly, and scopes a provider entry', () => {
    const entries: CatalogueEntry[] = [{ ids: ['gpt-4o'], canonicalId: 'openai/gpt-4o', capabilities: ['chat'] }]
    expect(findCatalogueEntry(entries, 'any', 'gpt-4o-mini')).toBeUndefined()
    expect(findCatalogueEntry(entries, 'any', 'gpt-4o')?.canonicalId).toBe('openai/gpt-4o')
  })

  it('emits explicit capabilities and withholds what it cannot resolve', () => {
    const draft = buildDraft({
      provider: 'omlx',
      baseUrl: provider.baseUrl,
      ids: ['gemma-4-e4b-it-4bit', 'whisper-large-v3'],
      catalogue: parseCatalogue(catalogue, 'catalogue.json'),
      capabilitiesByModel: {},
      canonicalByModel: {},
    })
    expect(draft.models.map(model => model.id)).toEqual(['gemma-4-e4b-it-4bit'])
    expect(draft.models[0]?.capabilities).toEqual(['chat', 'tools', 'vision'])
    expect(draft.models[0]?.canonicalId).toBe('google/gemma-4-e4b')
    expect(draft.withheld).toEqual([{ id: 'whisper-large-v3', reason: expect.stringContaining('no catalogue entry') }])
    // The withheld entry is present as a comment, with its reason, and never as
    // a guessed capability.
    expect(draft.yaml).toContain('# withheld:')
    expect(draft.yaml).toContain('# - id: whisper-large-v3')
    expect(draft.yaml).toContain('#   capabilities: []')
    // The emitted model is uncommented and states its capabilities.
    expect(draft.yaml).toMatch(/^ {2}- id: gemma-4-e4b-it-4bit$/m)
    expect(draft.yaml).toContain('      - vision')
  })

  it('never guesses: a model with no catalogue entry and no flag is withheld', () => {
    const draft = buildDraft({
      provider: 'omlx',
      ids: ['mystery-model'],
      catalogue: [],
      capabilitiesByModel: {},
      canonicalByModel: {},
    })
    expect(draft.models).toEqual([])
    expect(draft.withheld[0]?.reason).toContain('no --capabilities flag')
    expect(draft.yaml).not.toMatch(/^- id: mystery-model$/m)
  })

  it('takes capabilities from the operator, which is an explicit source', () => {
    const draft = buildDraft({
      provider: 'omlx',
      ids: ['omlx-tts'],
      catalogue: [],
      capabilitiesByModel: {},
      defaultCapabilities: parseCapabilityList('chat', 'cli'),
      canonicalByModel: { 'omlx-tts': 'local/tts' },
    })
    expect(draft.models).toHaveLength(1)
    expect(draft.yaml).toContain('canonicalId: local/tts')
  })

  it('groups in first-appearance order', () => {
    const group = groupByCanonicalId([
      { id: 'a', canonicalId: 'lab/x' },
      { id: 'b', canonicalId: 'lab/y' },
      { id: 'c', canonicalId: 'lab/x' },
      { id: 'd' },
    ])
    expect(group.map(entry => entry.canonicalId)).toEqual(['lab/x', 'lab/y', undefined])
    expect(group[0]?.models.map(model => model.id)).toEqual(['a', 'c'])
  })

  it('rejects an unknown capability on the command line', () => {
    expect(() => parseCapabilityList('chat,telepathy', 'cli')).toThrow(StartupError)
  })

  it('writes a draft the loader accepts', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.json')
    const out = join(directory, 'registry.draft.yaml')
    await writeFile(from, JSON.stringify({ provider: 'omlx', models: [{ id: 'gemma-4-e4b-it-4bit' }] }))
    const { json } = capture()
    const code = await runRegistry(registryCommand([
      'generate', '--provider', 'omlx', '--from', from, '--out', out,
      '--base-url', provider.baseUrl, '--capabilities', 'chat', '--json',
    ]), join(directory, 'gateway.config.yaml'))
    expect(code).toBe(0)
    const result = json() as { models: Array<{ id: string }>; withheld: unknown[] }
    expect(result.models.map(model => model.id)).toEqual(['gemma-4-e4b-it-4bit'])
    expect(result.withheld).toEqual([])

    const loaded = loadRegistry(out)
    expect(loaded.models.map(model => model.id)).toEqual(['gemma-4-e4b-it-4bit'])
    expect(loaded.providers.map(entry => entry.id)).toEqual(['omlx'])
    expect(validateRegistryModel(loaded.models[0]!)).toBeUndefined()
    const text = await readFile(out, 'utf8')
    expect(text).toContain('Capabilities were NOT inferred')
  })

  it('exits non-zero when nothing could be emitted', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.txt')
    await writeFile(from, 'whisper-large-v3\n')
    capture()
    const code = await runRegistry(registryCommand(['generate', '--provider', 'omlx', '--from', from, '--base-url', provider.baseUrl]), join(directory, 'gateway.config.yaml'))
    expect(code).toBe(1)
  })
})

describe('registry group', () => {
  const document = [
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
    '    canonicalId: lab/y',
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

  it('reports the groups and the models that declare none', () => {
    const report = groupRegistry({
      models: [
        { id: 'a', canonicalId: 'lab/x', capabilities: ['chat'], targets: [{ provider: 'mock', weight: 1 }] },
        { id: 'b', capabilities: ['chat'], targets: [{ provider: 'mock', weight: 1 }] },
      ],
      providers: [{ id: 'mock', protocol: 'openai' }],
      path: '/tmp/registry.yaml',
      found: true,
    })
    expect(report.groups.map(group => group.canonicalId)).toEqual(['lab/x', null])
    expect(report.unresolved).toEqual(['b'])
    expect(report.written).toBe(false)
  })

  it('regroups the models array only under --write, and keeps the document', () => {
    const already = rewriteGroupedModels(document, 'registry.yaml')
    expect(already.reordered).toBe(true)
    const regrouped = rewriteGroupedModels(already.yaml, 'registry.yaml')
    expect(regrouped.reordered).toBe(false)

    const parsed = groupOrderOf(already.yaml)
    expect(parsed).toEqual(['a', 'c', 'b'])
  })

  it('rewrites a file in place and says so', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, document)
    const captured = capture()
    const code = await runRegistry(registryCommand(['group', '--registry', path, '--write', '--json']), join(directory, 'gateway.config.yaml'))
    expect(code).toBe(0)
    expect((captured.json() as { written: boolean }).written).toBe(true)
    expect(groupOrderOf(await readFile(path, 'utf8'))).toEqual(['a', 'c', 'b'])
  })

  it('does not touch the file without --write', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, document)
    capture()
    await runRegistry(registryCommand(['group', '--registry', path]), join(directory, 'gateway.config.yaml'))
    expect(await readFile(path, 'utf8')).toBe(document)
  })
})

/** Read the model ids straight from a dumped YAML document, in file order. */
function groupOrderOf(text: string): string[] {
  const ids: string[] = []
  let inModels = false
  for (const line of text.split('\n')) {
    if (line === 'models:') { inModels = true; continue }
    if (!inModels) continue
    const match = /^ {2}- id: (.+)$/.exec(line)
    if (match !== null) ids.push(match[1]!.trim())
  }
  return ids
}

describe('registry validate', () => {
  it('accepts the committed registry', () => {
    const loaded = loadRegistry(join(process.cwd(), 'config/registry.yaml'))
    const result = validateLoadedRegistry(loaded)
    expect(result.ok).toBe(true)
    expect(result.problems).toEqual([])
    // Two different groupings: the virtual-model catalogue and the reporting view.
    expect(result.canonicalGroups.map(group => group.canonicalId)).toEqual(['mock/chat', 'openai/gpt-4o'])
    expect(result.virtualModels).toEqual(['v_chat'])
  })

  it('reports a target that names an undeclared provider', () => {
    const result = validateLoadedRegistry({
      models: [{ id: 'm', capabilities: ['chat'], targets: [{ provider: 'nowhere', weight: 1 }] }],
      providers: [{ id: 'mock', protocol: 'openai' }],
      virtualModels: [],
      groups: [],
      path: '/tmp/registry.yaml',
      found: true,
    })
    expect(result.ok).toBe(false)
    expect(result.problems[0]?.reason).toContain('unknown provider "nowhere"')
  })

  it('reports a duplicate logical id', () => {
    const result = validateLoadedRegistry({
      models: [
        { id: 'm', capabilities: ['chat'], targets: [{ provider: 'mock', weight: 1 }] },
        { id: 'm', capabilities: ['chat'], targets: [{ provider: 'mock', weight: 1 }] },
      ],
      providers: [{ id: 'mock', protocol: 'openai' }],
      virtualModels: [],
      groups: [],
      path: '/tmp/registry.yaml',
      found: true,
    })
    expect(result.problems.some(problem => problem.reason.includes('more than once'))).toBe(true)
  })

  it('exits non-zero on a malformed document, with the structured diagnostic', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, 'version: 1\nmodels: nope\n')
    const captured = capture()
    const code = await runRegistry(registryCommand(['validate', '--registry', path, '--json']), join(directory, 'gateway.config.yaml'))
    expect(code).toBe(1)
    const result = captured.json() as { ok: boolean; error?: { cause: string; next: string } }
    expect(result.ok).toBe(false)
    expect(result.error?.cause).toBeDefined()
    expect(result.error?.next).toContain('registry validate')
  })

  it('validates a registry with no catalogue at all', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: only-model',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '',
    ].join('\n'))
    const captured = capture()
    const code = await runRegistry(registryCommand(['validate', '--registry', path, '--json']), join(directory, 'gateway.config.yaml'))
    expect(code).toBe(0)
    const result = captured.json() as { ok: boolean; found: boolean; unresolvedCanonical: string[] }
    expect(result.ok).toBe(true)
    expect(result.found).toBe(true)
    expect(result.unresolvedCanonical).toEqual(['only-model'])
  })

  it('prints the human summary, naming the declared virtual models', async () => {
    const captured = capture()
    const code = await runRegistry(
      registryCommand(['validate', '--registry', join(process.cwd(), 'config/registry.yaml')]),
      join(process.cwd(), 'config/gateway.config.yaml'),
    )
    expect(code).toBe(0)
    const text = captured.lines.join('\n')
    // A non-empty catalogue is listed by id beside the count.
    expect(text).toContain('virtualModels 1  (v_chat)')
    expect(text).toContain('canonical     2')
    expect(text).toContain('the registry would install')
  })
})

describe('registry virtual-models', () => {
  const document = [
    'version: 1',
    'providers:',
    '  - id: azure-us',
    '    protocol: openai',
    '  - id: azure-eu',
    '    protocol: openai',
    'models:',
    '  - id: gpt-4o',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: azure-us',
    '      - provider: azure-eu',
    '  - id: small',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: azure-us',
    'virtualModels:',
    '  - id: v_chat',
    '    upstreamRouting:',
    '      strategy: round_robin',
    '    maxAttempts: 3',
    '    models:',
    '      - model: gpt-4o',
    '        providers: [azure-eu, azure-us]',
    '      - model: small',
    '  - id: v_off',
    '    disabled: true',
    '    models:',
    '      - model: small',
    '',
  ].join('\n')

  /** Write the fixture and return its path. */
  async function registryFile(): Promise<string> {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, document)
    return path
  }

  it('parses list and show without disturbing the singular group', () => {
    expect(parseArgs(['registry', 'virtual-models'])).toMatchObject({ kind: 'registry', sub: 'virtual-models', action: 'list' })
    expect(parseArgs(['registry', 'virtual-models', 'list', '--json'])).toMatchObject({ sub: 'virtual-models', action: 'list', json: true })
    expect(parseArgs(['registry', 'virtual-models', 'show', 'v_chat'])).toMatchObject({ sub: 'virtual-models', action: 'show', virtualModel: 'v_chat' })
    expect(parseArgs(['registry', 'group', '--write'])).toMatchObject({ sub: 'group', write: true })
    expect(() => parseArgs(['registry', 'virtual-models', 'show'])).toThrow(UsageError)
    expect(() => parseArgs(['registry', 'virtual-models', 'wat'])).toThrow(UsageError)
  })

  it('parses `registry groups` as the deprecated alias, marked as such', () => {
    expect(parseArgs(['registry', 'groups', 'show', 'v_chat'])).toMatchObject({
      sub: 'virtual-models',
      action: 'show',
      virtualModel: 'v_chat',
      deprecated: true,
    })
    expect(parseArgs(['registry', 'virtual-models'])).not.toHaveProperty('deprecated')
  })

  it('lists the ids, members, providers, strategy, disabled flag and maxAttempts', async () => {
    const path = await registryFile()
    const captured = capture()
    const code = await runRegistry(registryCommand(['virtual-models', 'list', '--registry', path, '--json']), join(dirname(path), 'gateway.config.yaml'))
    expect(code).toBe(0)
    const result = captured.json() as {
      virtualModels: Array<{
        id: string
        models: string[]
        providers: string[]
        strategy: string
        disabled: boolean
        maxAttempts: number
        maxAttemptsDeclared: boolean
      }>
    }
    expect(result.virtualModels.map(virtualModel => virtualModel.id)).toEqual(['v_chat', 'v_off'])
    expect(result.virtualModels[0]).toEqual({
      id: 'v_chat',
      models: ['gpt-4o', 'small'],
      providers: ['azure-eu', 'azure-us'],
      strategy: 'round_robin',
      disabled: false,
      maxAttempts: 3,
      maxAttemptsDeclared: true,
    })
    expect(result.virtualModels[1]?.disabled).toBe(true)
    expect(result.virtualModels[1]?.strategy).toBe('disabled')
    // No declared cap: the default is the eligible pair count, capped at 10.
    expect(result.virtualModels[1]?.maxAttempts).toBe(1)
    expect(result.virtualModels[1]?.maxAttemptsDeclared).toBe(false)
  })

  it('shows one virtual model with its pairs in admin order', async () => {
    const path = await registryFile()
    const captured = capture()
    const code = await runRegistry(registryCommand(['virtual-models', 'show', 'v_chat', '--registry', path, '--json']), join(dirname(path), 'gateway.config.yaml'))
    expect(code).toBe(0)
    const result = captured.json() as {
      virtualModel: { entries: Array<{ model: string; providers: string[] }>; pairs: string[] }
    }
    // The provider list is the admin's order, not the model's target order.
    expect(result.virtualModel.entries).toEqual([
      { model: 'gpt-4o', providers: ['azure-eu', 'azure-us'] },
      { model: 'small', providers: ['azure-us'] },
    ])
    expect(result.virtualModel.pairs).toEqual(['azure-eu/gpt-4o', 'azure-us/gpt-4o', 'azure-us/small'])
  })

  it('refuses an unknown virtual model with the catalogue as the next step', async () => {
    const path = await registryFile()
    capture()
    const failure = await runRegistry(registryCommand(['virtual-models', 'show', 'v_gone', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(StartupError)
    expect((failure as StartupError).diagnostic.cause).toContain('no virtual model "v_gone"')
    expect((failure as StartupError).diagnostic.next).toBe('aifudogs registry virtual-models list')
  })

  it('warns on stderr for the deprecated `registry groups` spelling', async () => {
    const path = await registryFile()
    const captured = capture()
    const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const code = await runRegistry(registryCommand(['groups', 'list', '--registry', path, '--json']), join(dirname(path), 'gateway.config.yaml'))
    expect(code).toBe(0)
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('deprecated'))
    expect((captured.json() as { virtualModels: Array<{ id: string }> }).virtualModels.map(entry => entry.id))
      .toEqual(['v_chat', 'v_off'])
  })

  it('prints the catalogue for a human, marking disabled VMs and the derived cap', async () => {
    const path = await registryFile()
    const captured = capture()
    const code = await runRegistry(registryCommand(['virtual-models', 'list', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
    expect(code).toBe(0)
    const text = captured.lines.join('\n')
    // A live VM: the check mark, its provider order and the declared cap.
    expect(text).toContain('✓ v_chat  ·  2 model(s)  ·  providers azure-eu, azure-us  ·  round_robin  ·  maxAttempts 3')
    expect(text).toContain('    gpt-4o, small')
    // A disabled VM: the stop mark, the derived cap and the default annotation.
    expect(text).toContain('✗ disabled v_off  ·  1 model(s)  ·  providers azure-us  ·  disabled  ·  maxAttempts 1 (default: eligible pairs)')
    expect(text).toContain('    small')
  })

  it('says a registry with no virtual models declares none', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '',
    ].join('\n'))
    const captured = capture()
    const code = await runRegistry(registryCommand(['virtual-models', 'list', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
    expect(code).toBe(0)
    expect(captured.lines.join('\n')).toContain('no virtual models: one is declared under `virtualModels:` in registry.yaml')
  })

  it('prints one virtual model and its pairs for a human', async () => {
    const path = await registryFile()
    const captured = capture()
    const code = await runRegistry(registryCommand(['virtual-models', 'show', 'v_chat', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
    expect(code).toBe(0)
    const text = captured.lines.join('\n')
    expect(text).toContain('✓ v_chat  ·  round_robin  ·  maxAttempts 3  ·')
    expect(text).toContain('  gpt-4o  →  azure-eu, azure-us')
    expect(text).toContain('  small  →  azure-us')
    expect(text).toContain('  pairs (admin order): azure-eu/gpt-4o, azure-us/gpt-4o, azure-us/small')

    const off = capture()
    const disabled = await runRegistry(registryCommand(['virtual-models', 'show', 'v_off', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
    expect(disabled).toBe(0)
    const offText = off.lines.join('\n')
    expect(offText).toContain('✗ disabled v_off  ·  disabled  ·  maxAttempts 1 (default: eligible pairs)')
  })

  it('refuses a `show` with no id before reading the registry', async () => {
    const path = await registryFile()
    capture()
    const command = { ...registryCommand(['virtual-models', 'show', 'v_chat', '--registry', path]), virtualModel: undefined }
    await expect(runRegistry(command, join(dirname(path), 'gateway.config.yaml')))
      .rejects.toThrow(/virtual-models show <id> is required/)
  })

  it('names "no virtual models" when the registry declares none and the id is unknown', async () => {
    const directory = await workspace()
    const path = join(directory, 'registry.yaml')
    await writeFile(path, [
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      '',
    ].join('\n'))
    capture()
    const failure = await runRegistry(registryCommand(['virtual-models', 'show', 'v_gone', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(StartupError)
    expect((failure as StartupError).diagnostic.received).toBe('no virtual models')
  })

  it('names the virtual models a registry does declare when the id is unknown', async () => {
    const path = await registryFile()
    capture()
    const failure = await runRegistry(registryCommand(['virtual-models', 'show', 'v_gone', '--registry', path]), join(dirname(path), 'gateway.config.yaml'))
      .catch((error: unknown) => error)
    expect((failure as StartupError).diagnostic.received).toBe('v_chat, v_off')
  })
})

describe('registry generate id grammar', () => {
  it('slugs a slash-bearing provider id and keeps the vendor id on the target', async () => {
    const directory = await workspace()
    const from = join(directory, 'models.json')
    const out = join(directory, 'registry.yaml')
    await writeFile(from, JSON.stringify([{ id: 'MiniMaxAI/MiniMax-M3' }]))
    const captured = capture()
    const code = await runRegistry(registryCommand([
      'generate', '--provider', 'omlx', '--from', from, '--out', out,
      '--base-url', provider.baseUrl, '--capabilities', 'chat', '--json',
    ]), join(directory, 'gateway.config.yaml'))
    expect(code).toBe(0)
    const result = captured.json() as {
      models: Array<{ id: string; providerModel: string; targets: Array<{ model: string }> }>
      mapping: Array<{ from: string; to: string }>
    }
    expect(result.models.map(model => model.id)).toEqual(['minimaxai-minimax-m3'])
    expect(result.models[0]?.providerModel).toBe('MiniMaxAI/MiniMax-M3')
    expect(result.models[0]?.targets[0]?.model).toBe('MiniMaxAI/MiniMax-M3')
    expect(result.mapping).toEqual([{ from: 'MiniMaxAI/MiniMax-M3', to: 'minimaxai-minimax-m3' }])

    // What it writes is what the loader accepts: a slash-free id, one address.
    const loaded = loadRegistry(out)
    expect(loaded.models[0]?.id).toBe('minimaxai-minimax-m3')
    expect(validateRegistryModel(loaded.models[0]!)).toBeUndefined()
    const text = await readFile(out, 'utf8')
    expect(text).toContain('MiniMaxAI/MiniMax-M3 -> minimaxai-minimax-m3')
  })
})
