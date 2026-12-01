// SPDX-License-Identifier: Apache-2.0
/**
 * The principal chain.
 *
 * Every credential family resolves to the same chain — organization →
 * department → team → project → application → key → principal — so quota,
 * routing, cache namespace, audit, and billing all read one shape. The chain
 * is checked against the local org tree: a key that names a nonexistent
 * department is denied, not silently granted a partial chain.
 *
 * Federated families (OIDC, service-account JWT, workload identity) enter
 * through verifier seams. The verification itself is a control-plane library
 * concern (`jose`); this module owns the mapping to the chain and the
 * deny-by-default rule when a mapping is missing.
 */

import { pickScope, scopePath } from '@aifudogs/gateway-core'
import type { OrgScope, Principal } from '@aifudogs/gateway-core'
import type { FederatedEntitlementEvaluator, FederatedEntitlementGrant } from './entitlement.ts'
import type { VirtualKeyRecord, VirtualKeyStore } from './keys.ts'
import type { ScimDirectory } from './scim/directory.ts'

/**
 * The resolved ancestry of a request.
 *
 * The scope fields and their grammar are `gateway-core`'s `OrgScope`; the
 * chain adds the credential and principal facts every downstream consumer
 * reads.
 */
export interface PrincipalChain extends OrgScope {
  /** The budget tag the credential is bound to (D27). @deprecated Use {@link budgetTags}. */
  readonly budgetTagId?: string
  /**
   * The budget tags the credential is gated by; 0-N, flat.
   *
   * Copied from the verified record, never recomputed: the chain is a snapshot
   * of what the credential proved.
   */
  readonly budgetTags?: readonly string[]
  /** The direct model refs (`<provider>/<model>`) the credential may call. */
  readonly models?: readonly string[]
  /** The virtual models the credential is entitled through. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the credential may invoke, or `['All']`. */
  readonly operations?: readonly string[]
  /** The caller's permitted data-residency region (D74). */
  readonly dataRegion?: string
  /** The key the request authenticated with. */
  readonly keyId: string
  /** The principal (user or service account). */
  readonly principalId: string
  /** Whether the principal is a human or a service account. */
  readonly principalType: 'user' | 'service_account'
  /** Roles carried by the credential. */
  readonly roles: readonly string[]
}

/** One application node in the local org tree. */
export interface OrgApplication {
  readonly id: string
  /** Optional per-application attributes consumed by ABAC. */
  readonly attributes?: Readonly<Record<string, string>>
}

/** One project node. */
export interface OrgProject {
  readonly id: string
  readonly applications?: readonly OrgApplication[]
}

/** One team node. */
export interface OrgTeam {
  readonly id: string
  readonly projects?: readonly OrgProject[]
}

/** One department node. */
export interface OrgDepartment {
  readonly id: string
  readonly teams?: readonly OrgTeam[]
}

/** One node of the local org tree (D80, D81). */
export interface OrgUnit {
  /** The node id. */
  readonly id: string
  /** The parent's id; absent for the organization root. */
  readonly parentId?: string
  /** The kind the node is: `org`, `department`, `division`, or a tenant's own. */
  readonly kind: string
  /** A human label. */
  readonly name: string
  /** The materialized path, `<orgId>` followed by node ids. */
  readonly path: string
}

/**
 * The local org tree: one org, no control plane.
 *
 * D81: the tree is an open node list, exactly the shape the control plane's
 * `org_unit` table holds. A tenant-defined kind is a node like any other.
 */
export interface OrgTree {
  readonly orgId: string
  /**
   * The tenant's nodes (D80).
   *
   * When present, this list is the whole validation: a credential's `path`
   * must match one of its entries exactly — a prefix check would let a path
   * name a node the tenant never created.
   */
  readonly units?: readonly OrgUnit[]
  /**
   * The legacy nested tree.
   *
   * @deprecated The v1 document shape (D81). Read only by the v1 -> v2
   * migration; new trees are written as {@link OrgTree.units}.
   */
  readonly departments?: readonly OrgDepartment[]
  /**
   * The legacy materialized-path allow-list.
   *
   * @deprecated Superseded by {@link OrgTree.units}, which carries the path on
   * the node itself so the list and the nodes cannot disagree.
   */
  readonly paths?: readonly string[]
}

