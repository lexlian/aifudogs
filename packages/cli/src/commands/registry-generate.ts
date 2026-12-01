// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs registry generate` — a draft `registry.yaml` from a discovery.
 *
 * The command is deliberately **not** a guesser. It joins two inputs:
 *
 * 1. the ids one provider listed (`registry discover`, or any file of ids);
 * 2. an **optional** pinned catalogue in the models.dev shape.
 *
 * From those it can state a model's `canonicalId` and capabilities — the two
 * facts a provider's model list never carries (D71). Everything else
 * (weight, region, health, price) is the operator's or the defaults.
 *
 * A model whose capabilities cannot be resolved is **withheld**, not emitted
 * with a plausible default: it appears at the end of the draft as a commented
 * entry with the reason it was withheld. That is the same rule as the price
 * catalogue's skipped-with-reason list, and it is what makes the draft safe to
 * commit: every installed model has a declared capability.
 *
 * The catalogue is optional by decision (D71). With no catalogue the command
 * still works when the operator passes `--capabilities` (or a per-model
 * `--capability`), and a registry with no catalogue entries validates.
 */

import { dump } from 'js-yaml'
import type { ModelCapability } from '@aifudogs/gateway-registry'
import { REGISTRY_CAPABILITIES } from '../registry-config.ts'
import { StartupError } from '../diagnostics.ts'
import { isRecord } from '../record.ts'

/** A failure in one of the command's input files. */
function inputError(path: string, cause: string, expected: string, received: string, next: string): StartupError {
  return new StartupError({ stage: 'config', cause, path, expected, received, resolvedConfig: path, next })
}

/** The ids a `--from` file carries. */
export interface DiscoveredList {
  /** The provider the list came from, when the file names one. */
  readonly provider?: string
  /** The ids, in file order. */
  readonly ids: readonly string[]
}

/** Read a string field, or `undefined`. */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Read an id from one listing entry (`{id}` or a bare string). */
function idOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined
  return isRecord(value) ? stringOf(value.id) : undefined
}

/**
 * Parse a `--from` file.
 *
 * Three shapes are accepted because three producers exist: the `discover
 * --json` document, the provider's raw `/models` body, and a plain list of
 * ids — one per line or a JSON array. Refusing the last two would make the
 * command unusable without piping two commands together.
 * @param text - the file's contents.
 * @param path - the file, for the diagnostic.
 * @returns the ids and the provider, when the document names one.
 * @throws {StartupError} when the document is neither shape.
 */
export function parseDiscovered(text: string, path: string): DiscoveredList {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    throw inputError(path, 'the discovered list is empty', 'at least one model id', 'an empty file', 'aifudogs registry discover --provider <id> --json > models.json')
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw inputError(path, 'the discovered list is not valid JSON', 'a JSON document', error instanceof Error ? error.message : String(error), `aifudogs registry generate --from ${path} --provider <id>`)
    }
    if (Array.isArray(parsed)) {
      const ids = parsed.map(idOf).filter((id): id is string => id !== undefined)
      return { ids }
    }
    if (isRecord(parsed)) {
      const listing = parsed.models ?? parsed.data
      if (!Array.isArray(listing)) {
        throw inputError(path, 'the discovered list names no models', 'a "models" or "data" array', Object.keys(parsed).join(', '), 'aifudogs registry discover --provider <id> --json > models.json')
      }
      const ids = listing.map(idOf).filter((id): id is string => id !== undefined)
      const provider = stringOf(parsed.provider)
      return { ids, ...(provider !== undefined ? { provider } : {}) }
    }
  }
  const ids = trimmed.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith('#'))
  return { ids }
}

