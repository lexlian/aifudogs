// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs keys` — virtual-key lifecycle from the terminal.
 *
 * Two stores, one command:
 *
 * - **The control-plane database** (`control.sqlite`) is the default. Keys live
 *   there because that is where the signed distribution bundle reads them, and
 *   the command opens the same `ControlKeyService` the listener uses, so a CLI
 *   write and an admin-API write are validated by one implementation. A key
 *   carries 0-N direct model refs, 0-N virtual-model refs, 0-N operations and
 *   0-N budget tags, and the effective pair set is
 *   computed from the same registry catalogue the control plane injects.
 * - **The local identity document** (`--identity PATH`) is the single-node
 *   store the data plane already reads. It keeps its original flags and its
 *   original `--json` shape; the entitlement axes belong to the control-plane
 *   record, which is the one the control plane publishes.
 *
 * The plaintext is printed exactly once, at create or rotate. Rotation,
 * revocation and the audited entitlement migration are the only writes that
 * change a secret or an existing key.
 *
 * `keys migrate-entitlements` runs **with the listener down**, against the
 * database file, exactly like `control reconcile`: the migration must be
 * possible before an upgrade, when no control plane is serving yet.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { GatewayError, scopePath } from '@aifudogs/gateway-core'
import {
  budgetTagList,
  ensureOrgTreePath,
  LocalIdentity,
  migrateIdentityDocument,
  VirtualKeyStore,
} from '@aifudogs/gateway-identity'
import type { LocalIdentityDocument, OrgTree, VirtualKeyRecord } from '@aifudogs/gateway-identity'
import { isAddressableId, parseModelAddress } from '@aifudogs/gateway-registry'
import { isOperation, normaliseOperations } from '@aifudogs/gateway-policy'
import {
  ControlKeyService,
  ControlPlaneStore,
  SqliteAdminAudit,
  SqliteDatabase,
  catalogueVirtualModels,
  migrateKeyEntitlements,
} from '@aifudogs/gateway-control'
import type {
  AdminAudit,
  ArtifactPublicationState,
  EntitlementCatalogue,
  IssueControlKeyInput,
  KeyEntitlementMigrationPreview,
  KeyEntitlementMigrationResult,
  PublicKeyRecord,
  TenantScope,
  UpdateControlKeyInput,
} from '@aifudogs/gateway-control'
import { t } from '@aifudogs/gateway-i18n'
import { AdminApiError, createAdminClient, routeAbsent } from './admin-client.ts'
import type { AdminClient, AdminHttpMethod } from './admin-client.ts'
import { publicationStatesOf } from './artifact-state.ts'
import { UsageError } from './args.ts'
import { StartupError } from './diagnostics.ts'
import { printJson } from './output.ts'
import { isRecord } from './record.ts'
import type { Command } from './args.ts'
import type { LoadedRegistry } from './registry-config.ts'

/** The keys subcommand's shape. */
export type KeysCommand = Extract<Command, { kind: 'keys' }>

/** The four entitlement axes a key may carry. */
export interface EntitlementInput {
  /** Direct `<provider>/<model>` refs, folded to lower-case, first occurrence wins. */
  readonly models: readonly string[]
  /** Virtual-model ids, folded to lower-case, first occurrence wins. */
  readonly virtualModels: readonly string[]
  /** Operation names, or the single literal `All`. */
  readonly operations: readonly string[]
  /** Flat budget-tag ids. */
  readonly budgetTags: readonly string[]
}

/** A key's stored lists and the pairs/operations they resolve to. */
export interface KeyEntitlementView extends EntitlementInput {
  /** The effective set: direct refs plus every virtual model's live expansion. */
  readonly effective: {
    /** Concrete `<provider>/<model>` pairs, in the control plane's order. */
    readonly pairs: readonly string[]
    /** The operation grant; `All` stays the literal it is stored as. */
    readonly operations: readonly string[]
  }
}

/** The control-plane seams a key command needs. */
export interface ControlKeys {
  /** The same service the control plane's admin API and bundle use. */
  readonly keys: ControlKeyService
  /** The admin audit; the migration attributes every write to the actor. */
  readonly audit: AdminAudit
  /** The registry catalogue the service validates against. */
  readonly catalogue: EntitlementCatalogue
  /** The tenant every call is scoped to. */
  readonly scope: TenantScope
  /**
   * The active bundle's `accessPolicy` keys, keyed by id, for the offline
   * `list`. Absent when no bundle version is active.
   */
  readonly states?: () => Promise<ReadonlyMap<string, ArtifactPublicationState>>
  /** Close the database the caller opened, when it owns one. */
  close?: () => Promise<void>
}

/**
 * The control plane whose listener owns publication.
 *
 * The listener may be a different process from the CLI (and in a deployment it
 * usually is), so a write through this connection is what notifies the data
 * plane. A direct store write does not.
 */
export interface KeyListener {
  /** The control-plane base URL (`http://host:port`). */
  readonly url: string
  /** The admin bearer token. */
  readonly token?: string
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch
}

/** What `runKeys` is given. */
export interface KeysContext {
  /** The local identity document (`--identity` mode). */
  readonly identityFile: string
  /**
   * The control-plane store. Absent selects the local identity document, which
   * has no entitlement validation and therefore refuses the v2 axes.
   */
  readonly control?: ControlKeys
  /**
   * The listener to publish through. Absent, or `--offline`, writes the store
   * directly; a reachable listener is preferred because only it publishes.
   */
  readonly listener?: KeyListener
}

/** The options {@link openControlKeys} takes. */
export interface OpenControlKeysOptions {
  /** The SQLite database path. */
  readonly database: string
  /** The organization whose keys are managed. */
  readonly orgId: string
  /** The loaded registry's virtual models and models, as the control plane builds it. */
  readonly catalogue: EntitlementCatalogue
}

/** The default org tree. */
function defaultTree(orgId: string): OrgTree {
  return { orgId }
}