/** The credential families the resolver accepts. */
export type FederatedFamily = 'oidc' | 'service_account' | 'workload'

/** The credential families the resolver accepts. */
export type CredentialFamily = 'virtual_key' | FederatedFamily | 'ip'

/** Virtual-key evidence. */
export interface VirtualKeyEvidence {
  readonly family: 'virtual_key'
  /** The presented `sk-gw-…` plaintext. */
  readonly presented: string
}

/** Bearer-token evidence (OIDC or service-account JWT). */
export interface BearerEvidence {
  readonly family: 'oidc' | 'service_account'
  readonly token: string
}

/** Workload-identity evidence (SPIFFE / mTLS / cloud identity). */
export interface WorkloadEvidence {
  readonly family: 'workload'
  readonly token: string
}

/** Coarse network-layer evidence. */
export interface IpEvidence {
  readonly family: 'ip'
  readonly address: string
}

/** Any evidence a credential extractor can produce. */
export type CredentialEvidence =
  | VirtualKeyEvidence
  | BearerEvidence
  | WorkloadEvidence
  | IpEvidence

/**
 * Claims a federated verifier proves.
 *
 * The scope fields are `OrgScope`; the verifier adds the principal and its
 * roles. Every credential family produces this shape and the chain builder
 * consumes it, so a claim cannot carry a scope field the chain does not.
 *
 * Two extensions serve the claim-mapped entitlement:
 * {@link attributes} is what a rule matches, and the three lists are the
 * entitlement a workload directory entry supplies directly.
 */
export interface FederatedClaims extends OrgScope {
  /** The principal id. */
  readonly principalId: string
  /** The principal type. */
  readonly principalType: 'user' | 'service_account'
  /** The caller's permitted data-residency region (D74). */
  readonly dataRegion?: string
  /** Roles. */
  readonly roles?: readonly string[]
  /**
   * The claim values the verified token carried, for entitlement rules.
   *
   * A string claim is a one-element value; an array claim keeps its string
   * elements; every other value (number, boolean, object) is skipped, because
   * a rule can only match strings. Token contents are not a secret to the
   * gateway — it verified them — and the map is never written to a key store.
   */
  readonly attributes?: Readonly<Record<string, string | readonly string[]>>
  /**
   * The direct model refs (`<provider>/<model>`) the credential may call.
   *
   * Only the workload family sets these: its directory entry is a list, not a
   * claim set, so there is no rule to evaluate. The resolver's entitlement seam
   * returns them through the same path every other family uses.
   */
  readonly models?: readonly string[]
  /** The virtual models the credential is entitled through. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the credential may invoke, or `['All']`. */
  readonly operations?: readonly string[]
  /**
   * The family that proved these claims.
   *
   * Stamped by {@link resolvePrincipal} on the copy it hands the entitlement
   * evaluator, so one evaluator can dispatch to per-family rules without a
   * second argument; a token can never set it, because the verifier builds the
   * claims object from the payload.
   */
  readonly credentialFamily?: FederatedFamily
}

/** A verifier for one federated family. */
export interface FederatedVerifier {
  /**
   * Verify a token and return its claims.
   * @param token - the bearer or workload token.
   * @returns the claims, or `undefined` when verification fails.
   */
  verify(token: string): Promise<FederatedClaims | undefined>
}

