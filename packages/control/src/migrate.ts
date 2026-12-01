// SPDX-License-Identifier: Apache-2.0
/**
 * The explicit entitlement migration.
 *
 * A key written before virtual models existed has no entitlement at all: no
 * `models`, no `virtualModels`, no `operations`. v3 refuses such a key at the
 * data plane, and that refusal is deliberate — a silent `All` would
 * turn every legacy credential into an admin-level one. The migration is
 * therefore an **operator act**, never a startup default:
 *
 * - `dryRun` is the default and writes nothing; it lists each key whose
 *   effective model set is empty and what it *would* become.
 * - Applying requires the operator to name a virtual model and the operations
 *   the key may perform. `operations` is mandatory because `|O| = 0` is
 *   illegal, and the literal `All` is accepted only when the caller
 *   passes it — the migration never invents it. The audit entry records that
 *   choice.
 * - **The migration writes only what the operator names.** It never
 *   infers a virtual-model ref from a direct pair: the VM definition is live,
 *   so inferring one would grant the VM's future membership. A key migrated
 *   this way keeps `models: []` and the one named ref.
 * - The virtual model is checked against the same {@link EntitlementCatalogue}
 *   the key service validates with, so an unknown or emptied VM is refused
 *   before any write. This module does not import
 *   `@aifudogs/gateway-registry`; the composition root injects the catalogue
 *   (the package graph forbids the edge, exactly as it does for `.3`).
 * - Each record is written through {@link ControlKeyService.update}, which
 *   goes through `saveKeyRecord`; the `key_entitlement` projection is replaced
 *   in the same transaction as the payload, so the delete guards and
 *   the blast-radius count never see a half-migrated key.
 * - It is idempotent: after a successful run no key has an empty effective set,
 *   so a second run is a no-op and writes no second audit entry.
 *
 * `key_entitlement` rows are written, not "fixed in place": a migrated key is
 * an ordinary key afterwards, and a later virtual-model edit changes it like
 * any other live reference.
 */

import { GatewayError, allImplies, foldOperationGrant, scopePath } from '@aifudogs/gateway-core'
import type { Operation } from '@aifudogs/gateway-core'
import { normaliseEntitlementList } from '@aifudogs/gateway-identity'
import {
  catalogueFacts,
  catalogueVirtualModels,
  effectiveEntitlement,
  virtualModelPairs,
} from './entitlement.ts'
import type { EntitlementCatalogue } from './entitlement.ts'
import type { AdminAudit } from './audit.ts'
import type { ControlKeyService } from './keys.ts'
import type { TenantScope } from './store.ts'

/** The audit action every migrated key is recorded under. */
export const MIGRATE_ENTITLEMENTS_ACTION = 'key.migrate-entitlements'

/** One key's before/after view, in the migration's result. */
export interface KeyEntitlementMigrationPreview {
  /** The key id. */
  readonly keyId: string
  /** The models the key carries before the migration. */
  readonly models: readonly string[]
  /** The virtual-model refs the key carries before the migration. */
  readonly virtualModels: readonly string[]
  /** The operations the key carries before the migration. */
  readonly operations: readonly string[]
  /** The entitlement the migration would write. */
  readonly proposed: {
    /** Direct refs: cleared, because the migration grants through the virtual model. */
    readonly models: readonly string[]
    /** The single virtual model the caller named. */
    readonly virtualModels: readonly string[]
    /** @deprecated Alias of {@link proposed.virtualModels}, for one release. */
    readonly groups: readonly string[]
    /** The operations the caller named, verbatim. */
    readonly operations: readonly string[]
  }
}

/** The outcome of one migration run. */
export interface KeyEntitlementMigrationResult {
  /** Whether anything was written; `true` for the default (dry-run) mode. */
  readonly dryRun: boolean
  /** The virtual model every migrated key is granted. */
  readonly virtualModel: string
  /** @deprecated Alias of {@link virtualModel}, for one release. */
  readonly group: string
  /** The operations every migrated key is granted. */
  readonly operations: readonly string[]
  /** The keys that were (or would be) migrated, in id order. */
  readonly keys: readonly KeyEntitlementMigrationPreview[]
  /** How many keys were actually written; always 0 in a dry run. */
  readonly migrated: number
}

/** The options the migration is built with. */
export interface KeyEntitlementMigrationOptions {
  /** The key service the reads and writes go through. */
  readonly keys: ControlKeyService
  /** The registry catalogue the key service validates with (never imported). */
  readonly catalogue: EntitlementCatalogue
  /** The organization whose keys are migrated. */
  readonly scope: TenantScope
  /** The non-empty virtual model every empty key is granted (v3 name). */
  readonly virtualModel?: string
  /** @deprecated Use {@link virtualModel}; accepted as a one-release alias. */
  readonly group?: string
  /**
   * The operations every migrated key is granted.
   *
   * Required: `|O| = 0` is not a legal entitlement. Pass `['All']`
   * deliberately — the migration never adds it on the caller's behalf, and the
   * audit entry records that the caller did.
   */
  readonly operations: readonly string[]
  /** The human or job the audit trail attributes every write to. */
  readonly actor: string
  /** The admin audit the before/after of each key is appended to. */
  readonly audit: Pick<AdminAudit, 'append'>
  /** Whether to only preview; defaults to `true`. */
  readonly dryRun?: boolean
  /** The request id recorded on each audit entry; defaults to a random UUID. */
  readonly requestId?: () => string
  /** The clock, injected for deterministic tests. */
  readonly now?: () => Date
}