/**
 * Project a loaded registry onto the control plane's injected catalogue.
 *
 * This is the composition root's mapping (`control.ts`), repeated here because
 * the CLI is a second composition root for the same validator: the control
 * package deliberately does not depend on the registry package, so the caller
 * that has both supplies the shape.
 *
 * The catalogue is the **pair ceiling**: the union of every virtual
 * model's pairs. Each model also carries its `capabilities`, so the
 * `|O_effective| ≥ 1` guard is capability-aware — a key whose remaining pairs
 * cannot perform any operation it grants is refused, not merely one with no
 * operations at all.
 * @param loaded - the registry `loadRegistry` returned.
 * @returns the virtual models and models the key service validates against.
 */
export function catalogueOf(loaded: LoadedRegistry): EntitlementCatalogue {
  return {
    virtualModels: loaded.virtualModels.map(virtualModel => ({
      id: virtualModel.id,
      models: virtualModel.models.map(entry => ({
        model: entry.model,
        ...(entry.providers === undefined ? {} : { providers: entry.providers }),
      })),
    })),
    models: loaded.models.map(model => ({
      id: model.id,
      targets: model.targets.map(target => ({ provider: target.provider })),
      capabilities: model.capabilities,
    })),
  }
}

/**
 * Open the control-plane key store with the listener down.
 *
 * The schema is migrated first, exactly as `control serve` does, so a CLI
 * command works against a database the control plane has never opened. The
 * service gets the same catalogue and the same operation guard as the listener.
 * @param options - the database path, the tenant and the catalogue.
 * @returns the service, audit, catalogue and scope, with a `close` hook.
 * @throws {Error} when the database cannot be opened or migrated.
 */
export async function openControlKeys(options: OpenControlKeysOptions): Promise<ControlKeys> {
  // `node:sqlite` will not create a parent directory; `control serve` makes the
  // data directory for the same reason, and the CLI must not depend on the
  // listener having run once.
  mkdirSync(dirname(resolve(options.database)), { recursive: true })
  const database = new SqliteDatabase(options.database)
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const keys = new ControlKeyService(store, {
    entitlements: options.catalogue,
    isOperation,
  })
  const scope: TenantScope = { orgId: options.orgId }
  return {
    keys,
    audit,
    catalogue: options.catalogue,
    scope,
    states: async () => publicationStatesOf(
      await keys.snapshot(scope),
      await activeAccessPolicy(store, scope),
      'keys',
    ),
    close: async () => { await database.close() },
  }
}

/**
 * The effective active `accessPolicy` document.
 *
 * A version whose section is `unchanged` carries no document — the data plane
 * resolves it from the prior accepted version — so this walks down from the
 * active version exactly as `resolveUnchangedSection` does. A `present`
 * section is the answer; an `absent` one ends the walk with nothing.
 * @param store - the control-plane store.
 * @param scope - the tenant.
 * @returns the document, or `undefined` when no active section carries one.
 */
async function activeAccessPolicy(
  store: ControlPlaneStore,
  scope: TenantScope,
): Promise<Record<string, unknown> | undefined> {
  for (let version = await store.activeBundleVersion(scope); version > 0; version--) {
    const row = await store.getBundleVersion(scope, version)
    const sections = isRecord(row?.document) && isRecord(row.document['sections']) ? row.document['sections'] : undefined
    const section = isRecord(sections?.['accessPolicy']) ? sections['accessPolicy'] : undefined
    if (section === undefined) continue
    if (section['status'] === 'absent') return undefined
    if (section['status'] === 'present' && isRecord(section['document'])) return section['document']
  }
  return undefined
}

/**
 * Read the identity document, or create the default shape.
 * @param path - the document path.
 * @param orgId - the organization a fresh document is created for.
 * @returns the document.
 * @throws {StartupError} when the file exists and is not a supported document.
 */
function readDocument(path: string, orgId: string): LocalIdentityDocument {
  if (!existsSync(path)) return { version: 2, org: defaultTree(orgId), keys: [] }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
    // D81: a v1 document is migrated in place on read, so an operator's
    // existing file keeps working until the next write upgrades it.
    const document = parsed.version === 2
      ? parsed as LocalIdentityDocument
      : parsed.version === 1
        ? migrateIdentityDocument(parsed as never, orgId)
        : (() => { throw new Error('unsupported version') })()
    return { version: 2, org: document.org ?? defaultTree(orgId), keys: document.keys ?? [] }
  } catch (error) {
    throw new StartupError({
      stage: 'identity',
      cause: t('cli.keys.invalidDocument'),
      path,
      expected: t('cli.keys.invalidDocumentExpected'),
      received: error instanceof Error ? error.message : String(error),
      next: `aifudogs keys list --identity ${path}`,
    })
  }
}

/**
 * Write the document with the owner-only mode.
 * @param path - the document path.
 * @param document - the document to write.
 */
async function writeDocument(path: string, document: LocalIdentityDocument): Promise<void> {
  const identity = new LocalIdentity({ document })
  await identity.save(path)
}

/**
 * Fold a list, folding case for the refs it names and keeping first position.
 * @param values - the raw values.
 * @param fold - the normaliser for one value.
 * @returns the de-duplicated list.
 */
function unique(values: readonly string[], fold: (value: string) => string = value => value): string[] {
  return [...new Set(values.map(fold))]
}

/**
 * Validate and fold the four entitlement flags.
 *
 * Parsing is structural (`args.ts`); this is where the address grammar and the
 * operation vocabulary are applied, so a typo is a CLI usage error rather than
 * a `400` from the listener. The registry's existence checks stay on the
 * service, which is the authority the listener also uses.
 * @param command - the parsed command.
 * @returns the four lists, in stored form.
 * @throws {UsageError} on a malformed address, a bad virtual-model id, an
 * unknown operation, an empty list element, or a named axis combined with its
 * `--no-…`.
 */