/** The options a resolution is made with. */
export interface PrincipalResolverOptions {
  /** The key store. */
  readonly keys: VirtualKeyStore
  /** The local org tree. */
  readonly tree: OrgTree
  /**
   * The prebuilt index over {@link tree}.
   *
   * The identity set builds it once per snapshot; a caller without one pays a
   * build per resolution, which is correct but wasteful on the request path.
   */
  readonly index?: OrgTreeIndex
  /** The OIDC verifier, when human SSO is enabled. */
  readonly oidc?: FederatedVerifier
  /** The service-account verifier. */
  readonly serviceAccount?: FederatedVerifier
  /** The workload-identity verifier. */
  readonly workload?: FederatedVerifier
  /**
   * The address condition a primary credential must satisfy.
   *
   * An IP address is a network fact, never an identity (D-credential-staging):
   * it narrows a verified credential and can never authenticate by itself.
   */
  readonly ipAllowed?: (address: string) => boolean
  /** The client address to test against the condition, when one is known. */
  readonly clientAddress?: string
  /**
   * The provisioned directory the bundle carried (D-scim-surface).
   *
   * When present, a federated principal the directory knows resolves through
   * the directory: provisioning is authoritative, so a removed group or
   * `active:false` revokes a data-plane bearer on the next bundle. A user the
   * directory does not know keeps the IdP's own mapping.
   */
  readonly scim?: ScimDirectory
  /**
   * The claim-mapped entitlement seam.
   *
   * Called once per federated resolution, with the verified claims plus the
   * family that proved them, and **never** for a virtual key: a key record is
   * the authority for its own lists, and re-mapping them from claims would make
   * two sources of truth. A read-only local file deployment configures none, so
   * its federated callers keep the fail-closed `403 no_covering_grant`.
   */
  readonly entitlements?: FederatedEntitlementEvaluator
}

/**
 * Apply the provisioned directory to verified federated claims.
 *
 * The IdP proves the identity; SCIM supplies the authority. A provisioned
 * user whose chain is incomplete is a deny — never a fallback to the IdP's
 * claims. The join key is the login name, with `externalId` as the
 * fallback, matching the control plane's sign-in resolver.
 *
 * This is the one SCIM→claims seam: the control plane's sign-in resolver calls
 * it too, so provisioning — including `active:false` — means the same thing at
 * both surfaces.
 * @param claims - the verified claims.
 * @param directory - the provisioned directory, when the bundle carried one.
 * @returns the claims to resolve, or `undefined` to deny.
 */
export function applyDirectory(claims: FederatedClaims, directory: ScimDirectory | undefined): FederatedClaims | undefined {
  if (directory === undefined) return claims
  // Offboarding: a provisioned user that was deleted must not fall back to the
  // IdP mapping. Deletion is a tombstone, not the absence of a provisioned
  // user, so it is a deny — the "unknown keeps the IdP mapping" rule
  // below applies only to a principal the directory never provisioned.
  if (directory.isDeleted(claims.principalId)) return undefined
  const user = directory.findUserByName(claims.principalId)
    ?? directory.findUserByExternalId(claims.principalId)
  if (user === undefined) return claims
  if (!user.active) return undefined
  const chain = directory.chainOf(user)
  if (chain === undefined) return undefined
  // The IdP proved the human; the directory must not rename them in audit.
  // The IdP also carried the claim attributes an entitlement rule matches, and
  // the directory has none, so they survive the join: provisioning decides the
  // scope, the token decides which rules its claims select.
  return {
    ...chain,
    principalId: claims.principalId,
    ...(claims.attributes !== undefined ? { attributes: claims.attributes } : {}),
  }
}

/** A resolved request identity. */
export interface PrincipalResolution {
  /** The chain every downstream subsystem reads. */
  readonly chain: PrincipalChain
  /** Which family proved it. */
  readonly family: CredentialFamily
  /** Whether the credential is attributable to a principal at all. */
  readonly attributed: boolean
}

/**
 * An index over the local org tree, used to validate every id in a chain.
 */
export class OrgTreeIndex {
  private readonly departments = new Map<string, Map<string, Map<string, Map<string, Set<string>>>>>()
  private readonly unitPaths: ReadonlySet<string> | undefined

  constructor(private readonly tree: OrgTree) {
    this.unitPaths = tree.units === undefined
      ? undefined
      : new Set(tree.units.map(unit => unit.path))
    for (const department of tree.departments ?? []) {
      const teams = new Map<string, Map<string, Map<string, Set<string>>>>()
      for (const team of department.teams ?? []) {
        const projects = new Map<string, Map<string, Set<string>>>()
        for (const project of team.projects ?? []) {
          const applications = new Map<string, Set<string>>()
          for (const application of project.applications ?? []) {
            applications.set(application.id, new Set(Object.keys(application.attributes ?? {})))
          }
          projects.set(project.id, applications)
        }
        teams.set(team.id, projects)
      }
      this.departments.set(department.id, teams)
    }
  }

