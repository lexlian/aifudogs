// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs control upgrade-registry-bundle` — the registry document migration.
 *
 * The registry bundle carries a **format version**. It moved 1 → 2 when it
 * learned to carry the model-group list, and 2 → 3 when that list became
 * `virtualModels` and each virtual model gained `upstreamRouting`. A reader
 * accepts only the format it declares and refuses any other **whole** (D87):
 * a format-2 data plane cannot tell "no virtual models" from "the field is
 * named `groups`", and installing the models while dropping the VMs would
 * serve a generation whose keys resolve to nothing.
 *
 * A control plane whose `registry_bundle` row still holds a format-1 or
 * format-2 bundle therefore refuses to start, with a named diagnostic rather
 * than a silent reseed — a silent reseed would publish generation 1, and a
 * generation-1 bundle is a **downgrade** for every data plane that has already
 * installed a later generation.
 *
 * The registry signing key is retired, so this is
 * no longer a re-signing command. It is one deliberate, audited migration:
 *
 * 1. read the persisted row;
 * 2. if it is already format 3 and unsigned with a digest, do nothing;
 * 3. otherwise re-issue **the same generation**: a format-1/2 row becomes
 *    format 3 carrying the stored providers and models and the virtual models
 *    the row declared (or `registry.yaml` when a format-1 row had none); a
 *    legacy signed row loses its inner signature and gains a content digest;
 * 4. replace the row in one transaction and append one audit entry naming the
 *    human.
 *
 * The command runs against the database directly, so it works with the
 * listener down — the same reason `control reconcile` does.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ControlPlaneStore, SqliteAdminAudit, SqliteDatabase } from '@aifudogs/gateway-control'
import { REGISTRY_BUNDLE_FORMAT, buildRegistryDocument, checkRegistryDocument } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, RegistryBundleDocument, VirtualModel } from '@aifudogs/gateway-registry'
import { UsageError } from './args.ts'
import { printJson } from './output.ts'
import { resolvePaths } from './config.ts'
import type { CliConfig } from './config.ts'
import { configuredOrgOf } from './control.ts'
import { loadRegistry } from './registry-config.ts'
import { controlDatabasePath } from './reconcile.ts'

/** The upgrade command's shape. */
export interface UpgradeRegistryCommand {
  /** The config path the deployment names. */
  readonly config?: string
  /** Whether to print the plan without writing it. */
  readonly dryRun: boolean
  /** The human the audit entry names. */
  readonly actor?: string
  /** Whether to print the result as JSON. */
  readonly json: boolean
}

/** What the upgrade did, or would do. */
export interface UpgradeRegistryResult {
  /** Whether the command succeeded. */
  readonly ok: boolean
  /** Whether the row was rewritten. */
  readonly changed: boolean
  /** The format the persisted bundle was in. */
  readonly from: number | undefined
  /** The format it is in now. */
  readonly to: number
  /** The generation the bundle carries; unchanged by the upgrade. */
  readonly generation: number | undefined
  /** The number of virtual models the upgraded bundle carries. */
  readonly virtualModels: number
  /** One line for a human. */
  readonly message: string
}

/** The persisted row, as far as the upgrade needs to know it. */
interface StoredBundle {
  /** The generation the row names; the document must agree with it. */
  readonly generation: number | undefined
  /** The parsed document. */
  readonly record: Record<string, unknown>
  /** The format the document declares, or `undefined` before the field existed. */
  readonly format: number | undefined
  /** The stored endpoints and models. */
  readonly providers: readonly ModelProvider[]
  readonly models: readonly ModelDescriptor[]
  /**
   * The virtual models the row carries.
   *
   * A format-2 row names them `groups`; a format-1 row carries none at all.
   * Reading the row is what makes the upgrade a **format** migration rather
   * than a content migration: the generation is re-issued with the set it was
   * stored with, not with whatever the registry file says today.
   */
  readonly virtualModels: readonly VirtualModel[] | undefined
  /** Whether the row still carries a legacy inner signature. */
  readonly signed: boolean
  /** Whether the row already carries a content digest. */
  readonly digested: boolean
}

/**
 * Read the persisted bundle row.
 * @param database - the control-plane database.
 * @returns the row, or `undefined` when no bundle is persisted.
 * @throws {UsageError} when the row is not a JSON document.
 */