export function foldEntitlement(command: KeysCommand): EntitlementInput {
  const conflicts: ReadonlyArray<readonly [string, string, readonly string[], boolean]> = [
    ['--model', '--no-models', command.models, command.noModels],
    ['--virtual-model', '--no-virtual-models', command.virtualModels, command.noVirtualModels],
    ['--operations', '--no-operations', command.operations, command.noOperations],
    ['--budget-tag', '--no-budget-tags', command.budgetTags, command.noBudgetTags],
  ]
  for (const [flag, clearedFlag, values, cleared] of conflicts) {
    if (values.length > 0 && cleared) {
      throw new UsageError(
        `keys: ${flag} and ${clearedFlag} cannot be combined in one invocation`,
        `aifudogs keys ${command.sub} --help`,
      )
    }
  }
  if (command.sub === 'create'
    && (command.noModels || command.noVirtualModels || command.noOperations || command.noBudgetTags)) {
    throw new UsageError(
      'keys create: a --no-… flag clears an axis on update; a created key simply names the axes it has',
      'aifudogs keys create --help',
    )
  }
  const models = unique(command.models.map((raw) => {
    // The parser is grammar-only: a direct ref is exactly two
    // segments, `<provider>/<model>`. A one-segment token is a virtual-model
    // address, not a pair, so it is refused here with the flag that grants it.
    const segments = parseModelAddress(raw)?.segments
    if (segments === undefined || segments.length !== 2) {
      throw new UsageError(
        `keys: --model "${raw}" is not a "<provider>/<model>" address; a virtual model is granted with --virtual-model`,
        'aifudogs keys create --model omlx/gemma',
      )
    }
    return `${segments[0]}/${segments[1]}`
  }))
  const virtualModels = unique(command.virtualModels.map((raw) => {
    const id = raw.trim().toLowerCase()
    // A virtual-model id is one addressable segment: lower-case,
    // slash-free, no prefix rule. `grp_` ids from v2 are valid ids.
    if (!isAddressableId(id)) {
      throw new UsageError(
        `keys: --virtual-model "${raw}" is not a virtual-model id (one lower-case, slash-free segment, e.g. v_chat)`,
        'aifudogs registry virtual-models list',
      )
    }
    return id
  }))
  let operations: readonly string[]
  try {
    operations = normaliseOperations(command.operations)
  } catch (error) {
    if (error instanceof GatewayError) {
      throw new UsageError(error.message, 'aifudogs keys create --operations chat:complete')
    }
    throw error
  }
  const budgetTags = unique(command.budgetTags.map(tag => tag.trim()).filter(tag => tag.length > 0))
  return { models, virtualModels, operations, budgetTags }
}

/**
 * Resolve the pairs and operations a stored key effectively holds.
 *
 * The rule is the control plane's (`ControlKeyService.catalogueIndex`): a
 * direct ref is one pair; a virtual model contributes each entry's providers in
 * admin order, where an omitted `providers` means every target of the model in
 * registry declaration order. A virtual model the catalogue does not hold
 * contributes nothing — it is a dead reference, not a silent grant.
 * @param catalogue - the loaded registry's catalogue, or `undefined` when none
 * is available (the local identity document has no registry).
 * @param models - the direct refs.
 * @param virtualModels - the virtual-model ids.
 * @param operations - the operation grant.
 * @returns the effective pairs and operations.
 */
export function effectiveOf(
  catalogue: EntitlementCatalogue | undefined,
  models: readonly string[],
  virtualModels: readonly string[],
  operations: readonly string[],
): KeyEntitlementView['effective'] {
  const pairs = new Set<string>(models)
  if (catalogue !== undefined) {
    const providers = new Map<string, readonly string[]>(
      catalogue.models.map(entry => [entry.id, entry.targets.map(target => target.provider)]),
    )
    const declared = catalogueVirtualModels(catalogue)
    for (const id of virtualModels) {
      const virtualModel = declared.find(entry => entry.id === id)
      if (virtualModel === undefined) continue
      for (const entry of virtualModel.models) {
        for (const provider of entry.providers ?? providers.get(entry.model) ?? []) {
          pairs.add(`${provider}/${entry.model}`)
        }
      }
    }
  }
  return { pairs: [...pairs], operations: [...operations] }
}

/**
 * Project a stored record onto the command's view.
 *
 * The record is read through `virtualModels`, falling back to the deprecated
 * `groups` alias a v2 record still carries (the alias is a read/write
 * convenience, not a second stored field).
 * @param record - the public key record.
 * @param catalogue - the catalogue, when one is loaded.
 * @returns the raw axes and the effective set.
 */
export function viewOf(record: PublicKeyRecord, catalogue?: EntitlementCatalogue): KeyEntitlementView {
  const models = [...(record.models ?? [])]
  const virtualModels = [...(record.virtualModels ?? record.groups ?? [])]
  const operations = [...(record.operations ?? [])]
  const budgetTags = [...budgetTagList(record)]
  return {
    models,
    virtualModels,
    operations,
    budgetTags,
    effective: effectiveOf(catalogue, models, virtualModels, operations),
  }
}

/**
 * One update axis: `--no-…` clears it, values replace it, absence leaves it.
 *
 * The three cases are distinct on purpose. `null` is "clear", a list is
 * "replace", and an omitted field is "unchanged" — an update that names no
 * entitlement axis must not silently empty one.
 * @param clear - whether the caller passed the axis's `--no-…` flag.
 * @param values - the axis's named values.
 * @param axis - the field to set.
 * @returns the partial update, empty when the caller named nothing.
 */
function clearedOr(
  clear: boolean,
  values: readonly string[],
  axis: 'models' | 'virtualModels' | 'operations' | 'budgetTags',
): UpdateControlKeyInput {
  if (!clear && values.length === 0) return {}
  const value = clear ? null : values
  switch (axis) {
    case 'models': return { models: value }
    case 'virtualModels': return { virtualModels: value }
    case 'operations': return { operations: value }
    case 'budgetTags': return { budgetTags: value }
  }
}

/**
 * The key's `--json` document, without the secret.
 * @param record - the public key record.
 * @param catalogue - the catalogue, when one is loaded.
 * @returns the stable shape `create`, `update`, `show` and `list` share.
 */
function keyDocument(record: PublicKeyRecord, catalogue?: EntitlementCatalogue): Record<string, unknown> {
  const view = viewOf(record, catalogue)
  return {
    id: record.id,
    name: record.name,
    orgId: record.orgId,
    disabled: record.disabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.orgUnitId === undefined ? {} : { orgUnitId: record.orgUnitId }),
    ...(record.path === undefined ? {} : { path: record.path }),
    // The two grants, side by side: `models` is the provider-address grant and
    // `virtualModels` the virtual-model-address grant.
    models: view.models,
    virtualModels: view.virtualModels,
    operations: view.operations,
    budgetTags: view.budgetTags,
    effective: view.effective,
  }
}