  /**
   * Validate a set of ids against the tree.
   * @param ids - the chain's ids, from organization down.
   * @returns whether every named node exists under its parent.
   */
  hasPath(ids: {
    orgId: string
    orgUnitId?: string
    departmentId?: string
    teamId?: string
    projectId?: string
    applicationId?: string
    path?: string
  }, path?: string): boolean {
    if (ids.orgId !== this.tree.orgId) return false
    // D81: the node list is the whole validation when the tree has one. A
    // credential names one node; its path must be a node the tenant created,
    // and the node it names must be that path's leaf.
    if (this.unitPaths !== undefined) {
      const declared = path ?? ids.path
      const resolved = declared !== undefined && declared.length > 0
        ? declared
        : (ids.orgUnitId === undefined || ids.orgUnitId === this.tree.orgId
          ? scopePath({ orgId: ids.orgId })
          : undefined)
      if (resolved === undefined) return false
      if (!this.unitPaths.has(resolved)) return false
      const leaf = resolved.slice(resolved.lastIndexOf('/') + 1)
      return ids.orgUnitId === undefined || ids.orgUnitId === leaf
    }
    if (path !== undefined) {
      // D26: a materialized path is the authority when present. The tree's
      // path list is the tenant's unit registry, so a declared path is the
      // whole validation — the five fixed fields cannot name a custom kind
      // and would otherwise deny a path the tenant really created.
      if (this.tree.paths !== undefined) return this.tree.paths.includes(path)
      if (path !== scopePath(ids)) return false
    }
    if (ids.departmentId === undefined) {
      // An org-level key may name no deeper node.
      return ids.teamId === undefined && ids.projectId === undefined && ids.applicationId === undefined
    }
    const teams = this.departments.get(ids.departmentId)
    if (teams === undefined) return false
    if (ids.teamId === undefined) {
      return ids.projectId === undefined && ids.applicationId === undefined
    }
    const projects = teams.get(ids.teamId)
    if (projects === undefined) return false
    if (ids.projectId === undefined) return ids.applicationId === undefined
    const applications = projects.get(ids.projectId)
    if (applications === undefined) return false
    if (ids.applicationId === undefined) return true
    return applications.has(ids.applicationId)
  }
}

/**
 * The facts a credential family supplies to the chain builder.
 *
 * Every family produces this shape; the builder is the one place the fields
 * are arranged into a chain and the materialized path is filled in.
 */
export interface ChainFacts extends OrgScope {
  /** The key the request authenticated with. */
  readonly keyId: string
  /** The principal (user or service account). */
  readonly principalId: string
  /** Whether the principal is a human or a service account. */
  readonly principalType: 'user' | 'service_account'
  /** Roles carried by the credential. */
  readonly roles: readonly string[]
  /** The budget tag the credential is bound to (D27). @deprecated Use {@link budgetTags}. */
  readonly budgetTagId?: string
  /** The budget tags the credential is gated by; 0-N, flat. */
  readonly budgetTags?: readonly string[]
  /** The direct model refs (`<provider>/<model>`) the credential may call. */
  readonly models?: readonly string[]
  /** The virtual models the credential is entitled through. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the credential may invoke, or `['All']`. */
  readonly operations?: readonly string[]
  /** The caller's permitted data-residency region (D74). */
  readonly dataRegion?: string
}

/**
 * Build one chain from one set of facts.
 *
 * The materialized path is filled in once, here: a credential with its own
 * path keeps it, and one without gets the fixed-level rendering. Nothing
 * downstream invents a path.
 * @param facts - the family's facts.
 * @returns the chain.
 */