/** One catalogue entry, in the shape the generator needs. */
export interface CatalogueEntry {
  /** The upstream ids this entry matches, matched exactly. */
  readonly ids: readonly string[]
  /** The provider id, for a provider-scoped entry. */
  readonly provider?: string
  /** The grouping key (D71). */
  readonly canonicalId?: string
  /**
   * The capabilities the catalogue **states**. Absent means the catalogue
   * says nothing usable — the generator withholds the model instead of
   * inventing one.
   */
  readonly capabilities?: readonly ModelCapability[]
  /** The context window, when stated (informational; the registry has no field). */
  readonly contextWindow?: number
  /** The modalities, when stated (informational). */
  readonly modalities?: { readonly input: readonly string[]; readonly output: readonly string[] }
  /** Why the entry yielded no capability, for the withheld entry's reason. */
  readonly capabilityAbsent?: string
}

/** Collect the capabilities an explicit list names, rejecting an unknown one. */
function capabilityList(value: unknown, where: string, path: string): readonly ModelCapability[] {
  if (!Array.isArray(value)) {
    throw inputError(path, `the catalogue entry ${where} has a malformed capability list`, 'an array of capabilities', typeof value, 'edit the catalogue entry')
  }
  const capabilities: ModelCapability[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(REGISTRY_CAPABILITIES as readonly string[]).includes(entry)) {
      throw inputError(path, `the catalogue entry ${where} names an unknown capability`, REGISTRY_CAPABILITIES.join('|'), String(entry), 'edit the catalogue entry')
    }
    if (!capabilities.includes(entry as ModelCapability)) capabilities.push(entry as ModelCapability)
  }
  return capabilities
}

/** Parse a `chat,tools` list from the command line. */
export function parseCapabilityList(value: string, path: string): readonly ModelCapability[] {
  const capabilities = value.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0)
  for (const capability of capabilities) {
    if (!(REGISTRY_CAPABILITIES as readonly string[]).includes(capability)) {
      throw inputError(path, `"${capability}" is not a registry capability`, REGISTRY_CAPABILITIES.join('|'), capability, 'aifudogs registry generate --capabilities chat')
    }
  }
  return capabilities as ModelCapability[]
}

/** Read a modalities block. */
function modalitiesOf(value: unknown): CatalogueEntry['modalities'] {
  if (!isRecord(value)) return undefined
  const input = Array.isArray(value.input) ? value.input.filter((entry): entry is string => typeof entry === 'string') : []
  const output = Array.isArray(value.output) ? value.output.filter((entry): entry is string => typeof entry === 'string') : []
  if (input.length === 0 && output.length === 0) return undefined
  return { input, output }
}

/**
 * Derive capabilities from a **models.dev** entry.
 *
 * Every fact used here is stated by the catalogue: `type: embedding`,
 * `tool_call`, `reasoning`, and an image input modality. A models.dev entry
 * with none of those is a text-completion model and contributes `chat`, which
 * is the catalogue's own `type` default (only embeddings are marked).
 */
function deriveCapabilities(entry: Record<string, unknown>): readonly ModelCapability[] {
  if (entry.type === 'embedding') return ['embedding']
  const capabilities: ModelCapability[] = ['chat']
  if (entry.tool_call === true) capabilities.push('tools')
  if (entry.reasoning === true) capabilities.push('reasoning')
  const modalities = modalitiesOf(entry.modalities)
  if (modalities?.input.includes('image') === true) capabilities.push('vision')
  return capabilities
}

/**
 * Parse the optional catalogue.
 *
 * Two shapes are accepted:
 *
 * - the canonical one — `{ models: [{ ids, canonicalId, capabilities, … }] }`;
 * - models.dev's `api.json` — `{ [providerId]: { models: { [modelId]: {…} } } }`,
 *   where `canonical_model_id` is the grouping key and the capability booleans
 *   are the catalogue's own statements.
 * @param value - the parsed document.
 * @param path - the file, for the diagnostic.
 * @returns the entries.
 * @throws {StartupError} when the document is neither shape.
 */