/** The next command a missing key id suggests. */
function idRequired(sub: string): UsageError {
  return new UsageError(`keys ${sub}: a key id is required`, 'aifudogs keys list')
}

/**
 * Run one write/read through the service, turning its `invalid_request` into
 * the CLI's usage error.
 *
 * The listener answers the same refusal with `400`; the CLI reports it as a
 * usage error so a typo in an entitlement axis exits `2`, not `1`.
 * @param action - the service call.
 * @param next - the command that would fix the input.
 * @returns the call's result.
 * @throws {UsageError} when the service refuses the input.
 */
async function guarded<T>(action: () => Promise<T>, next: string): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof GatewayError && error.code === 'invalid_request') {
      throw new UsageError(error.message, next)
    }
    throw error
  }
}

/** The materialized path the four legacy flags still render, when any is named. */
function legacyPath(command: KeysCommand, orgId: string): string | undefined {
  if (command.department === undefined) return undefined
  return scopePath({
    orgId,
    departmentId: command.department,
    ...(command.team === undefined ? {} : { teamId: command.team }),
    ...(command.project === undefined ? {} : { projectId: command.project }),
    ...(command.application === undefined ? {} : { applicationId: command.application }),
  })
}

/** The unit id a materialized path names. */
function unitOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/**
 * The create body, as one shape for the store and for the admin API.
 *
 * Both writers validate the same input with the same service, so a create that
 * goes through the listener and one that goes straight to the store must be the
 * same request; this is that request.
 * @param command - the parsed command.
 * @param orgId - the tenant, for the legacy department/team/project path.
 * @returns the issue input, without `orgId` (the scope carries it).
 * @throws {UsageError} from {@link foldEntitlement} on a malformed axis.
 */
function issueInput(command: KeysCommand, orgId: string): IssueControlKeyInput {
  const entitlement = foldEntitlement(command)
  const path = command.path ?? command.unit ?? legacyPath(command, orgId)
  return {
    name: command.name ?? 'default',
    ...(path === undefined ? {} : { path, orgUnitId: unitOf(path) }),
    ...(entitlement.models.length === 0 ? {} : { models: entitlement.models }),
    ...(entitlement.virtualModels.length === 0 ? {} : { virtualModels: entitlement.virtualModels }),
    ...(entitlement.operations.length === 0 ? {} : { operations: entitlement.operations }),
    ...(entitlement.budgetTags.length === 0 ? {} : { budgetTags: entitlement.budgetTags }),
    ...(command.dataRegion === undefined ? {} : { dataRegion: command.dataRegion }),
  }
}

/**
 * The update body, as one shape for the store and for the admin API.
 *
 * An axis that is neither named nor cleared stays absent, so a PATCH cannot
 * accidentally empty a grant; `--no-…` is the only way to clear, and it spells
 * the cleared list as `[]`.
 * @param command - the parsed command.
 * @returns the update input; empty when the command names nothing.
 * @throws {UsageError} from {@link foldEntitlement} on a malformed axis.
 */
function updateInput(command: KeysCommand): UpdateControlKeyInput {
  const entitlement = foldEntitlement(command)
  return {
    ...(command.name === undefined ? {} : { name: command.name }),
    ...clearedOr(command.noModels, entitlement.models, 'models'),
    ...clearedOr(command.noVirtualModels, entitlement.virtualModels, 'virtualModels'),
    ...clearedOr(command.noOperations, entitlement.operations, 'operations'),
    ...clearedOr(command.noBudgetTags, entitlement.budgetTags, 'budgetTags'),
  }
}

/** The compact entitlements column the human `keys list` shows. */
function summaryOf(record: PublicKeyRecord, catalogue?: EntitlementCatalogue): string {
  const view = viewOf(record, catalogue)
  const parts = [
    `${view.effective.pairs.length} pair(s)`,
    `${view.models.length} direct ref(s)`,
    `${view.virtualModels.length} virtual model(s)`,
    `${view.operations.length} op(s)`,
    `${view.budgetTags.length} tag(s)`,
  ]
  return view.effective.pairs.length === 0 && view.virtualModels.length === 0 && view.operations.length === 0
    ? 'no entitlement (fail-closed)'
    : parts.join(' · ')
}

/** Render one key's entitlement lines, the two grants on their own lines. */
function printEntitlement(prefix: string, view: KeyEntitlementView): void {
  const list = (values: readonly string[]): string => values.length === 0 ? '(none)' : values.join(', ')
  console.log(`${prefix}models         ${list(view.models)}`)
  console.log(`${prefix}virtualModels  ${list(view.virtualModels)}`)
  console.log(`${prefix}operations     ${list(view.operations)}`)
  console.log(`${prefix}budget tags    ${list(view.budgetTags)}`)
  console.log(`${prefix}effective      ${view.effective.pairs.length === 0 ? '(no pairs)' : view.effective.pairs.join(', ')}`)
  if (view.operations.includes('All')) {
    console.log(`${prefix}               All = every operation the model supports at request time`)
  }
}

/**
 * Run the keys command.
 * @param command - the parsed command.
 * @param context - the identity path (legacy call form) or the full context.
 * @returns the exit code.
 * @throws {UsageError} on a malformed entitlement or a store the subcommand cannot use.
 * @throws {StartupError} when the identity document or a key lookup fails.
 */
export async function runKeys(command: KeysCommand, context: KeysContext | string): Promise<number> {
  const resolved: KeysContext = typeof context === 'string' ? { identityFile: context } : context
  if (command.sub === 'migrate-entitlements') {
    if (resolved.control === undefined) {
      throw new UsageError(
        'keys migrate-entitlements: the control-plane key store is required; --identity selects a local document that has no entitlement to migrate',
        'aifudogs keys migrate-entitlements --virtual-model v_all --operations chat:complete --actor you@example.com --dry-run',
      )
    }
    return migrate(command, resolved.control)
  }
  if (resolved.control !== undefined) {
    // The control-plane process is the only publisher of the signed bundle: a
    // direct store write is an authoring act the data plane never sees. So the
    // listener is tried first, and only a plane that cannot answer falls back
    // to the store — visible, with the command that publishes it. A caller
    // that names no listener wants the store (the identity-free tests and
    // library callers), so it gets no note.
    if (resolved.listener !== undefined) {
      const absent = command.offline ? 'offline' : await listenerAbsence(resolved.listener)
      if (absent === undefined) return runThroughListener(command, resolved.control, resolved.listener)
      return unpublished(command, await runControl(command, resolved.control), absent)
    }
    return runControl(command, resolved.control)
  }
  return runIdentity(command, resolved.identityFile)
}