export function buildChain(facts: ChainFacts): PrincipalChain {
  const {
    keyId,
    principalId,
    principalType,
    roles,
    budgetTagId,
    budgetTags,
    models,
    virtualModels,
    groups,
    operations,
    dataRegion,
    ...scope
  } = facts
  const virtualModelList = virtualModels ?? groups
  const narrowed = pickScope(scope)
  const path = narrowed.path !== undefined && narrowed.path.length > 0
    ? narrowed.path
    : scopePath(narrowed)
  const leaf = path.slice(path.lastIndexOf('/') + 1)
  // D85: a credential that names a node must carry the path that locates it.
  // Falling back to the organization root would enforce only the root budget
  // and the refusal would say nothing about which scope failed.
  if (narrowed.orgUnitId !== undefined && narrowed.orgUnitId !== leaf) {
    throw new Error(
      `the credential names the org unit "${narrowed.orgUnitId}" but its path "${path}" ends at "${leaf}"`,
    )
  }
  return {
    orgId: narrowed.orgId,
    orgUnitId: leaf,
    path,
    keyId,
    principalId,
    principalType,
    roles,
    ...(budgetTagId !== undefined ? { budgetTagId } : {}),
    ...(budgetTags !== undefined ? { budgetTags: [...budgetTags] } : {}),
    ...(models !== undefined ? { models: [...models] } : {}),
    ...(virtualModelList !== undefined ? { virtualModels: [...virtualModelList] } : {}),
    ...(operations !== undefined ? { operations: [...operations] } : {}),
    ...(dataRegion !== undefined ? { dataRegion } : {}),
  }
}

/** Build a chain from a key record, after validating it against the tree. */
function chainFromKey(record: VirtualKeyRecord, index: OrgTreeIndex): PrincipalChain | undefined {
  const ids = pickScope(record)
  if (!index.hasPath(ids, record.path)) return undefined
  return buildChain({
    orgId: record.orgId,
    ...(record.orgUnitId !== undefined ? { orgUnitId: record.orgUnitId } : {}),
    ...(record.path !== undefined ? { path: record.path } : {}),
    keyId: record.id,
    principalId: record.principalId,
    principalType: record.principalType,
    // A key carries no console roles: it is a data-plane credential, and its
    // authority is its entitlement.
    roles: [],
    ...(record.budgetTagId !== undefined ? { budgetTagId: record.budgetTagId } : {}),
    ...(record.budgetTags !== undefined ? { budgetTags: record.budgetTags } : {}),
    ...(record.models !== undefined ? { models: record.models } : {}),
    ...(record.virtualModels !== undefined
      ? { virtualModels: record.virtualModels }
      : record.groups !== undefined ? { groups: record.groups } : {}),
    ...(record.operations !== undefined ? { operations: record.operations } : {}),
    ...(record.dataRegion !== undefined ? { dataRegion: record.dataRegion } : {}),
  })
}

/** Build a chain from federated claims and the entitlement mapped from them. */
function chainFromClaims(
  claims: FederatedClaims,
  keyId: string,
  index: OrgTreeIndex,
  entitlement: FederatedEntitlementGrant | undefined,
): PrincipalChain | undefined {
  const ids = pickScope(claims)
  if (!index.hasPath(ids, claims.path)) return undefined
  // One rule, per list: the mapped list is the entitlement when it holds
  // anything; otherwise the list the credentials already carry stands. The
  // workload family supplies its directory entry's lists on the claims, and its
  // evaluator returns those same lists, so both families take one path and
  // neither overwrites a grant with an empty list. A principal with no list
  // anywhere is entitled to nothing — the data plane still refuses it.
  const models = grantedOrHeld(entitlement?.models, claims.models)
  const virtualModels = grantedOrHeld(
    entitlement?.virtualModels ?? entitlement?.groups,
    claims.virtualModels ?? claims.groups,
  )
  const operations = grantedOrHeld(entitlement?.operations, claims.operations)
  return buildChain({
    orgId: claims.orgId,
    ...(claims.orgUnitId !== undefined ? { orgUnitId: claims.orgUnitId } : {}),
    ...(claims.path !== undefined ? { path: claims.path } : {}),
    keyId,
    principalId: claims.principalId,
    principalType: claims.principalType,
    roles: claims.roles ?? [],
    ...(models !== undefined ? { models } : {}),
    ...(virtualModels !== undefined ? { virtualModels } : {}),
    ...(operations !== undefined ? { operations } : {}),
    ...(claims.dataRegion !== undefined ? { dataRegion: claims.dataRegion } : {}),
  })
}

