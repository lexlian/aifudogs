// SPDX-License-Identifier: Apache-2.0
/**
 * Control-plane key management (D40).
 *
 * The console's Keys screen needs an admin API, and the CLI's local identity
 * file is not a multi-host store. Keys are therefore Argon2id records in the
 * control database, issued/rotated/revoked here and delivered to the data plane
 * inside the same signed bundle as the policy.
 *
 * The plaintext leaves this module exactly once, at issue or rotate. The store
 * keeps only the hash and salt, and every read for the admin API strips them.
 *
 * **This module owns entitlement validation.** A key is a set of concrete
 * `(provider, model)` pairs, a set of virtual-model references, and a set of
 * operations; issue and update refuse a record that resolves to nothing,
 * that names a pair outside the catalogue ceiling, that names an unknown or
 * empty virtual model, or that grants an unknown operation. The registry
 * package is not a dependency of the control plane — the package graph forbids
 * that edge — so the catalogue is injected through
 * {@link EntitlementCatalogue}.
 *
 * The **expansion** itself is not written here: the effective model set comes
 * from {@link ./entitlement.ts}, the one implementation the migration and the
 * virtual-model impact read as well. What lives here is the validation's own
 * diagnostics and their order.
 */

import { GatewayError, allImplies, foldOperationGrant } from '@aifudogs/gateway-core'
import type { Operation } from '@aifudogs/gateway-core'
import {
  VirtualKeyStore,
  budgetTagList,
  normaliseEntitlementList,
} from '@aifudogs/gateway-identity'
import type {
  IssuedKey,
  KeyFacts,
  KeyHasher,
  VirtualKeyRecord,
} from '@aifudogs/gateway-identity'
import {
  capabilitiesKnown,
  capabilityModels,
  catalogueFacts,
  catalogueVirtualModels,
  effectiveEntitlement,
  operationCoverage,
} from './entitlement.ts'
import type { EntitlementCatalogue } from './entitlement.ts'
import type { ControlPlaneStore, TenantScope } from './store.ts'

/** A record safe to return over the admin API. */
export type PublicKeyRecord = Omit<VirtualKeyRecord, 'secrets'>

/**
 * The registry facts entitlement validation needs, injected by the
 * composition root.
 *
 * The shape now lives with the expansion rule it feeds
 * ({@link ./entitlement.ts}), so the validation, the migration and the group
 * impact all read the same catalogue facts.
 */
export type { EntitlementCatalogue } from './entitlement.ts'

/** The options the key service takes. */
export interface ControlKeyServiceOptions {
  /** The hasher; defaults to Argon2id with OWASP parameters. */
  readonly hasher?: KeyHasher
  /** The clock, injected for deterministic tests. */
  readonly now?: () => Date
  /**
   * The loaded registry's virtual models and models.
   *
   * When absent, the service validates everything it can without a registry
   * (grammar, the non-empty union, `All` exclusivity, tag existence) and
   * cannot check model, provider or virtual-model existence.
   */
  readonly entitlements?: EntitlementCatalogue
  /**
   * The operation-vocabulary guard.
   *
   * `@aifudogs/gateway-policy` owns the vocabulary; until it exports an
   * `isOperation` guard, the composition root injects one. When absent, the
   * service checks `All` exclusivity but cannot reject an unknown name.
   */
  readonly isOperation?: (name: string) => boolean
}

/** The input to a key issue. */
export type IssueControlKeyInput = KeyFacts

/** The input to a key update. */
export interface UpdateControlKeyInput {
  readonly name?: string
  readonly orgUnitId?: string | null
  readonly path?: string | null
  /** @deprecated Use {@link budgetTags}; `null` clears the whole list. */
  readonly budgetTagId?: string | null
  readonly budgetTags?: readonly string[] | null
  readonly models?: readonly string[] | null
  /** The virtual-model refs; `null` clears the list. */
  readonly virtualModels?: readonly string[] | null
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[] | null
  readonly operations?: readonly string[] | null
  readonly dataRegion?: string | null
}

/** The four entitlement axes a validated write carries. */
interface EntitlementInput {
  readonly models: readonly string[]
  readonly virtualModels: readonly string[]
  readonly operations: readonly string[]
  readonly budgetTags: readonly string[]
}