/** The admin API prefix, matching `org`, `budgets` and `config`. */
function planePrefix(url: string): string {
  return `${url.replace(/\/$/, '')}/admin/api/admin`
}

/** How long the reachability probe may take; a probe is not a mutation. */
const LISTENER_PROBE_MS = 2_000

/** How long a key mutation may take. */
const LISTENER_CALL_MS = 10_000

/** One bound admin client for the key routes. */
function planeClient(listener: KeyListener, timeoutMs: number): AdminClient {
  return createAdminClient({
    baseUrl: planePrefix(listener.url),
    token: listener.token,
    timeoutMs,
    fetch: listener.fetch,
  })
}

/**
 * Is there a listener that can publish?
 *
 * The probe is `GET /bundle/mode`, the same route `config publish` reads, so
 * the two commands agree on what "the plane is there" means. A plane that
 * answers any other way — including a `401` or a `5xx` — is present, and its
 * refusal is the caller's to report: only a `404`/`501` (a build without the
 * bundle API) or a transport failure means nothing can publish here.
 * @param listener - the connection.
 * @returns why the plane cannot publish, or `undefined` when it can.
 */
async function listenerAbsence(listener: KeyListener): Promise<string | undefined> {
  try {
    await planeClient(listener, LISTENER_PROBE_MS).call('GET', '/bundle/mode')
    return undefined
  } catch (error) {
    if (routeAbsent(error)) return `the control plane serves no ${(error as AdminApiError).path}`
    if (error instanceof AdminApiError) return undefined
    return `no control-plane listener at ${listener.url}`
  }
}

/**
 * Call one key route, turning a refused input into a usage error.
 *
 * A `400` from these routes is the same refusal the store-level service raises
 * — an unknown model, a malformed address, an unknown operation — so the CLI
 * reports it as exit `2` rather than exit `1`.
 * @param client - the bound client.
 * @param method - the HTTP method.
 * @param path - the route under the admin prefix.
 * @param body - the JSON body, when the call has one.
 * @returns the decoded response.
 * @throws {UsageError} when the plane refuses the input.
 */
async function callPlane<T>(
  client: AdminClient,
  method: AdminHttpMethod,
  path: string,
  body?: unknown,
): Promise<T> {
  try {
    return await client.call<T>(method, path, body)
  } catch (error) {
    if (error instanceof AdminApiError && error.status === 400) {
      throw new UsageError(`keys: ${error.message}`, 'aifudogs keys --help')
    }
    throw error
  }
}

/** One key list row, as the plane sends it: the record plus its publication state. */
type PlaneKeyRow = PublicKeyRecord & { readonly state?: string }

/**
 * What the plane did with the write, in one line.
 *
 * The version is read after the mutation because the plane decides: strict
 * mode stages a draft, dev auto-publishes. Both are reported, so a `keys`
 * write never looks applied when it is only authored.
 * @param client - the bound client.
 * @returns the line, or `''` when the history could not be read.
 */
async function publicationOf(client: AdminClient): Promise<string> {
  try {
    const versions = await client.call<readonly unknown[]>('GET', '/bundle/versions')
    let newest: { version: number; state: string } | undefined
    for (const row of versions) {
      if (!isRecord(row) || typeof row['version'] !== 'number') continue
      if (newest === undefined || row['version'] > newest.version) {
        newest = { version: row['version'], state: typeof row['state'] === 'string' ? row['state'] : 'draft' }
      }
    }
    if (newest === undefined) return t('cli.keys.noBundle')
    return newest.state === 'active'
      ? t('cli.keys.publishedActive', { version: String(newest.version) })
      : t('cli.keys.publishedDraft', { version: String(newest.version) })
  } catch {
    return ''
  }
}

/**
 * Write one line to the stream that carries it.
 * @param command - the parsed command, for the output mode.
 * @param message - the line.
 */
function notify(command: KeysCommand, message: string): void {
  if (message.length === 0) return
  if (command.json) console.error(message)
  else console.log(message)
}

/**
 * Report a store write that no publisher has picked up.
 *
 * The note goes to stderr under `--json`, so the document stays parseable. A
 * read has nothing to publish, so `list` and `show` stay quiet.
 * @param command - the parsed command.
 * @param code - the exit code the write produced.
 * @param why - why the plane could not publish.
 * @returns the exit code, unchanged.
 */
function unpublished(command: KeysCommand, code: number, why: string): number {
  const writing = command.sub !== 'list' && command.sub !== 'show'
  if (code === 0 && writing) {
    notify(command, t('cli.keys.notPublished', { why }))
    notify(command, t('cli.keys.publishNext'))
  }
  return code
}

/**
 * Run a keys subcommand through the control plane's admin API.
 *
 * The plane validates with the same service the store path uses, attributes the
 * write to the authenticated admin principal, and then does what its deployment
 * mode says: auto-publish in `dev`, stage a draft under `strictVersionMode`.
 * The CLI never decides that, which is the invariant this path exists for.
 * @param command - the parsed command.
 * @param control - the catalogue and the tenant; no store access is needed.
 * @param listener - the connection.
 * @returns the exit code.
 */