/** The granted list when it holds an entry, else the one the credential carries. */
function grantedOrHeld(
  granted: readonly string[] | undefined,
  held: readonly string[] | undefined,
): readonly string[] | undefined {
  if (granted !== undefined && granted.length > 0) return granted
  return held
}

/**
 * Resolve one request's identity from the evidence it presented.
 *
 * Deny by default: a malformed credential, an unknown key, a failed federated
 * verification, a chain naming a node outside the tree, or an IP outside the
 * allowlist all return `undefined`.
 * @param evidence - what the credential extractor found.
 * @param options - the store, the tree, and the family verifiers.
 * @returns the resolution, or `undefined` when the evidence does not prove one.
 */
export async function resolvePrincipal(
  evidence: CredentialEvidence,
  options: PrincipalResolverOptions,
): Promise<PrincipalResolution | undefined> {
  const index = options.index ?? new OrgTreeIndex(options.tree)

  // D-credential-staging: the address condition narrows a primary credential.
  // It is checked before any family verifies, and it can never be the
  // credential itself — a request with no primary credential resolves nothing.
  if (options.ipAllowed !== undefined) {
    if (options.clientAddress === undefined || options.ipAllowed(options.clientAddress) !== true) return undefined
  }
  if (evidence.family === 'ip') return undefined

  if (evidence.family === 'virtual_key') {
    const verified = await options.keys.verify(evidence.presented)
    if (verified === undefined) return undefined
    const chain = chainFromKey(verified.record, index)
    return chain === undefined ? undefined : { chain, family: 'virtual_key', attributed: true }
  }

  const verifier = evidence.family === 'oidc'
    ? options.oidc
    : evidence.family === 'service_account'
      ? options.serviceAccount
      : options.workload
  if (verifier === undefined) return undefined
  const verified = await verifier.verify(evidence.token)
  if (verified === undefined) return undefined
  // D-scim-surface: provisioning is authoritative for a known principal.
  const claims = applyDirectory(verified, options.scim)
  if (claims === undefined) return undefined
  // The entitlement seam is the only place a federated credential gains model
  // access. It sees the family that proved the claims so an
  // OIDC rule set can never grant a service-account caller; a credential no
  // rule maps gets no grant and is refused by the data plane, never defaulted.
  const entitlement = options.entitlements?.({ ...claims, credentialFamily: evidence.family })
  const keyId = `${evidence.family}:${claims.principalId}`
  const chain = chainFromClaims(claims, keyId, index, entitlement)
  return chain === undefined ? undefined : { chain, family: evidence.family, attributed: true }
}

/**
 * Project a chain onto the gateway's canonical `Principal`.
 * @param chain - the chain.
 * @returns the principal the request scope and plugins read.
 */
export function toPrincipal(chain: PrincipalChain): Principal {
  return {
    tenant: chain.orgId,
    organization: chain.orgId,
    ...(chain.orgUnitId !== undefined ? { orgUnitId: chain.orgUnitId } : {}),
    ...(chain.path !== undefined ? { path: chain.path } : {}),
    ...(chain.budgetTagId !== undefined ? { budgetTagId: chain.budgetTagId } : {}),
    ...(chain.budgetTags !== undefined ? { budgetTags: [...chain.budgetTags] } : {}),
    ...(chain.models !== undefined ? { models: [...chain.models] } : {}),
    ...(chain.virtualModels !== undefined ? { virtualModels: [...chain.virtualModels] } : {}),
    ...(chain.operations !== undefined ? { operations: [...chain.operations] } : {}),
    ...(chain.dataRegion !== undefined ? { dataRegion: chain.dataRegion } : {}),
    keyId: chain.keyId,
    principalId: chain.principalId,
    principalType: chain.principalType,
    roles: chain.roles,
  }
}