export function parseCatalogue(value: unknown, path: string): CatalogueEntry[] {
  if (!isRecord(value)) {
    throw inputError(path, 'the catalogue is not a mapping', 'a "models" array or a models.dev api.json', typeof value, 'aifudogs registry generate --catalogue catalogue.json')
  }
  const entries: CatalogueEntry[] = []

  if (Array.isArray(value.models)) {
    for (const [index, raw] of value.models.entries()) {
      if (!isRecord(raw)) {
        throw inputError(path, `the catalogue entry models[${index}] is not a mapping`, 'a catalogue entry', typeof raw, 'edit the catalogue entry')
      }
      const ids = [
        ...(Array.isArray(raw.ids) ? raw.ids.filter((entry): entry is string => typeof entry === 'string') : []),
        ...(stringOf(raw.id) !== undefined ? [stringOf(raw.id)!] : []),
      ]
      if (ids.length === 0) {
        throw inputError(path, `the catalogue entry models[${index}] names no id`, 'a non-empty "ids" list or an "id"', 'none', 'edit the catalogue entry')
      }
      const declared = raw.capabilities === undefined ? undefined : capabilityList(raw.capabilities, `models[${index}]`, path)
      const limit = isRecord(raw.limit) ? raw.limit : undefined
      const contextWindow = typeof raw.contextWindow === 'number' ? raw.contextWindow : typeof limit?.context === 'number' ? limit.context : undefined
      const modalities = modalitiesOf(raw.modalities)
      entries.push({
        ids,
        ...(stringOf(raw.provider) !== undefined ? { provider: stringOf(raw.provider)! } : {}),
        ...(stringOf(raw.canonicalId) !== undefined ? { canonicalId: stringOf(raw.canonicalId)! } : {}),
        ...(declared !== undefined && declared.length > 0 ? { capabilities: declared } : {}),
        ...(declared !== undefined && declared.length === 0 ? { capabilityAbsent: 'the catalogue entry declares an empty capability list' } : {}),
        ...(declared === undefined ? { capabilityAbsent: 'the catalogue entry declares no capabilities' } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(modalities !== undefined ? { modalities } : {}),
      })
    }
    return entries
  }

  // models.dev: a map of providers, each with a map of models.
  const providerEntries = Object.entries(value).filter(([, provider]) => (
    isRecord(provider) && isRecord((provider as Record<string, unknown>).models)
  ))
  if (providerEntries.length === 0) {
    throw inputError(path, 'the catalogue is neither a "models" array nor a models.dev api.json', 'a "models" array or a provider map', Object.keys(value).slice(0, 5).join(', '), 'aifudogs registry generate --catalogue catalogue.json')
  }
  for (const [providerId, raw] of providerEntries) {
    const models = (raw as Record<string, unknown>).models as Record<string, unknown>
    for (const [modelId, entry] of Object.entries(models)) {
      if (!isRecord(entry)) continue
      const capabilities = deriveCapabilities(entry)
      const contextWindow = isRecord(entry.limit) && typeof entry.limit.context === 'number' ? entry.limit.context : undefined
      const modalities = modalitiesOf(entry.modalities)
      const canonicalId = stringOf(entry.canonical_model_id) ?? stringOf(entry.base_model)
      entries.push({
        ids: [modelId],
        provider: providerId,
        ...(canonicalId !== undefined ? { canonicalId } : {}),
        capabilities,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(modalities !== undefined ? { modalities } : {}),
      })
    }
  }
  return entries
}

/**
 * Find the entry that describes one discovered id.
 *
 * Matching is exact, never fuzzy: a catalogue that names `gpt-4o` does not
 * describe `gpt-4o-mini`, and a suffix match is exactly the name-based guess
 * D71 forbids. A provider-scoped entry wins over an unscoped one.
 * @param entries - the catalogue.
 * @param provider - the provider the id was discovered on.
 * @param id - the upstream id.
 * @returns the entry, or `undefined`.
 */
export function findCatalogueEntry(entries: readonly CatalogueEntry[], provider: string, id: string): CatalogueEntry | undefined {
  const matches = entries.filter(entry => entry.ids.includes(id) && (entry.provider === undefined || entry.provider === provider))
  return matches.find(entry => entry.provider === provider) ?? matches[0]
}

/** The registry's one id grammar: lower-case, slash-free, one segment. */
const ADDRESSABLE_ID = /^[a-z0-9][a-z0-9._-]*$/

/**
 * Slug a provider's model id into the gateway id grammar.
 *
 * The gateway-local id is slash-free (the model address puts exactly one `/`
 * after the first segment), so a vendor id such as `MiniMaxAI/MiniMax-M3`
 * cannot be emitted verbatim: it would make `omlx/MiniMaxAI/MiniMax-M3` a
 * three-segment address. The vendor id is **kept** on `targets[].model`, which
 * is where the provider expects it; only the callable id is folded. A collision
 * after folding gets a numeric suffix, deterministically in discovery order.
 * @param providerId - the provider's own model id.
 * @param used - the gateway ids already claimed in this draft.
 * @returns a lower-case, slash-free id unique within `used`.
 */
export function slugModelId(providerId: string, used: ReadonlySet<string> = new Set()): string {
  const base = providerId
    .toLowerCase()
    .replace(/[/\s]+/g, '-')
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '')
  const safe = ADDRESSABLE_ID.test(base) ? base : base.length === 0 ? 'model' : `m-${base}`
  let candidate = safe
  let suffix = 2
  while (used.has(candidate)) {
    candidate = `${safe}-${suffix}`
    suffix += 1
  }
  return candidate
}

