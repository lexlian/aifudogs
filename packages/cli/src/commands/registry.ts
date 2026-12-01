// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs registry` — discovery, generation, grouping, virtual models,
 * validation.
 *
 * Five subcommands over one artifact. The split follows the prior art every
 * gateway converged on: **discovery** asks a provider what it serves with that
 * provider's own credential, **generation** turns the listing plus an optional
 * catalogue into a draft, **grouping** reports the `canonicalId` view,
 * **virtual-models** lists the callable v3 catalogue, and **validation** runs
 * the checks the registry's own bundle swap will run.
 *
 * The rule that holds the family together: a capability and a `canonicalId`
 * come from the catalogue or the operator, **never** from the provider's model
 * list (D71). `discover` therefore prints ids and a warning;
 * `generate` withholds a model it cannot describe and states the reason.
 *
 * Exactly one of the file and the control plane owns a registry generation;
 * this command only ever touches the file.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CORE_SCHEMA, load } from 'js-yaml'
import type { ModelCapability, ModelProvider } from '@aifudogs/gateway-registry'
import { UsageError } from '../args.ts'
import type { Command } from '../args.ts'
import { StartupError } from '../diagnostics.ts'
import { printJson } from '../output.ts'
import { loadRegistry, registryPathFor } from '../registry-config.ts'
import type { LoadedRegistry } from '../registry-config.ts'
import { DISCOVERY_WARNING, discoverProviderModels } from './registry-discover.ts'
import type { DiscoveryReport } from './registry-discover.ts'
import {
  buildDraft,
  parseCapabilityList,
  parseCatalogue,
  parseDiscovered,
} from './registry-generate.ts'
import type { DraftRegistry } from './registry-generate.ts'
import { groupRegistry, rewriteGroupedModels } from './registry-group.ts'
import type { GroupingResult } from './registry-group.ts'
import { listVirtualModels, showVirtualModel } from './registry-virtual-models.ts'
import type { VirtualModelList, VirtualModelShow } from './registry-virtual-models.ts'
import { validateLoadedRegistry } from './registry-validate.ts'
import type { RegistryValidation } from './registry-validate.ts'

/** The registry subcommand's shape. */
export type RegistryCommand = Extract<Command, { kind: 'registry' }>

/** The registry path the command operates on. */
function registryPathOf(command: RegistryCommand, configPath: string): string {
  return command.registry === undefined ? registryPathFor(configPath) : resolve(command.registry)
}

/** Read the registry through the one loader, keeping its parse/shape errors intact. */
function readRegistry(path: string): LoadedRegistry {
  return loadRegistry(path)
}

/** Resolve one provider declaration, with an endpoint override. */
function providerOf(loaded: LoadedRegistry, id: string, baseUrl?: string): ModelProvider | undefined {
  const declared = loaded.providers.find(provider => provider.id === id)
  if (declared === undefined) {
    return baseUrl === undefined ? undefined : { id, protocol: 'openai', baseUrl }
  }
  return baseUrl === undefined ? declared : { ...declared, baseUrl }
}

/** A usage failure naming the command that would work. */
function needs(flag: string, next: string): UsageError {
  return new UsageError(`registry: ${flag} is required`, next)
}

/** Wrap a file read in the structured diagnostic the CLI uses. */
function readText(path: string, next: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw new StartupError({
      stage: 'config',
      cause: 'the file could not be read',
      path,
      expected: 'a readable file',
      received: error instanceof Error ? error.message : String(error),
      next,
    })
  }
}

/**
 * Run one `registry` subcommand.
 * @param command - the parsed command.
 * @param configPath - the resolved deployment config the registry sits beside.
 * @returns the process exit code.
 */
export async function runRegistry(command: RegistryCommand, configPath: string): Promise<number> {
  const path = registryPathOf(command, configPath)
  switch (command.sub) {
    case 'discover':
      return runDiscover(command, path)
    case 'generate':
      return runGenerate(command, path)
    case 'group':
      return runGroup(command, path)
    case 'virtual-models':
      return runVirtualModels(command, path)
    case 'validate':
      return runValidate(command, path)
  }
}

/**
 * `registry discover --provider <id>`.
 *
 * The provider is looked up in `registry.yaml` first, because its
 * `credentialRef` is what makes the call "that provider's own credential". An
 * endpoint override exists so a provider can be discovered **before** it is
 * written down, which is the normal order of operations.
 */