async function runThroughListener(
  command: KeysCommand,
  control: ControlKeys,
  listener: KeyListener,
): Promise<number> {
  const client = planeClient(listener, LISTENER_CALL_MS)
  const stateLine = (state: string | undefined): string => state === undefined ? '' : `${state}  `

  switch (command.sub) {
    case 'list': {
      const rows = await callPlane<readonly PlaneKeyRow[]>(client, 'GET', '/keys')
      if (command.json) printJson(rows.map(row => keyDocument(row, control.catalogue)))
      else if (rows.length === 0) console.log(t('cli.keys.none'))
      else {
        for (const row of rows) {
          const mark = row.disabled ? '✗' : '✓'
          console.log(`${mark} ${row.id}  ${row.name}  org=${row.orgId}  ${stateLine(row.state)}${summaryOf(row, control.catalogue)}`)
        }
      }
      return 0
    }

    case 'create': {
      const issued = await callPlane<{ record: PublicKeyRecord; plaintext: string }>(
        client, 'POST', '/keys', issueInput(command, control.scope.orgId),
      )
      const document = { ...keyDocument(issued.record, control.catalogue), secret: issued.plaintext }
      if (command.json) printJson(document)
      else {
        console.log(t('cli.keys.created', { id: issued.record.id, name: issued.record.name }))
        console.log(t('cli.keys.secret', { secret: issued.plaintext }))
        console.log(t('cli.keys.shownOnce'))
        printEntitlement('  ', viewOf(issued.record, control.catalogue))
      }
      // The publication line is the only place a script learns whether the
      // write is live or merely drafted, so `--json` gets it on stderr too.
      notify(command, await publicationOf(client))
      return 0
    }

    case 'update': {
      if (command.id === undefined || command.id.length === 0) throw idRequired('update')
      const body = updateInput(command)
      if (Object.keys(body).length === 0) {
        throw new UsageError(
          'keys update: nothing to change; name an axis (--model/--virtual-model/--operations/--budget-tag), clear one (--no-…), or pass --name',
          'aifudogs keys update <id> --name ci',
        )
      }
      const updated = await callPlane<PublicKeyRecord>(client, 'PATCH', `/keys/${encodeURIComponent(command.id)}`, body)
      if (command.json) printJson(keyDocument(updated, control.catalogue))
      else {
        console.log(`updated key ${updated.id} (${updated.name})`)
        printEntitlement('  ', viewOf(updated, control.catalogue))
      }
      notify(command, await publicationOf(client))
      return 0
    }

    case 'show': {
      if (command.id === undefined || command.id.length === 0) throw idRequired('show')
      const rows = await callPlane<readonly PlaneKeyRow[]>(client, 'GET', '/keys')
      const record = rows.find(entry => entry.id === command.id)
      if (record === undefined) throw missingKey(command.id, control.scope.orgId)
      if (command.json) printJson(keyDocument(record, control.catalogue))
      else {
        console.log(`${record.disabled ? '✗' : '✓'} ${record.id}  ${record.name}`)
        console.log(`  org         ${record.orgId}`)
        if (record.path !== undefined) console.log(`  unit        ${record.path}`)
        else if (record.orgUnitId !== undefined) console.log(`  unit        ${record.orgUnitId}`)
        if (record.state !== undefined) console.log(`  state       ${record.state}`)
        printEntitlement('  ', viewOf(record, control.catalogue))
      }
      return 0
    }

    case 'rotate': {
      if (command.id === undefined || command.id.length === 0) {
        throw new StartupError({ stage: 'usage', cause: t('cli.keys.rotateNeedsId'), next: 'aifudogs keys list' })
      }
      const issued = await callPlane<{ record: PublicKeyRecord; plaintext: string }>(
        client,
        'POST',
        `/keys/${encodeURIComponent(command.id)}/rotate`,
        command.overlapMs === undefined ? {} : { overlapMs: command.overlapMs },
      )
      const result = { id: issued.record.id, secret: issued.plaintext }
      if (command.json) printJson(result)
      else {
        console.log(t('cli.keys.rotated', { id: result.id }))
        console.log(t('cli.keys.newSecret', { secret: result.secret }))
      }
      notify(command, await publicationOf(client))
      return 0
    }

    case 'revoke': {
      if (command.id === undefined || command.id.length === 0) {
        throw new StartupError({ stage: 'usage', cause: t('cli.keys.rotateNeedsId'), next: 'aifudogs keys list' })
      }
      const revoked = await callPlane<PublicKeyRecord>(
        client, 'POST', `/keys/${encodeURIComponent(command.id)}/revoke`, {},
      )
      if (command.json) printJson({ id: revoked.id, disabled: revoked.disabled })
      else {
        console.log(t('cli.keys.revoked', { id: revoked.id, name: revoked.name }))
      }
      notify(command, await publicationOf(client))
      return 0
    }

    case 'migrate-entitlements':
      return migrate(command, control)
  }
}

/** The startup failure a key id that is not in the plane's list produces. */
function missingKey(id: string, orgId: string): StartupError {
  return new StartupError({
    stage: 'identity',
    cause: `no key "${id}" in ${orgId}`,
    expected: 'a key id from `aifudogs keys list`',
    received: id,
    next: 'aifudogs keys list',
  })
}

/**
 * Run a keys subcommand against the control-plane store.
 * @param command - the parsed command.
 * @param control - the service, catalogue, audit and scope.
 * @returns the exit code.
 */