/**
 * Migrate every key whose effective model set is empty to one explicit virtual
 * model.
 *
 * The run has two phases. First the virtual model and the operations are
 * validated against the injected catalogue, so an unknown VM, an emptied VM or
 * a missing operation set fails before the first record is read. Then each key
 * is previewed; in `dryRun` (the default) only the preview is returned.
 *
 * Applying writes `models: []`, `virtualModels: [id]` and the caller's
 * operations through the key service, which re-validates and writes the
 * projection in the same transaction, and appends one
 * `key.migrate-entitlements` audit entry per key with the before/after lists,
 * the VM and whether `All` was chosen. Keys that already resolve to at least
 * one model are never touched.
 *
 * **Which keys are empty** is the shared expansion's answer
 * ({@link ./entitlement.ts}), with one deliberate exception: a *stored* direct
 * ref counts as an entitlement even when the ceiling has dropped its pair. A
 * malformed ref is a record to leave alone, not to "migrate" silently, and a
 * ref whose pair left the catalogue is a live-reference problem that the VM
 * edit which caused it answers on its own. The migration
 * repairs a key that carries no entitlement at all.
 * @param options - the service, catalogue, scope, virtual model, operations, actor and audit.
 * @returns the preview, the write count, and whether it was a dry run.
 * @throws {GatewayError} when the actor, the operations or the VM are not usable, or when a write is refused.
 */
export async function migrateKeyEntitlements(
  options: KeyEntitlementMigrationOptions,
): Promise<KeyEntitlementMigrationResult> {
  if (typeof options.actor !== 'string' || options.actor.trim().length === 0) {
    throw new GatewayError('invalid_request', 'an entitlement migration needs an actor for the audit trail')
  }
  const virtualModelId = options.virtualModel ?? options.group
  if (typeof virtualModelId !== 'string' || virtualModelId.trim().length === 0) {
    throw new GatewayError('invalid_request', 'an entitlement migration needs a virtual model to grant')
  }
  // The operations axis folds through core's grammar; the `All`-exclusivity
  // check below stays here as the migration's own diagnostic.
  const operations = foldOperationGrant(options.operations)
  if (operations.length === 0) {
    throw new GatewayError(
      'invalid_request',
      'an entitlement migration needs at least one operation: |O| = 0 is not a legal entitlement (Q26)',
    )
  }
  if (operations.includes('All')) {
    // Same rule as issuing a key: `All` plus an operation it implies has two
    // readings, while an operation it does not imply (discovery, the
    // gateway-owned families) is how a migrated key keeps `/v1/models`.
    const redundant = operations.find(operation => operation !== 'All' && allImplies(operation as Operation))
    if (redundant !== undefined) {
      throw new GatewayError(
        'invalid_request',
        `the operation "All" already covers "${redundant}"; name only the operations it does not imply`,
        { operation: redundant },
      )
    }
  }

  const virtualModel = catalogueVirtualModels(options.catalogue).find(entry => entry.id === virtualModelId)
  if (virtualModel === undefined) {
    throw new GatewayError('invalid_request', `the virtual model "${virtualModelId}" does not exist`)
  }
  if (virtualModel.models.length === 0) {
    throw new GatewayError('invalid_request', `the virtual model "${virtualModelId}" has no models`)
  }
  const facts = catalogueFacts(options.catalogue)
  if (virtualModelPairs(virtualModel, facts).size === 0) {
    throw new GatewayError(
      'invalid_request',
      `the virtual model "${virtualModelId}" expands to no model pairs; a key granted it would resolve to no model`,
    )
  }

  const dryRun = options.dryRun ?? true
  const now = options.now?.() ?? new Date()
  const at = now.toISOString()
  const requestId = options.requestId?.() ?? globalThis.crypto.randomUUID()
  const previews: KeyEntitlementMigrationPreview[] = []
  let migrated = 0

  for (const record of await options.keys.list(options.scope)) {
    const models = normaliseEntitlementList(record.models)
    const virtualModels = normaliseEntitlementList(record.virtualModels ?? record.groups)
    const expansion = effectiveEntitlement({ models, virtualModels }, facts)
    // A stored direct ref is an entitlement even when the ceiling has dropped
    // its pair: the migration repairs a key that carries no entitlement at
    // all, and leaves a live-reference problem to the VM edit that caused it.
    if (expansion.pairs.size > 0 || expansion.droppedDirectRefs.length > 0) continue
    const currentOperations = foldOperationGrant(record.operations ?? [])
    const preview: KeyEntitlementMigrationPreview = {
      keyId: record.id,
      models,
      virtualModels,
      operations: currentOperations,
      proposed: {
        models: [],
        virtualModels: [virtualModel.id],
        groups: [virtualModel.id],
        operations,
      },
    }
    previews.push(preview)
    if (dryRun) continue

    const updated = await options.keys.update(options.scope, record.id, {
      models: [],
      virtualModels: [virtualModel.id],
      operations: [...operations],
    })
    if (updated === undefined) {
      throw new GatewayError('invalid_request', `the key "${record.id}" disappeared during the migration`)
    }
    await options.audit.append({
      orgId: options.scope.orgId,
      requestId,
      actor: options.actor,
      action: MIGRATE_ENTITLEMENTS_ACTION,
      target: record.id,
      scope: scopePath({ orgId: options.scope.orgId }),
      outcome: 'allow',
      at,
      payload: JSON.stringify({
        virtualModel: virtualModel.id,
        before: { models, virtualModels, operations: currentOperations },
        after: { models: [], virtualModels: [virtualModel.id], operations },
        // The literal `All` is only ever present because the caller named it;
        // recording the fact keeps a broad grant attributable.
        allOperations: operations.includes('All'),
      }),
    })
    migrated += 1
  }

  return {
    dryRun,
    virtualModel: virtualModel.id,
    group: virtualModel.id,
    operations,
    keys: previews,
    migrated,
  }
}
