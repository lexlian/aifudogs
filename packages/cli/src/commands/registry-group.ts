// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs registry group` — report, and optionally apply, the `canonicalId`
 * grouping.
 *
 * The report is the default because the report is the safe half: it shows how
 * many logical models a reader would see once `canonicalId` is honoured, and
 * which models declare none. The rewrite is opt-in (`--write`) and reads the
 * file again with the same schema the loader uses, so what it writes is what
 * the loader reads.
 *
 * A regroup **reorders**, it never merges. Merging two entries into one
 * logical model with two targets is a curation decision (which id a client
 * asks for, which price applies); the command's job is to make the groups
 * visible and to put them next to each other in the file.
 */

import { CORE_SCHEMA, dump, load } from 'js-yaml'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import type { LoadedRegistry } from '../registry-config.ts'
import { StartupError } from '../diagnostics.ts'
import { isRecord } from '../record.ts'
import { groupByCanonicalId } from './registry-generate.ts'

/** One reported group. */
export interface GroupReport {
  /**
   * The grouping key. `null` names the models that declare none — D71 requires
   * one, so a `null` group is a finding, not a group.
   */
  readonly canonicalId: string | null
  /** The members, in file order. */
  readonly members: readonly GroupMember[]
}

/** One member of a reported group. */
export interface GroupMember {
  /** The logical model id. */
  readonly id: string
  /** The upstream targets it is served by. */
  readonly targets: readonly { readonly provider: string; readonly model?: string; readonly weight?: number; readonly region?: string }[]
}

/** The grouping report, and the `--json` document. */
export interface GroupingResult {
  /** Whether the report is complete (a registry with no models has none). */
  readonly ok: boolean
  /** The resolved registry path. */
  readonly path: string
  /** Whether the file existed. */
  readonly found: boolean
  /** The groups, in first-appearance order. */
  readonly groups: readonly GroupReport[]
  /** The models with no `canonicalId`. */
  readonly unresolved: readonly string[]
  /** Whether `--write` rewrote the file. */
  readonly written: boolean
  /** Whether the file's model order changed (or would, under `--write`). */
  readonly reordered: boolean
}

/**
 * Report the grouping of a loaded registry.
 * @param loaded - the registry `loadRegistry` returned.
 * @returns the groups, in first-appearance order.
 */
export function groupRegistry(loaded: LoadedRegistry): GroupingResult {
  const grouped = groupByCanonicalId(loaded.models)
  const groups: GroupReport[] = grouped.map(group => ({
    canonicalId: group.canonicalId ?? null,
    members: group.models.map(modelOf),
  }))
  return {
    ok: true,
    path: loaded.path,
    found: loaded.found,
    groups,
    unresolved: loaded.models.filter(model => model.canonicalId === undefined).map(model => model.id),
    written: false,
    // The report is the safe half, so it must say what `--write` would move:
    // compare the grouped order with the file order the loader handed us.
    reordered: grouped.flatMap(group => group.models).some((model, index) => model !== loaded.models[index]),
  }
}

/** Project one descriptor onto the report's member shape. */
function modelOf(model: ModelDescriptor): GroupMember {
  return {
    id: model.id,
    targets: model.targets.map(target => ({
      provider: target.provider,
      ...(target.model !== undefined ? { model: target.model } : {}),
      ...(target.weight !== undefined ? { weight: target.weight } : {}),
      ...(target.region !== undefined ? { region: target.region } : {}),
    })),
  }
}

/** A structured rewrite failure. */
function rewriteError(path: string, cause: string, received: string): StartupError {
  return new StartupError({
    stage: 'config',
    cause,
    path,
    expected: 'a registry.yaml document with a "models" list',
    received,
    resolvedConfig: path,
    next: `aifudogs registry validate --registry ${path}`,
  })
}

/**
 * Reorder a registry document's `models` array by `canonicalId`.
 *
 * The grouping is stable: a group sits where its first member sat, and the
 * members keep their order. That makes the diff a move of contiguous runs,
 * which is reviewable; a full alphabetical sort would rewrite every line.
 *
 * Comments in the file are **not** preserved — js-yaml is a data serializer,
 * not a comment-preserving editor. The caller warns about it rather than
 * pretending otherwise.
 * @param text - the file's contents.
 * @param path - the file, for the diagnostic.
 * @returns the reordered YAML and whether the order actually changed.
 * @throws {StartupError} when the document is not a registry mapping.
 */
export function rewriteGroupedModels(text: string, path: string): { readonly yaml: string; readonly reordered: boolean } {
  let parsed: unknown
  try {
    parsed = load(text, { schema: CORE_SCHEMA, filename: path })
  } catch (error) {
    throw rewriteError(path, 'the registry is not valid YAML', error instanceof Error ? error.message : String(error))
  }
  if (!isRecord(parsed)) {
    throw rewriteError(path, 'the registry is not a YAML mapping', String(parsed))
  }
  const document = parsed
  const models = document.models
  if (!Array.isArray(models)) {
    throw rewriteError(path, 'the registry declares no "models" list', typeof models)
  }
  const keyed = models.map((value) => {
    const entry = (isRecord(value) ? value : {})
    const canonicalId = typeof entry.canonicalId === 'string' ? entry.canonicalId : undefined
    const id = typeof entry.id === 'string' ? entry.id : ''
    return { value, id, ...(canonicalId !== undefined ? { canonicalId } : {}) }
  })
  const ordered = groupByCanonicalId(keyed).flatMap(group => group.models.map(entry => entry.value))
  const reordered = ordered.some((value, index) => value !== models[index])
  return { yaml: dump({ ...document, models: ordered }, { lineWidth: 100, noRefs: true }), reordered }
}