async function runDiscover(command: RegistryCommand, path: string): Promise<number> {
  const id = command.provider
  if (id === undefined || id.length === 0) {
    throw needs('--provider <id>', 'aifudogs registry discover --provider omlx')
  }
  const loaded = readRegistry(path)
  const provider = providerOf(loaded, id, command.baseUrl)
  if (provider === undefined) {
    throw new StartupError({
      stage: 'config',
      cause: `the registry declares no provider "${id}"`,
      path: loaded.path,
      expected: `providers[] with id "${id}"`,
      received: loaded.providers.map(entry => entry.id).join(', ') || 'no providers',
      resolvedConfig: loaded.path,
      next: `add providers.${id} to registry.yaml, or pass --base-url`,
    })
  }
  const report = await discoverProviderModels({
    provider,
    ...(command.credentialRef !== undefined ? { credentialRef: command.credentialRef } : {}),
  })
  if (command.json) {
    printJson(report)
  } else {
    printDiscovery(report)
  }
  return 0
}

/** Print a discovery for a human. */
function printDiscovery(report: DiscoveryReport): void {
  const label = report.credentialRef === undefined ? 'no credential' : `credential ${report.credentialRef}`
  console.log(`${report.provider} · ${report.baseUrl} · ${label} · ${report.models.length} model(s)`)
  for (const model of report.models) {
    console.log(`  ${model.id}${model.ownedBy === undefined ? '' : `  (owned_by ${model.ownedBy})`}`)
  }
  console.log(`! ${report.warning}`)
}

/** Parse repeated `--capability id=chat,tools` and `--canonical id=canonicalId`. */
function assignments<T>(values: readonly string[], flag: string, map: (value: string) => T): Map<string, T> {
  const result = new Map<string, T>()
  for (const value of values) {
    const at = value.indexOf('=')
    if (at <= 0 || at === value.length - 1) {
      throw new UsageError(`registry: ${flag} expects ID=VALUE, got "${value}"`, `aifudogs registry generate ${flag} <id>=<value>`)
    }
    result.set(value.slice(0, at), map(value.slice(at + 1)))
  }
  return result
}

/** Read the optional catalogue. */
function readCatalogue(path: string | undefined): ReturnType<typeof parseCatalogue> {
  if (path === undefined) return []
  const resolved = resolve(path)
  const text = readText(resolved, `aifudogs registry generate --catalogue ${resolved}`)
  let parsed: unknown
  try {
    parsed = load(text, { schema: CORE_SCHEMA, filename: resolved })
  } catch (error) {
    throw new StartupError({
      stage: 'config',
      cause: 'the catalogue is not valid YAML or JSON',
      path: resolved,
      expected: 'a "models" array or a models.dev api.json',
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: resolved,
      next: 'aifudogs registry generate --catalogue catalogue.json',
    })
  }
  return parseCatalogue(parsed, resolved)
}