async function runControl(command: KeysCommand, control: ControlKeys): Promise<number> {
  switch (command.sub) {
    case 'list': {
      const records = await guarded(() => control.keys.list(control.scope), 'aifudogs keys list')
      const rows = records.map(record => keyDocument(record, control.catalogue))
      if (command.json) printJson(rows)
      else if (records.length === 0) console.log(t('cli.keys.none'))
      else {
        for (const record of records) {
          const mark = record.disabled ? '✗' : '✓'
          console.log(`${mark} ${record.id}  ${record.name}  org=${record.orgId}  ${summaryOf(record, control.catalogue)}`)
        }
      }
      return 0
    }

    case 'create': {
      const issued = await guarded(
        () => control.keys.issue(control.scope, issueInput(command, control.scope.orgId)),
        'aifudogs keys create --help',
      )
      const document = { ...keyDocument(issued.record, control.catalogue), secret: issued.plaintext }
      if (command.json) printJson(document)
      else {
        console.log(t('cli.keys.created', { id: issued.record.id, name: issued.record.name }))
        console.log(t('cli.keys.secret', { secret: issued.plaintext }))
        console.log(t('cli.keys.shownOnce'))
        printEntitlement('  ', viewOf(issued.record, control.catalogue))
      }
      return 0
    }

    case 'update': {
      if (command.id === undefined || command.id.length === 0) throw idRequired('update')
      const input = updateInput(command)
      if (Object.keys(input).length === 0) {
        throw new UsageError(
          'keys update: nothing to change; name an axis (--model/--virtual-model/--operations/--budget-tag), clear one (--no-…), or pass --name',
          'aifudogs keys update <id> --name ci',
        )
      }
      const updated = await guarded(
        () => control.keys.update(control.scope, command.id!, input),
        'aifudogs keys update <id> --help',
      )
      if (updated === undefined) throw missingKey(command.id, control.scope.orgId)
      if (command.json) printJson(keyDocument(updated, control.catalogue))
      else {
        console.log(`updated key ${updated.id} (${updated.name})`)
        printEntitlement('  ', viewOf(updated, control.catalogue))
      }
      return 0
    }

    case 'show': {
      if (command.id === undefined || command.id.length === 0) throw idRequired('show')
      const records = await guarded(() => control.keys.list(control.scope), 'aifudogs keys list')
      const record = records.find(entry => entry.id === command.id)
      if (record === undefined) throw missingKey(command.id, control.scope.orgId)
      if (command.json) printJson(keyDocument(record, control.catalogue))
      else {
        console.log(`${record.disabled ? '✗' : '✓'} ${record.id}  ${record.name}`)
        console.log(`  org         ${record.orgId}`)
        if (record.path !== undefined) console.log(`  unit        ${record.path}`)
        else if (record.orgUnitId !== undefined) console.log(`  unit        ${record.orgUnitId}`)
        printEntitlement('  ', viewOf(record, control.catalogue))
      }
      return 0
    }

    case 'rotate': {
      if (command.id === undefined || command.id.length === 0) {
        throw new StartupError({ stage: 'usage', cause: t('cli.keys.rotateNeedsId'), next: 'aifudogs keys list' })
      }
      const issued = await guarded(
        () => control.keys.rotate(control.scope, command.id!, command.overlapMs ?? 0),
        'aifudogs keys list',
      )
      const result = { id: issued.record.id, secret: issued.plaintext }
      if (command.json) printJson(result)
      else {
        console.log(t('cli.keys.rotated', { id: result.id }))
        console.log(t('cli.keys.newSecret', { secret: result.secret }))
      }
      return 0
    }

    case 'revoke': {
      if (command.id === undefined || command.id.length === 0) {
        throw new StartupError({ stage: 'usage', cause: t('cli.keys.rotateNeedsId'), next: 'aifudogs keys list' })
      }
      const revoked = await guarded(
        () => control.keys.revoke(control.scope, command.id!),
        'aifudogs keys list',
      )
      if (command.json) printJson({ id: revoked.id, disabled: revoked.disabled })
      else console.log(t('cli.keys.revoked', { id: revoked.id, name: revoked.name }))
      return 0
    }

    case 'migrate-entitlements':
      return migrate(command, control)
  }
}

/** One key's before/after, as the migration preview spells it. */
function migrationLine(preview: KeyEntitlementMigrationPreview): string {
  const before = preview.models.length === 0 && preview.virtualModels.length === 0 && preview.operations.length === 0
    ? '(no entitlement)'
    : `models=[${preview.models.join(', ')}] virtualModels=[${preview.virtualModels.join(', ')}] operations=[${preview.operations.join(', ')}]`
  const after = `virtualModels=[${preview.proposed.virtualModels.join(', ')}] operations=[${preview.proposed.operations.join(', ')}]`
  return `  ${preview.keyId}  ${before} → ${after}`
}

/**
 * `keys migrate-entitlements` — the explicit, audited migration.
 *
 * A dry run is the default and writes nothing; `--apply` writes. The exit code
 * is the monitoring contract: `0` for a completed run (including a dry run that
 * found pending work) and for an apply that wrote nothing because there was
 * nothing to do; `3` when `--apply` was attempted and the migration refused;
 * `2` (thrown as a `UsageError`) for a malformed invocation or an unknown
 * virtual model.
 *
 * The migration must not infer a virtual-model ref from a direct pair: the VM
 * definition is live, so a pair-derived ref would grant the VM's future
 * membership. The operator names the VM explicitly.
 * @param command - the parsed command.
 * @param control - the service, audit, catalogue and scope.
 * @returns the exit code.
 * @throws {UsageError} when a required flag is missing or the VM is unknown.
 */
async function migrate(command: KeysCommand, control: ControlKeys): Promise<number> {
  const named = command.virtualModels
  if (named.length !== 1) {
    throw new UsageError(
      'keys migrate-entitlements: exactly one --virtual-model v_… is required',
      'aifudogs keys migrate-entitlements --virtual-model v_all --operations chat:complete --actor you@example.com --dry-run',
    )
  }
  const virtualModel = named[0]!.trim().toLowerCase()
  if (!isAddressableId(virtualModel)) {
    throw new UsageError(
      `keys migrate-entitlements: --virtual-model "${named[0]}" is not a virtual-model id`,
      'aifudogs registry virtual-models list',
    )
  }
  const entitlement = foldEntitlement(command)
  if (entitlement.operations.length === 0) {
    throw new UsageError(
      'keys migrate-entitlements: --operations is required; |O| = 0 is not a legal entitlement (Q26)',
      'aifudogs keys migrate-entitlements --virtual-model v_all --operations chat:complete --actor you@example.com',
    )
  }
  const actor = command.actor?.trim()
  if (actor === undefined || actor.length === 0) {
    throw new UsageError(
      'keys migrate-entitlements: --actor is required; the audit trail must name the human',
      'aifudogs keys migrate-entitlements --virtual-model v_all --operations chat:complete --actor you@example.com',
    )
  }
  if (!catalogueVirtualModels(control.catalogue).some(entry => entry.id === virtualModel)) {
    throw new UsageError(
      `keys migrate-entitlements: the virtual model "${virtualModel}" is not in the loaded registry; v_all is created by hand`,
      'aifudogs registry virtual-models list',
    )
  }
  const dryRun = !command.apply
  let result: KeyEntitlementMigrationResult
  try {
    result = await migrateKeyEntitlements({
      keys: control.keys,
      catalogue: control.catalogue,
      scope: control.scope,
      virtualModel,
      operations: entitlement.operations,
      actor,
      audit: control.audit,
      dryRun,
    })
  } catch (error) {
    if (error instanceof GatewayError && !dryRun) {
      if (command.json) printJson({ ok: false, error: { code: error.code, message: error.message } })
      else console.error(`migration refused: ${error.message}`)
      return 3
    }
    if (error instanceof GatewayError) {
      throw new UsageError(error.message, 'aifudogs registry virtual-models show ' + virtualModel)
    }
    throw error
  }
  if (command.json) printJson(result)
  else {
    console.log(`virtual model ${result.virtualModel}`)
    console.log(`operations    ${result.operations.join(', ')}${result.operations.includes('All') ? '  (All: every model-supported operation)' : ''}`)
    console.log(result.dryRun
      ? 'mode          dry run (pass --apply to write)'
      : `mode          apply — ${result.migrated} key(s) written`)
    if (result.keys.length === 0) console.log('  no key resolves to zero models: nothing to migrate')
    for (const preview of result.keys) console.log(migrationLine(preview))
  }
  return 0
}