async function readStoredBundle(database: SqliteDatabase): Promise<StoredBundle | undefined> {
  const row = await database.get<{ generation: number; bundle: string }>(
    'SELECT generation, bundle FROM registry_bundle WHERE singleton = 1',
  )
  if (row === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(row.bundle) as unknown
  } catch {
    throw new UsageError(
      'the persisted registry document is not valid JSON; restore a document or remove the row to reseed',
      'aifudogs control upgrade-registry-bundle',
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(
      'the persisted registry row does not carry a document; restore it or remove the row to reseed',
      'aifudogs control upgrade-registry-bundle',
    )
  }
  const record = parsed as Record<string, unknown>
  const format = typeof record.format === 'number' ? record.format : undefined
  const generation = typeof row.generation === 'number' ? row.generation : undefined
  const providers = Array.isArray(record.providers) ? record.providers as readonly ModelProvider[] : []
  const models = Array.isArray(record.models) ? record.models as readonly ModelDescriptor[] : []
  const declared = Array.isArray(record.virtualModels)
    ? record.virtualModels as readonly VirtualModel[]
    : Array.isArray(record.groups) ? record.groups as readonly VirtualModel[] : undefined
  return {
    generation,
    record,
    format,
    providers,
    models,
    virtualModels: declared,
    signed: typeof record.signature === 'string' && record.signature.length > 0,
    digested: typeof record.contentDigest === 'string' && record.contentDigest.length > 0,
  }
}

/**
 * Re-issue the persisted row as an unsigned format-3 document, keeping its
 * generation.
 * @param stored - the persisted row.
 * @param seed - the virtual models from the registry file, used only when the
 *   row carries none (a format-1 row, which had no list to carry).
 * @returns the migrated document.
 * @throws {UsageError} when the stored content is not a valid generation.
 */
function migrate(stored: StoredBundle, seed: readonly VirtualModel[]): RegistryBundleDocument {
  try {
    return buildRegistryDocument({
      generation: stored.generation ?? 1,
      providers: stored.providers,
      models: stored.models,
      virtualModels: stored.virtualModels ?? seed,
    })
  } catch (error) {
    throw new UsageError(
      `the persisted registry row cannot be migrated: ${error instanceof Error ? error.message : String(error)}`,
      'aifudogs control upgrade-registry-bundle',
    )
  }
}

/**
 * Migrate the persisted registry row to an unsigned format-3 document.
 * @param command - the parsed command.
 * @param config - the loaded config.
 * @param configPath - the config path the deployment names.
 * @returns the outcome.
 * @throws {UsageError} when the persisted row cannot be migrated.
 */
export async function upgradeRegistryBundle(
  command: UpgradeRegistryCommand,
  config: CliConfig,
  configPath: string,
): Promise<UpgradeRegistryResult> {
  const databasePath = controlDatabasePath(config)
  mkdirSync(dirname(databasePath), { recursive: true })
  const database = new SqliteDatabase(databasePath)
  try {
    await ControlPlaneStore.migrate(database)
    // The table is created by the control plane's own start-up path; the
    // upgrade may run against a database that never started, so it creates it
    // too rather than failing on "no such table".
    await database.exec(`
      CREATE TABLE IF NOT EXISTS registry_bundle (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        generation INTEGER NOT NULL,
        bundle TEXT NOT NULL
      )
    `)
    const stored = await readStoredBundle(database)
    if (stored === undefined) {
      return {
        ok: true,
        changed: false,
        from: undefined,
        to: REGISTRY_BUNDLE_FORMAT,
        generation: undefined,
        virtualModels: 0,
        message: `no registry bundle is persisted; the control plane seeds generation 1 as format ${REGISTRY_BUNDLE_FORMAT} on start`,
      }
    }
    if (stored.format !== undefined && stored.format > REGISTRY_BUNDLE_FORMAT) {
      // Re-issuing a newer row as this build's format would silently drop the
      // fields that format added. Upgrade the binary instead.
      throw new UsageError(
        `the persisted registry bundle is format ${stored.format}, newer than this build's ${REGISTRY_BUNDLE_FORMAT}; upgrade aifudogs instead of downgrading the bundle`,
        'aifudogs control upgrade-registry-bundle',
      )
    }

    const alreadyCurrent = stored.format === REGISTRY_BUNDLE_FORMAT && stored.digested && !stored.signed
    if (alreadyCurrent) {
      const checked = checkRegistryDocument(stored.record, {
        ...(stored.generation === undefined ? {} : { expectedGeneration: stored.generation }),
      })
      if (!checked.ok) {
        throw new UsageError(
          `the persisted registry document is not usable: ${checked.reason ?? 'unknown reason'}`,
          'aifudogs control upgrade-registry-bundle',
        )
      }
      return {
        ok: true,
        changed: false,
        from: REGISTRY_BUNDLE_FORMAT,
        to: REGISTRY_BUNDLE_FORMAT,
        generation: stored.generation,
        virtualModels: Array.isArray(stored.record.virtualModels) ? stored.record.virtualModels.length : 0,
        message: `the persisted registry document is already unsigned format ${REGISTRY_BUNDLE_FORMAT}`,
      }
    }

    const paths = resolvePaths(config, configPath)
    const seed = loadRegistry(paths.registry, { required: paths.registryRequired })
    // A format-2 row carries the list it was stored with; only a format-1 row
    // needs the registry file to supply one.
    const virtualModels = stored.virtualModels ?? seed.virtualModels
    const candidate = migrate(stored, seed.virtualModels)
    // The row's own generation is the conflict authority; a migrated document
    // that drifted from it is refused rather than written.
    const checked = checkRegistryDocument(candidate, {
      ...(stored.generation === undefined ? {} : { expectedGeneration: stored.generation }),
    })
    if (!checked.ok) {
      throw new UsageError(
        `the migrated registry document did not validate: ${checked.reason ?? 'unknown reason'}`,
        'aifudogs control upgrade-registry-bundle',
      )
    }
    const document = checked.document ?? candidate
    const detail = stored.signed ? 'unsigned with a content digest' : `format ${REGISTRY_BUNDLE_FORMAT}`

    if (command.dryRun) {
      return {
        ok: true,
        changed: false,
        from: stored.format,
        to: REGISTRY_BUNDLE_FORMAT,
        generation: stored.generation,
        virtualModels: virtualModels.length,
        message: `would migrate generation ${stored.generation ?? 1} to ${detail} with ${virtualModels.length} virtual model(s)`,
      }
    }
    await database.transaction(async () => {
      await database.run(
        'UPDATE registry_bundle SET bundle = ? WHERE singleton = 1',
        [JSON.stringify(document)],
      )
    })
    const audit = new SqliteAdminAudit(database)
    const orgId = configuredOrgOf(config) ?? 'default'
    await audit.append({
      orgId,
      requestId: `registry-upgrade-${Date.now()}`,
      actor: command.actor ?? process.env.AIFUDOGS_ACTOR ?? 'upgrade-registry-bundle',
      action: 'registry.bundle.upgrade',
      target: `generation:${stored.generation ?? 1}`,
      scope: orgId,
      outcome: 'allow',
      at: new Date().toISOString(),
      payload: JSON.stringify({
        from: stored.format ?? 1,
        to: REGISTRY_BUNDLE_FORMAT,
        generation: stored.generation ?? 1,
        virtualModels: virtualModels.map(virtualModel => virtualModel.id),
        signature: stored.signed ? 'removed' : 'none',
        contentDigest: document.contentDigest,
      }),
    })
    return {
      ok: true,
      changed: true,
      from: stored.format ?? 1,
      to: REGISTRY_BUNDLE_FORMAT,
      generation: stored.generation,
      virtualModels: virtualModels.length,
      message: `migrated generation ${stored.generation ?? 1} to ${detail} with ${virtualModels.length} virtual model(s)`,
    }
  } finally {
    await database.close()
  }
}

/**
 * Run `control upgrade-registry-bundle`.
 * @param command - the parsed command.
 * @param config - the loaded config.
 * @param configPath - the config path the deployment names.
 * @returns the process exit code.
 */
export async function runControlUpgradeRegistry(
  command: UpgradeRegistryCommand,
  config: CliConfig,
  configPath: string,
): Promise<number> {
  const result = await upgradeRegistryBundle(command, config, configPath)
  if (command.json) {
    printJson(result)
  } else {
    console.log(result.message)
  }
  return 0
}