/** `registry generate`. */
function runGenerate(command: RegistryCommand, path: string): number {
  const providerId = command.provider
  if (providerId === undefined || providerId.length === 0) {
    throw needs('--provider <id>', 'aifudogs registry generate --provider omlx --from models.json')
  }
  const from = command.from
  if (from === undefined) {
    throw needs('--from <file>', `aifudogs registry discover --provider ${providerId} --json > models.json && aifudogs registry generate --provider ${providerId} --from models.json`)
  }
  const fromPath = resolve(from)
  const discovered = parseDiscovered(readText(fromPath, `aifudogs registry discover --provider ${providerId} --json > ${fromPath}`), fromPath)
  const loaded = readRegistry(path)
  const provider = providerOf(loaded, providerId, command.baseUrl)

  const capabilitiesByModel: Record<string, readonly ModelCapability[]> = {}
  for (const [id, value] of assignments(command.capability, '--capability', entry => parseCapabilityList(entry, fromPath))) {
    capabilitiesByModel[id] = value
  }
  const canonicalByModel: Record<string, string> = {}
  for (const [id, value] of assignments(command.canonical, '--canonical', entry => entry)) canonicalByModel[id] = value

  const draft = buildDraft({
    provider: providerId,
    ...(provider?.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
    ids: discovered.ids,
    catalogue: readCatalogue(command.catalogue),
    capabilitiesByModel,
    ...(command.capabilities !== undefined ? { defaultCapabilities: parseCapabilityList(command.capabilities, fromPath) } : {}),
    canonicalByModel,
  })

  const out = command.out === undefined ? undefined : resolve(command.out)
  if (out !== undefined) writeFileSync(out, draft.yaml, 'utf8')

  if (command.json) printJson({ ok: draft.models.length > 0, ...(out !== undefined ? { out } : {}), ...draft })
  else printDraft(draft, out)
  return draft.models.length > 0 ? 0 : 1
}

/** Print a draft for a human. */
function printDraft(draft: DraftRegistry, out: string | undefined): void {
  if (out === undefined) {
    console.log(draft.yaml)
    return
  }
  console.log(`${out}: ${draft.models.length} model(s) emitted, ${draft.withheld.length} withheld`)
  for (const entry of draft.mapping) console.log(`  id ${entry.from} → ${entry.to} (vendor id kept on targets[].model)`)
  for (const model of draft.withheld) console.log(`  withheld ${model.id}: ${model.reason}`)
}

/** `registry group`. */
function runGroup(command: RegistryCommand, path: string): number {
  const loaded = readRegistry(path)
  let result: GroupingResult = groupRegistry(loaded)
  if (command.write) {
    if (!loaded.found) {
      throw new UsageError(`registry: there is no ${loaded.path} to rewrite`, 'aifudogs registry generate --provider omlx --from models.json')
    }
    const rewritten = rewriteGroupedModels(readFileSync(loaded.path, 'utf8'), loaded.path)
    if (rewritten.reordered) writeFileSync(loaded.path, rewritten.yaml, 'utf8')
    result = { ...result, written: rewritten.reordered, reordered: rewritten.reordered }
  }
  if (command.json) printJson(result)
  else printGroups(result)
  return 0
}

/** Print a grouping for a human. */
function printGroups(result: GroupingResult): void {
  console.log(`${result.path}${result.found ? '' : ' (absent: the built-in mock registry)'}`)
  for (const group of result.groups) {
    const heading = group.canonicalId ?? '— no canonicalId (declare one, D71)'
    console.log(`\n${heading}  ·  ${group.members.length} model(s)`)
    for (const member of group.members) {
      const targets = member.targets.map(target => `${target.provider}${target.model === undefined ? '' : `:${target.model}`}`).join(', ')
      console.log(`  ${member.id}  →  ${targets}`)
    }
  }
  if (result.written) console.log(`\nrewrote ${result.path}: models are now grouped by canonicalId (comments are not preserved)`)
  else if (result.reordered) console.log('\nthe file is not grouped; run with --write to rewrite it')
  else if (result.unresolved.length > 0) console.log(`\n${result.unresolved.length} model(s) declare no canonicalId`)
}

/**
 * `registry virtual-models list|show` — the callable catalogue.
 *
 * Distinct from `registry group` (singular), which groups models by
 * `canonicalId` for reporting. A virtual model here is an address and a
 * provider order; a `canonicalId` group is not callable at all.
 *
 * `registry groups` is the deprecated v2 spelling: it does the same work and
 * says so on stderr, so a script keeps running while its author is told.
 */
function runVirtualModels(command: RegistryCommand, path: string): number {
  if (command.deprecated === true) {
    console.error('! `registry groups` is deprecated; use `aifudogs registry virtual-models`')
  }
  const loaded = readRegistry(path)
  if (command.action === 'show') {
    const id = command.virtualModel
    if (id === undefined || id.length === 0) {
      throw needs('registry virtual-models show <id>', 'aifudogs registry virtual-models list')
    }
    const result = showVirtualModel(loaded, id)
    if (result === undefined) {
      throw new StartupError({
        stage: 'config',
        cause: `the registry declares no virtual model "${id}"`,
        path: loaded.path,
        expected: 'a virtual-model id from `aifudogs registry virtual-models list`',
        received: loaded.virtualModels.map(virtualModel => virtualModel.id).join(', ') || 'no virtual models',
        resolvedConfig: loaded.path,
        next: 'aifudogs registry virtual-models list',
      })
    }
    if (command.json) printJson(result)
    else printVirtualModelShow(result)
    return 0
  }
  const result = listVirtualModels(loaded)
  if (command.json) printJson(result)
  else printVirtualModelList(result)
  return 0
}

/** Print the virtual-model catalogue for a human. */
function printVirtualModelList(result: VirtualModelList): void {
  console.log(`${result.path}${result.found ? '' : ' (absent: the built-in mock registry)'}`)
  if (result.virtualModels.length === 0) {
    console.log('no virtual models: one is declared under `virtualModels:` in registry.yaml')
    return
  }
  for (const virtualModel of result.virtualModels) {
    const mark = virtualModel.disabled ? '✗ disabled' : '✓'
    const cap = virtualModel.maxAttemptsDeclared ? '' : ' (default: eligible pairs)'
    console.log(`${mark} ${virtualModel.id}  ·  ${virtualModel.models.length} model(s)  ·  providers ${virtualModel.providers.join(', ') || '(none)'}  ·  ${virtualModel.strategy}  ·  maxAttempts ${virtualModel.maxAttempts}${cap}`)
    console.log(`    ${virtualModel.models.join(', ')}`)
  }
}

/** Print one virtual model and its resolved pairs for a human. */
function printVirtualModelShow(result: VirtualModelShow): void {
  const virtualModel = result.virtualModel
  const cap = virtualModel.maxAttemptsDeclared ? '' : ' (default: eligible pairs)'
  console.log(`${virtualModel.disabled ? '✗ disabled' : '✓'} ${virtualModel.id}  ·  ${virtualModel.strategy}  ·  maxAttempts ${virtualModel.maxAttempts}${cap}  ·  ${result.path}`)
  for (const entry of virtualModel.entries) {
    console.log(`  ${entry.model}  →  ${entry.providers.join(', ') || '(no provider)'}`)
  }
  console.log(`  pairs (admin order): ${virtualModel.pairs.join(', ') || '(none)'}`)
}

/** `registry validate`. */
function runValidate(command: RegistryCommand, path: string): number {
  let result: RegistryValidation
  try {
    const loaded = readRegistry(path)
    result = validateLoadedRegistry(loaded)
  } catch (error) {
    if (!(error instanceof StartupError)) throw error
    result = {
      ok: false,
      path: resolve(path),
      found: existsSync(resolve(path)),
      providers: [],
      models: 0,
      virtualModels: [],
      canonicalGroups: [],
      unresolvedCanonical: [],
      problems: [],
      error: error.diagnostic,
    }
  }
  if (command.json) printJson(result)
  else printValidation(result)
  return result.ok ? 0 : 1
}

/** Print a validation for a human. */
function printValidation(result: RegistryValidation): void {
  console.log(`${result.ok ? '✓' : '✗'} ${result.path}`)
  console.log(`  found         ${result.found ? 'yes' : 'no (the built-in mock registry)'}`)
  console.log(`  providers     ${result.providers.length}${result.providers.length === 0 ? '' : `  (${result.providers.join(', ')})`}`)
  console.log(`  models        ${result.models}`)
  console.log(`  virtualModels ${result.virtualModels.length}${result.virtualModels.length === 0 ? '' : `  (${result.virtualModels.join(', ')})`}`)
  console.log(`  canonical     ${result.canonicalGroups.length}  (the canonicalId reporting view)`)
  if (result.unresolvedCanonical.length > 0) {
    console.log(`  ! ${result.unresolvedCanonical.length} model(s) declare no canonicalId: ${result.unresolvedCanonical.join(', ')}`)
  }
  if (result.error !== undefined) {
    console.log(`\n${result.error.stage}: ${result.error.cause}`)
    if (result.error.path !== undefined) console.log(`  path     ${result.error.path}`)
    if (result.error.expected !== undefined) console.log(`  expected ${result.error.expected}`)
    if (result.error.received !== undefined) console.log(`  received ${result.error.received}`)
    console.log(`  next: ${result.error.next}`)
    return
  }
  for (const problem of result.problems) console.log(`  ✗ ${problem.model}: ${problem.reason}`)
  if (result.ok) console.log('\nthe registry would install')
  else console.log(`\n${result.problems.length} problem(s): the registry would be rejected`)
}

/** The discovery warning, re-exported for the console's copy of the rule. */
export { DISCOVERY_WARNING }