/**
 * A model address's two segments.
 *
 * Gateway ids are slash-free and match `[a-z0-9][a-z0-9._-]*`; the address
 * therefore has exactly one `/`, after an addressable first segment. The
 * registry owns the same grammar, but the control plane cannot import it.
 */
const MODEL_REF = /^([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/

/**
 * Split a stored model ref.
 * @param ref - the ref, already folded to lower-case.
 * @returns its provider and model, or `undefined` when it is not an address.
 */
function parseModelRef(ref: string): { readonly provider: string; readonly model: string } | undefined {
  const match = MODEL_REF.exec(ref)
  if (match === null) return undefined
  return { provider: match[1]!, model: match[2]! }
}

/**
 * Read one untrusted list field from the admin API.
 *
 * The API casts the request body, not validates it, so the boundary checks the
 * shape before it is normalised: a string would otherwise iterate as
 * characters and become a silently accepted list.
 * @param value - the supplied value.
 * @param field - the field name, for the refusal.
 * @param nullable - whether `null` (clear) is accepted.
 * @returns the list, or `undefined` when the field was omitted.
 */
function listInput(
  value: readonly string[] | null | undefined,
  field: string,
  nullable: boolean,
): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (value === null) {
    if (!nullable) throw new GatewayError('invalid_request', `the key's ${field} cannot be cleared with null`)
    return []
  }
  const raw: unknown = value
  if (!Array.isArray(raw) || raw.some(entry => typeof entry !== 'string')) {
    throw new GatewayError('invalid_request', `the key's ${field} must be a list of strings`)
  }
  return raw as readonly string[]
}

/**
 * Resolve the v3 name and its one-release alias to one list.
 *
 * `virtualModels` is the stored field; `groups` is the deprecated alias the
 * v2 API and record shape used. A writer that names both must agree — storing
 * one silently would make the reader choose a list the caller did not intend.
 * @param virtualModels - the v3 form, when supplied.
 * @param groups - the deprecated alias, when supplied.
 * @param nullable - whether `null` (clear) is accepted.
 * @returns the effective list, or `undefined` when the caller named neither.
 * @throws {GatewayError} when both forms are supplied and disagree.
 */
function virtualModelInput(
  virtualModels: readonly string[] | null | undefined,
  groups: readonly string[] | null | undefined,
  nullable: boolean,
): readonly string[] | undefined {
  const primary = listInput(virtualModels, 'virtualModels', nullable)
  const alias = listInput(groups, 'groups (the deprecated alias of virtualModels)', nullable)
  if (primary !== undefined && alias !== undefined
    && JSON.stringify(normaliseEntitlementList(primary)) !== JSON.stringify(normaliseEntitlementList(alias))) {
    throw new GatewayError(
      'invalid_request',
      'the key names both "virtualModels" and its deprecated alias "groups", and they disagree',
    )
  }
  return primary ?? alias
}

/**
 * Fold a budget-tag list, keeping tag ids verbatim.
 *
 * Tags are registered entities whose ids are not case-folded by the grammar;
 * they are only trimmed and de-duplicated.
 * @param values - the supplied tags.
 * @returns the tags, in first-occurrence order.
 */
function normaliseBudgetTags(values: readonly string[]): readonly string[] {
  return [...new Set(values.map(tag => tag.trim()).filter(tag => tag.length > 0))]
}

/**
 * Resolve the singular/plural budget-tag forms to one list.
 *
 * The contract is that a writer setting both forms agrees; the singular form
 * is a deprecated alias for `budgetTags[0]`.
 * @param budgetTags - the plural form, when supplied.
 * @param budgetTagId - the singular alias, when supplied.
 * @param nullable - whether `null` (clear) is accepted.
 * @returns the effective list, or `undefined` when the caller named neither.
 * @throws {GatewayError} when both forms disagree.
 */
function tagInput(
  budgetTags: readonly string[] | null | undefined,
  budgetTagId: string | null | undefined,
  nullable: boolean,
): readonly string[] | undefined {
  if (budgetTags !== undefined) {
    if (budgetTags === null) {
      if (!nullable) throw new GatewayError('invalid_request', 'the key\'s budgetTags cannot be cleared with null')
      return []
    }
    const tags = normaliseBudgetTags(listInput(budgetTags, 'budgetTags', nullable)!)
    if (budgetTagId !== undefined && budgetTagId !== null && (tags.length === 0 || tags[0] !== budgetTagId)) {
      throw new GatewayError(
        'invalid_request',
        `the first budget tag "${tags[0] ?? ''}" and the budgetTagId "${budgetTagId}" disagree`,
      )
    }
    return tags
  }
  if (budgetTagId === undefined) return undefined
  if (budgetTagId === null) {
    if (!nullable) throw new GatewayError('invalid_request', 'the key\'s budgetTagId cannot be cleared with null')
    return []
  }
  return [budgetTagId]
}

/**
 * The org unit a credential names.
 *
 * The materialized path is the authority when the credential carries one: a
 * tenant-defined kind cannot be named by the four legacy fields. A credential
 * without a path is matched on the most specific field it carries.
 * @param facts - the credential's org facts.
 * @returns the unit's id, or `undefined` when the credential names none.
 */
function unitIdOf(facts: {
  readonly orgUnitId?: string
  readonly path?: string
}): string | undefined {
  const path = facts.path
  if (path !== undefined && path.length > 0) {
    const segments = path.split('/')
    return segments[segments.length - 1]
  }
  return facts.orgUnitId
}

/** The key service. */
export class ControlKeyService {
  private readonly store: ControlPlaneStore
  private readonly hasher: KeyHasher | undefined
  private readonly now: (() => Date) | undefined
  private readonly entitlements: EntitlementCatalogue | undefined
  private readonly isOperation: ((name: string) => boolean) | undefined

  constructor(store: ControlPlaneStore, options: ControlKeyServiceOptions = {}) {
    this.store = store
    this.hasher = options.hasher
    this.now = options.now
    this.entitlements = options.entitlements
    this.isOperation = options.isOperation
  }

  /** Build a store over the tenant's records. */
  private async keyStore(scope: TenantScope): Promise<VirtualKeyStore> {
    return new VirtualKeyStore({
      records: await this.store.listKeyRecords(scope),
      ...(this.hasher !== undefined ? { hasher: this.hasher } : {}),
      ...(this.now !== undefined ? { now: this.now } : {}),
    })
  }

  /** Strip the hash and salt. */
  private publicOf(record: VirtualKeyRecord): PublicKeyRecord {
    const { secrets: _secrets, ...rest } = record
    return rest
  }

  /**
   * Validate one entitlement write.
   *
   * `requireCoverage` is the coverage rule: a key that resolves to no model, or
   * grants no operation, is illegal. An update that touches only unrelated
   * fields passes `false`, so a legacy empty key can still be renamed — it
   * fails closed at the data plane, which is the migration rule, not an edit
   * trap.
   *
   * The expansion itself is not written here: the effective model set comes
   * from {@link effectiveEntitlement}, the one implementation the migration and
   * the virtual-model impact read as well. What stays here is the validation's
   * own diagnostics — the grammar of a ref, the existence of a model, a
   * provider that serves it, the catalogue ceiling, the virtual-model
   * references — and their order, which is the validation's contract.
   * @param scope - the tenant.
   * @param entitlements - the folded lists to write.
   * @param requireCoverage - whether `|M| ≥ 1` and `|O_effective| ≥ 1` are required.
   * @throws {GatewayError} naming the offending ref, virtual model, operation or tag.
   */
  private async assertEntitlements(
    scope: TenantScope,
    entitlements: EntitlementInput,
    requireCoverage: boolean,
  ): Promise<void> {
    const direct = new Set<string>()
    for (const ref of entitlements.models) {
      const parsed = parseModelRef(ref)
      if (parsed === undefined) {
        throw new GatewayError(
          'invalid_request',
          `the model ref "${ref}" is not a "<provider>/<model>" address`,
        )
      }
      direct.add(`${parsed.provider}/${parsed.model}`)
    }

    const catalogue = this.entitlements
    let pairs: ReadonlySet<string> = direct
    if (catalogue === undefined) {
      // Without a registry a virtual model is assumed non-empty; its
      // expansion is the data plane's job. The union check still refuses an
      // empty key.
      pairs = new Set([...direct, ...entitlements.virtualModels])
    } else {
      for (const id of entitlements.virtualModels) {
        // A virtual-model ref is a bare id, never an address: `<vm>/<model>` is
        // not callable, so a slash here is a malformed ref.
        if (id.includes('/')) {
          throw new GatewayError(
            'invalid_request',
            `the virtual-model ref "${id}" is not a single slash-free id`,
          )
        }
        const declared = catalogueVirtualModels(catalogue).find(entry => entry.id === id)
        if (declared === undefined) {
          throw new GatewayError('invalid_request', `the virtual model "${id}" does not exist`)
        }
        if (declared.models.length === 0) {
          throw new GatewayError('invalid_request', `the virtual model "${id}" has no models`)
        }
      }
      const facts = catalogueFacts(catalogue)
      for (const ref of direct) {
        const parsed = parseModelRef(ref)!
        const targets = facts.providers.get(parsed.model)
        if (targets === undefined) {
          throw new GatewayError('invalid_request', `the model "${parsed.model}" does not exist`)
        }
        if (!targets.includes(parsed.provider)) {
          throw new GatewayError(
            'invalid_request',
            `the provider "${parsed.provider}" does not serve the model "${parsed.model}"`,
          )
        }
        if (!facts.ceiling.has(ref)) {
          throw new GatewayError(
            'invalid_request',
            `the model ref "${ref}" is not declared by any virtual model`,
          )
        }
      }
      // The ceiling is live, so the effective set is the shared expansion's
      // answer: the direct refs the ceiling carries, plus the VMs' pairs.
      pairs = effectiveEntitlement(
        { models: entitlements.models, virtualModels: entitlements.virtualModels },
        facts,
      ).pairs
    }

    const named = entitlements.operations.filter(operation => operation !== 'All')
    if (entitlements.operations.includes('All')) {
      // `All` covers every model-supported operation at request time. Naming
      // one it already implies has two readings, so it is refused; naming one
      // it does not imply — discovery, the gateway-owned families — is the
      // only way a key can hold `All` and still reach them.
      const redundant = named.find(operation => allImplies(operation as Operation))
      if (redundant !== undefined) {
        throw new GatewayError(
          'invalid_request',
          `the operation "All" already covers "${redundant}"; name only the operations it does not imply`,
          { operation: redundant },
        )
      }
    }
    if (this.isOperation !== undefined) {
      for (const operation of named) {
        if (!this.isOperation(operation)) {
          throw new GatewayError('invalid_request', `"${operation}" is not a known operation`)
        }
      }
    }

    for (const tag of entitlements.budgetTags) {
      if (!(await this.store.hasBudgetTags(scope, [tag]))) {
        throw new GatewayError('invalid_request', `the budget tag "${tag}" does not exist`)
      }
    }

    if (requireCoverage && pairs.size === 0) {
      throw new GatewayError('invalid_request', 'a key must resolve to at least one model')
    }
    if (requireCoverage) {
      // `|O_effective| ≥ 1`: at least one pair-scoped operation the key holds
      // must be supported by a pair it can still reach. A key that holds only
      // key-scoped operations (`files:*`, `batches:*`, `models:list`) is
      // vacuous and passes. The capability half needs the catalogue's
      // capabilities; a catalogue that predates the projection degrades to
      // the v2 non-emptiness rule rather than reading every model as
      // capability-less and refusing a legal key.
      if (catalogue !== undefined && capabilitiesKnown(catalogue)) {
        const coverage = operationCoverage(entitlements.operations, pairs, capabilityModels(catalogue))
        if (!coverage.vacuous && coverage.supported.length === 0) {
          throw new GatewayError(
            'invalid_request',
            'a key must grant at least one operation a reachable model can perform',
            { code: 'empty_key_operations' },
          )
        }
      } else if (entitlements.operations.length === 0) {
        throw new GatewayError('invalid_request', 'a key must grant at least one operation')
      }
    }
  }

  /**
   * List the tenant's keys.
   * @param scope - the tenant.
   * @returns the public records.
   */
  async list(scope: TenantScope): Promise<PublicKeyRecord[]> {
    return (await this.store.listKeyRecords(scope)).map(record => this.publicOf(record))
  }

  /**
   * Issue a key.
   *
   * The entitlement is validated before anything is written: the four lists
   * are folded to their stored form, then checked against the injected
   * catalogue and the store's budget tags.
   * @param scope - the tenant.
   * @param input - the key's facts.
   * @returns the plaintext and the public record.
   * @throws {GatewayError} when the entitlement is illegal.
   */
  async issue(scope: TenantScope, input: IssueControlKeyInput): Promise<{ readonly plaintext: string; readonly record: PublicKeyRecord }> {
    if (typeof input.name !== 'string' || input.name.length === 0) throw new Error('a key needs a name')
    // A deactivated node keeps its history but may not take new credentials.
    // A supplied path is resolved against the tree before it is stored: an
    // unknown or malformed path used to be written verbatim and then poisoned
    // every later bundle install (the data plane refused the whole key set).
    let unitId: string | undefined
    if (input.path !== undefined) {
      unitId = await this.store.resolveUnitPath(scope, input.path)
    } else {
      unitId = unitIdOf(input)
      if (unitId !== undefined) await this.store.assertUnitActive(scope, unitId)
    }
    // D83: a unit may nominate a default budget tag. It is applied AT ISSUANCE
    // and then pinned to the key, so a later re-org does not re-tag the
    // credential and a renamed tag does not move a closed period. With 0-N
    // tags the default applies only when the caller names no tag at all.
    const explicitTags = tagInput(
      listInput(input.budgetTags, 'budgetTags', false),
      input.budgetTagId,
      false,
    )
    const inheritedTagId = explicitTags === undefined && unitId !== undefined
      ? await this.store.defaultBudgetTagOf(scope, unitId)
      : undefined
    const budgetTags = explicitTags ?? (inheritedTagId === undefined ? [] : [inheritedTagId])
    const models = normaliseEntitlementList(listInput(input.models, 'models', false))
    const virtualModels = normaliseEntitlementList(
      virtualModelInput(input.virtualModels, input.groups, false),
    )
    // The operations axis folds through core's grammar; the All-exclusivity
    // and vocabulary diagnostics below stay here, in this order, as the
    // control plane's contract.
    const operations = foldOperationGrant(listInput(input.operations, 'operations', false) ?? [])
    await this.assertEntitlements(scope, { models, virtualModels, operations, budgetTags }, true)
    const store = await this.keyStore(scope)
    const issued: IssuedKey = await store.issue({
      name: input.name,
      orgId: scope.orgId,
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
      ...(input.principalId !== undefined ? { principalId: input.principalId } : {}),
      ...(input.principalType !== undefined ? { principalType: input.principalType } : {}),
      ...(unitId !== undefined ? { orgUnitId: unitId } : {}),
      ...(input.path !== undefined ? { path: input.path } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(virtualModels.length > 0 ? { virtualModels } : {}),
      ...(operations.length > 0 ? { operations } : {}),
      ...(budgetTags.length > 0 ? { budgetTags } : {}),
      ...(input.dataRegion !== undefined ? { dataRegion: input.dataRegion } : {}),
    })
    await this.store.saveKeyRecord(scope, issued.record)
    return { plaintext: issued.plaintext, record: this.publicOf(issued.record) }
  }

  /**
   * Rotate a key, keeping the old secret for an overlap window.
   * @param scope - the tenant.
   * @param id - the key id.
   * @param overlapMs - the overlap; defaults to 0.
   * @returns the new plaintext and the public record.
   */
  async rotate(scope: TenantScope, id: string, overlapMs = 0): Promise<{ readonly plaintext: string; readonly record: PublicKeyRecord }> {
    const store = await this.keyStore(scope)
    const issued = await store.rotate(id, { overlapMs })
    await this.store.saveKeyRecord(scope, issued.record)
    return { plaintext: issued.plaintext, record: this.publicOf(issued.record) }
  }

  /**
   * Revoke a key.
   * @param scope - the tenant.
   * @param id - the key id.
   * @returns the public record.
   */
  async revoke(scope: TenantScope, id: string): Promise<PublicKeyRecord> {
    const store = await this.keyStore(scope)
    const record = store.revoke(id)
    await this.store.saveKeyRecord(scope, record)
    return this.publicOf(record)
  }

  /**
   * Update a key's non-secret facts, including its entitlement.
   *
   * The id, organization, environment, and secrets are immutable here; rotating
   * is the operation that changes the secret. A `null` list clears that axis.
   * An update that changes no entitlement axis does not re-check coverage, so a
   * legacy key with an empty entitlement can still be renamed (fail-closed at
   * the data plane, not a migration trap).
   * @param scope - the tenant.
   * @param id - the key id.
   * @param input - the fields to change; `null` clears an optional field.
   * @returns the public record, or `undefined` when the key does not exist.
   * @throws {GatewayError} when the entitlement is illegal.
   */
  async update(scope: TenantScope, id: string, input: UpdateControlKeyInput): Promise<PublicKeyRecord | undefined> {
    const existing = await this.store.getKeyRecord(scope, id)
    if (existing === undefined) return undefined
    const cleared = (value: string | null | undefined, current: string | undefined): string | undefined =>
      value === undefined ? current : value === null ? undefined : value
    const orgUnitIdInput = cleared(input.orgUnitId, existing.orgUnitId)
    const path = cleared(input.path, existing.path)
    const dataRegion = cleared(input.dataRegion, existing.dataRegion)
    // A deactivated node keeps its history but may not take new credentials.
    // A path supplied on this write is resolved against the tree exactly as
    // issuance resolves it (an unknown path used to be stored verbatim and
    // then poisoned every later bundle install); a stored path is not
    // re-validated on an unrelated rename.
    let orgUnitId = orgUnitIdInput
    if (input.path !== undefined && input.path !== null) {
      orgUnitId = await this.store.resolveUnitPath(scope, input.path)
    } else {
      const unitId = unitIdOf({
        ...(path !== undefined ? { path } : {}),
        ...(orgUnitIdInput !== undefined ? { orgUnitId: orgUnitIdInput } : {}),
      })
      if (unitId !== undefined) await this.store.assertUnitActive(scope, unitId)
    }

    const modelsInput = listInput(input.models, 'models', true)
    const virtualModelsInput = virtualModelInput(input.virtualModels, input.groups, true)
    const operationsInput = listInput(input.operations, 'operations', true)
    const models = modelsInput === undefined ? normaliseEntitlementList(existing.models) : normaliseEntitlementList(modelsInput)
    const virtualModels = virtualModelsInput === undefined
      ? normaliseEntitlementList(existing.virtualModels ?? existing.groups)
      : normaliseEntitlementList(virtualModelsInput)
    const operations = operationsInput === undefined
      ? foldOperationGrant(existing.operations ?? [])
      : foldOperationGrant(operationsInput)
    const budgetTags = tagInput(
      listInput(input.budgetTags, 'budgetTags', true),
      input.budgetTagId,
      true,
    ) ?? budgetTagList(existing)
    // The coverage guard applies to entitlement writes, not to an unrelated
    // rename: only a write that touches an entitlement axis can make a key
    // resolve to nothing.
    const coverageTouched = modelsInput !== undefined || virtualModelsInput !== undefined || operationsInput !== undefined
    await this.assertEntitlements(scope, { models, virtualModels, operations, budgetTags }, coverageTouched)

    // `exactOptionalPropertyTypes` does not allow an explicit `undefined` on an
    // optional field, so the cleared keys are omitted rather than set.
    const {
      orgUnitId: _unit,
      path: _path,
      budgetTagId: _tag,
      dataRegion: _region,
      models: _models,
      virtualModels: _virtualModels,
      groups: _groups,
      operations: _operations,
      budgetTags: _tags,
      ...base
    } = existing
    const cleaned: VirtualKeyRecord = {
      ...base,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(orgUnitId !== undefined ? { orgUnitId } : {}),
      ...(path !== undefined ? { path } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(virtualModels.length > 0 ? { virtualModels } : {}),
      ...(operations.length > 0 ? { operations } : {}),
      // The singular alias is written as `budgetTags[0]`, never independently.
      ...(budgetTags.length > 0 ? { budgetTags, budgetTagId: budgetTags[0]! } : {}),
      ...(dataRegion !== undefined ? { dataRegion } : {}),
      updatedAt: (this.now?.() ?? new Date()).toISOString(),
    }
    await this.store.saveKeyRecord(scope, cleaned)
    return this.publicOf(cleaned)
  }

  /**
   * The full records, secrets included, for the signed distribution bundle.
   *
   * A revoked key is excluded: its row stays for the audit trail and
   * `keys list`, but shipping it would keep a credential admission may still
   * accept. Exclusion is also what heals a record with a malformed path —
   * revoke it and the next bundle install no longer sees it.
   * @param scope - the tenant.
   * @returns the active records.
   */
  async snapshot(scope: TenantScope): Promise<VirtualKeyRecord[]> {
    return (await this.store.listKeyRecords(scope)).filter(record => record.disabled !== true)
  }
}