/** One logical model the draft can emit. */
export interface DraftModel {
  /** The gateway id, slugged into the address grammar. */
  readonly id: string
  /** The provider's own model id, kept on `targets[].model`. */
  readonly providerModel: string
  /** The grouping key (D71), when one was declared. */
  readonly canonicalId?: string
  /** The capabilities, always explicit. */
  readonly capabilities: readonly ModelCapability[]
  /** The single target this discovery produced. */
  readonly targets: readonly { readonly provider: string; readonly model: string; readonly weight: number }[]
  /** The context window, when the catalogue stated one. */
  readonly contextWindow?: number
}

/** A model the generator refused to emit, with the reason. */
export interface WithheldModel {
  /** The upstream id. */
  readonly id: string
  /** Why it was withheld. */
  readonly reason: string
}

/** The input a draft is built from. */
export interface DraftInput {
  /** The provider every model is served by. */
  readonly provider: string
  /** The provider's endpoint, when it is known. */
  readonly baseUrl?: string
  /** The discovered ids. */
  readonly ids: readonly string[]
  /** The optional catalogue. */
  readonly catalogue: readonly CatalogueEntry[]
  /** Per-model capabilities from `--capability ID=caps`. */
  readonly capabilitiesByModel: Readonly<Record<string, readonly ModelCapability[]>>
  /** Capabilities for every model the catalogue does not resolve. */
  readonly defaultCapabilities?: readonly ModelCapability[]
  /** Per-model canonical ids from `--canonical ID=canonicalId`. */
  readonly canonicalByModel: Readonly<Record<string, string>>
}

/** One gateway-id translation the draft made. */
export interface IdMapping {
  /** The provider's model id. */
  readonly from: string
  /** The gateway id it was slugged to. */
  readonly to: string
}

/** A generated draft. */
export interface DraftRegistry {
  /** The provider the draft declares. */
  readonly provider: string
  /** Its endpoint, when known. */
  readonly baseUrl?: string
  /** The models, grouped by `canonicalId` in first-appearance order. */
  readonly models: readonly DraftModel[]
  /** The models that were withheld, with their reasons. */
  readonly withheld: readonly WithheldModel[]
  /** Every provider id the slug changed, in discovery order. */
  readonly mapping: readonly IdMapping[]
  /** The rendered YAML. */
  readonly yaml: string
}