/**
 * Run a keys subcommand against the local identity document.
 *
 * The document predates model entitlements: it carries no catalogue and no
 * operation vocabulary, so the entitlement axes are refused rather than written
 * unvalidated. `--budget-tag` is the one axis the document already understood
 * (as the singular alias), and it keeps working here.
 * @param command - the parsed command.
 * @param identityFile - the document path.
 * @returns the exit code.
 * @throws {UsageError} when the subcommand or a flag needs the control store.
 */
async function runIdentity(command: KeysCommand, identityFile: string): Promise<number> {
  if (command.sub === 'update' || command.sub === 'show') {
    throw new UsageError(
      `keys ${command.sub}: the local identity document has no entitlement to ${command.sub === 'show' ? 'show' : 'update'}; run against the control-plane store (drop --identity)`,
      'aifudogs keys list',
    )
  }
  if (command.models.length > 0 || command.virtualModels.length > 0 || command.operations.length > 0
    || command.noModels || command.noVirtualModels || command.noOperations || command.noBudgetTags) {
    throw new UsageError(
      'keys: --model, --virtual-model, --operations and --no-… need the control-plane key store; --identity selects the local document',
      'aifudogs keys create --help',
    )
  }
  const path = resolve(command.identity ?? identityFile)
  const document = readDocument(path, command.org ?? 'default')

  if (command.sub === 'list') {
    const rows = document.keys.map(record => ({
      id: record.id,
      name: record.name,
      disabled: record.disabled,
      createdAt: record.createdAt,
      orgId: record.orgId,
      orgUnitId: record.orgUnitId,
      path: record.path,
      budgetTagId: record.budgetTagId,
    }))
    if (command.json) printJson(rows)
    else if (rows.length === 0) console.log(t('cli.keys.none'))
    else for (const row of rows) console.log(t('cli.keys.row', { mark: row.disabled ? '✗' : '✓', id: row.id, name: row.name, org: row.orgId }))
    return 0
  }

  const store = new VirtualKeyStore({ records: document.keys })
  const org = command.org ?? document.org.orgId

  if (command.sub === 'create') {
    // D81: the key names one node. `--path` is the open form; the four legacy
    // flags still work and render the legacy path, so an existing script is
    // not broken by the change.
    const explicit = command.path ?? command.unit
    const legacy = explicit === undefined && command.department !== undefined
      ? {
        orgId: org,
        departmentId: command.department,
        ...(command.team !== undefined ? { teamId: command.team } : {}),
        ...(command.project !== undefined ? { projectId: command.project } : {}),
        ...(command.application !== undefined ? { applicationId: command.application } : {}),
      }
      : undefined
    const target = explicit ?? (legacy !== undefined ? scopePath(legacy) : scopePath({ orgId: org }))
    const legacyKinds = [
      ...(legacy !== undefined && command.department !== undefined ? ['dept'] : []),
      ...(legacy !== undefined && command.team !== undefined ? ['team'] : []),
      ...(legacy !== undefined && command.project !== undefined ? ['project'] : []),
      ...(legacy !== undefined && command.application !== undefined ? ['app'] : []),
    ]
    const tree = ensureOrgTreePath(document.org, target, legacyKinds)
    const orgUnitId = target.slice(target.lastIndexOf('/') + 1)
    const issued = await store.issue({
      name: command.name ?? 'default',
      orgId: org,
      orgUnitId,
      path: target,
      // D88: 0-N tags; the singular field is kept as the first-tag alias.
      ...(command.budgetTags.length > 0
        ? { budgetTags: command.budgetTags, budgetTagId: command.budgetTags[0]! }
        : {}),
      ...(command.dataRegion !== undefined ? { dataRegion: command.dataRegion } : {}),
    })
    await writeDocument(path, { version: 2, org: tree, keys: store.records })
    const result = {
      id: issued.record.id,
      name: issued.record.name,
      orgId: issued.record.orgId,
      secret: issued.plaintext,
    }
    if (command.json) printJson(result)
    else {
      console.log(t('cli.keys.created', { id: result.id, name: result.name }))
      console.log(t('cli.keys.secret', { secret: result.secret }))
      console.log(t('cli.keys.shownOnce'))
    }
    return 0
  }

  if (command.id === undefined) {
    throw new StartupError({
      stage: 'usage',
      cause: t('cli.keys.rotateNeedsId'),
      next: 'aifudogs keys list',
    })
  }

  if (command.sub === 'rotate') {
    const issued = await store.rotate(command.id, { overlapMs: command.overlapMs ?? 0 })
    await writeDocument(path, { version: 2, org: document.org, keys: store.records })
    const result = { id: issued.record.id, secret: issued.plaintext }
    if (command.json) printJson(result)
    else {
      console.log(t('cli.keys.rotated', { id: result.id }))
      console.log(t('cli.keys.newSecret', { secret: result.secret }))
    }
    return 0
  }

  const revoked: VirtualKeyRecord = store.revoke(command.id)
  await writeDocument(path, { version: 2, org: document.org, keys: store.records })
  if (command.json) printJson({ id: revoked.id, disabled: revoked.disabled })
  else console.log(t('cli.keys.revoked', { id: revoked.id, name: revoked.name }))
  return 0
}