/** Quote a string for YAML only when js-yaml says it must be quoted. */
function scalar(value: string): string {
  const dumped = dump(value, { lineWidth: -1, noRefs: true }).replace(/\n$/, '')
  return dumped.includes('\n') ? JSON.stringify(value) : dumped
}

/** Render the comment header. */
function header(
  draft: Pick<DraftRegistry, 'provider' | 'baseUrl' | 'models' | 'withheld' | 'mapping'>,
  discovered: number,
): string[] {
  return [
    '# registry.yaml — a DRAFT generated by `aifudogs registry generate`.',
    '#',
    '# Review it, fill in what the CLI cannot know, and commit it beside',
    '# gateway.config.yaml. The registry is the artifact the control plane signs',
    '# and `ModelRegistry.applyBundle` installs (D69, D71).',
    '#',
    `# Discovered from provider "${draft.provider}": ${discovered} model(s), ${draft.models.length} emitted, ${draft.withheld.length} withheld.`,
    '#',
    '# Capabilities were NOT inferred from the provider\'s model list:',
    '# every emitted model states the capabilities a catalogue or an explicit flag',
    '# gave it, and a model whose capabilities could not be resolved is withheld',
    '# below with its reason rather than emitted with a guess.',
    ...(draft.baseUrl === undefined
      ? [
        '#',
        '# providers[0].baseUrl is not declared yet: a provider with no baseUrl has no',
        '# HTTP endpoint, and only the in-process mock can serve it. Fill it in.',
      ]
      : []),
    ...(draft.mapping.length === 0
      ? []
      : [
        '#',
        '# Gateway ids are slash-free (the address has one "/"), so these provider ids',
        '# were slugged. The vendor id is kept on targets[].model below.',
        ...draft.mapping.map(entry => `#   ${entry.from} -> ${entry.to}`),
      ]),
    '#',
    '# `tiers` is omitted per model: the descriptor default is [balanced].',
    '# `weight` is 1: a single target needs no distribution.',
    'version: 1',
  ]
}

/** Render one model's block, indented for the `models:` list. */
function modelBlock(model: DraftModel): string[] {
  const lines: string[] = []
  lines.push(`  - id: ${scalar(model.id)}`)
  if (model.canonicalId !== undefined) lines.push(`    canonicalId: ${scalar(model.canonicalId)}`)
  if (model.contextWindow !== undefined) lines.push(`    # context window: ${model.contextWindow} tokens (from the catalogue)`)
  lines.push('    capabilities:')
  for (const capability of model.capabilities) lines.push(`      - ${capability}`)
  lines.push('    targets:')
  for (const target of model.targets) {
    lines.push(`      - provider: ${scalar(target.provider)}`)
    lines.push(`        model: ${scalar(target.model)}`)
    lines.push(`        weight: ${target.weight}`)
  }
  return lines
}

/** Render the withheld section. */
function withheldBlock(withheld: readonly WithheldModel[], provider: string): string[] {
  if (withheld.length === 0) return []
  const lines = [
    '',
    '# ── withheld: capabilities could not be resolved ──',
    '#',
    '# Each entry below is commented out because emitting it would require',
    '# guessing a capability from a model name. Resolve it with a catalogue',
    '# entry, `--capability <id>=<caps>`, or delete the entry.',
  ]
  for (const model of withheld) {
    lines.push('#')
    lines.push(`# withheld: ${model.reason}`)
    lines.push(`# - id: ${scalar(model.id)}`)
    lines.push('#   capabilities: []   # never guessed — fill this in')
    lines.push('#   targets:')
    lines.push(`#     - provider: ${scalar(provider)}`)
    lines.push(`#       model: ${scalar(model.id)}`)
    lines.push('#       weight: 1')
  }
  return lines
}

/**
 * Group models by `canonicalId`, in first-appearance order.
 *
 * First appearance — not alphabetical — because the operator's discovery order
 * is the order they were thinking in, and a regroup that also renames the
 * order is harder to review.
 * @param models - the models to group.
 * @returns the groups, each with its members in their original order.
 */
export function groupByCanonicalId<T extends { readonly id: string; readonly canonicalId?: string }>(
  models: readonly T[],
): Array<{ readonly canonicalId: string | undefined; readonly models: readonly T[] }> {
  const groups: Array<{ canonicalId: string | undefined; models: T[] }> = []
  for (const model of models) {
    const key = model.canonicalId
    const existing = groups.find(group => group.canonicalId === key)
    if (existing !== undefined) existing.models.push(model)
    else groups.push({ canonicalId: key, models: [model] })
  }
  return groups
}

/**
 * Build the draft.
 * @param input - the discovery, the catalogue, and the operator's flags.
 * @returns the emitted models, the withheld ones with reasons, and the YAML.
 */
export function buildDraft(input: DraftInput): DraftRegistry {
  const models: DraftModel[] = []
  const withheld: WithheldModel[] = []
  const mapping: IdMapping[] = []
  const used = new Set<string>()
  for (const id of input.ids) {
    const entry = findCatalogueEntry(input.catalogue, input.provider, id)
    const explicit = input.capabilitiesByModel[id]
    const capabilities = explicit ?? entry?.capabilities ?? input.defaultCapabilities
    if (capabilities === undefined || capabilities.length === 0) {
      const typo = Object.keys(input.capabilitiesByModel).length > 0 ? ' (the --capability flags name other ids)' : ''
      const reason = explicit !== undefined
        ? `--capability ${id}= named no capability`
        : entry !== undefined
          ? `${entry.capabilityAbsent ?? 'the catalogue entry declares no capabilities'} (catalogue: ${id})`
          : `no catalogue entry matches "${id}" and no --capabilities flag was given${typo}`
      withheld.push({ id, reason })
      continue
    }
    const canonicalId = input.canonicalByModel[id] ?? entry?.canonicalId
    const gatewayId = slugModelId(id, used)
    used.add(gatewayId)
    if (gatewayId !== id) mapping.push({ from: id, to: gatewayId })
    models.push({
      id: gatewayId,
      providerModel: id,
      ...(canonicalId !== undefined ? { canonicalId } : {}),
      capabilities,
      targets: [{ provider: input.provider, model: id, weight: 1 }],
      ...(entry?.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    })
  }

  // Group by first appearance. A model with no canonicalId is its own group
  // and sorts where it was discovered.
  const grouped = groupByCanonicalId(models)
  const ordered = grouped.flatMap(group => group.models)

  const lines = header({
    provider: input.provider,
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    models: ordered,
    withheld,
    mapping,
  }, input.ids.length)
  lines.push('providers:')
  lines.push(`  - id: ${scalar(input.provider)}`)
  lines.push('    protocol: openai')
  if (input.baseUrl !== undefined) lines.push(`    baseUrl: ${scalar(input.baseUrl)}`)
  lines.push('    # credentialRef: PROVIDER_API_KEY   # the env var the dispatch resolves')
  lines.push('models:')
  if (ordered.length === 0) lines.push('  [] # nothing could be emitted — see the withheld section below')
  let ungroupedHeader = false
  for (const group of grouped) {
    for (const [index, model] of group.models.entries()) {
      if (index === 0) {
        if (group.canonicalId !== undefined) lines.push(`  # ── ${group.canonicalId} ──`)
        else if (!ungroupedHeader) {
          lines.push('  # ── no canonicalId — declare one (D71) ──')
          ungroupedHeader = true
        }
      }
      lines.push(...modelBlock(model))
    }
  }
  lines.push(...withheldBlock(withheld, input.provider))

  return {
    provider: input.provider,
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    models: ordered,
    withheld,
    mapping,
    yaml: `${lines.join('\n')}\n`,
  }
}
