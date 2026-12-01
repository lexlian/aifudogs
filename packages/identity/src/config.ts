// SPDX-License-Identifier: Apache-2.0
/**
 * The local-file identity mode.
 *
 * One organization, one key set, no control plane. The document carries the
 * org tree and the plaintext-free key records; the gateway boots standalone
 * and serves `/v1/*` behind virtual-key auth when this mode is configured.
 *
 * It is deliberately the same resolver the future control plane will feed:
 * the file is only a source of the tree and records, not a second
 * authorization model.
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { HeaderBag } from '@aifudogs/gateway-core'
import { GatewayError, LEGACY_SCOPE_ROOT, scopePath } from '@aifudogs/gateway-core'
import type { KeyHasher, VirtualKeyRecord, VirtualKeyStore } from './keys.ts'
import type { FederatedEntitlementEvaluator } from './entitlement.ts'
import { resolvePrincipal, toPrincipal } from './principal.ts'
import type { ScimDirectory } from './scim/directory.ts'
import type { ScimSnapshot } from './scim/directory.ts'
import type {
  OrgUnit,
  CredentialEvidence,
  FederatedClaims,
  FederatedVerifier,
  OrgTree,
  PrincipalResolution,
  PrincipalResolverOptions,
} from './principal.ts'
import { identitySetOf, scimDirectoryOf } from './set.ts'
import type { IdentitySet, IdentitySetDocument } from './set.ts'

/** The on-disk identity document. */
export interface LocalIdentityDocument {
  /**
   * The document version.
   *
   * Version 2 is the open tree (D81): the tree is a node list and every key
   * names one node by `orgUnitId` plus its path. A version 1 document is
   * migrated in place on load; see {@link migrateIdentityDocument}.
   */
  readonly version: 2
  /** The local org tree. */
  readonly org: OrgTree
  /** Plaintext-free key records. */
  readonly keys: readonly VirtualKeyRecord[]
  /**
   * The optional address condition on a primary credential (D-credential-staging).
   *
   * An IP address is a network fact, not an identity: when `allow` is set, a
   * request from outside the listed networks is refused even with a valid
   * key, and a request from inside is not authenticated by its address alone.
   * Entries are IPv4/IPv6 addresses or CIDR networks; a bare address is an
   * explicit one-host rule.
   */
  readonly ip?: {
    /** The addresses or CIDR networks a verified credential must come from. */
    readonly allow: readonly string[]
    /** Ignored. Retained so an older document parses instead of failing. */
    readonly principal?: FederatedClaims
  }
}

/** Options for building the local identity service. */
export interface LocalIdentityOptions {
  /** The parsed document. */
  readonly document: LocalIdentityDocument
  /** The hasher, for tests. */
  readonly hasher?: KeyHasher
  /** The clock, for tests. */
  readonly now?: () => Date
  /** Federated verifiers, when a local deployment also accepts tokens. */
  readonly oidc?: FederatedVerifier
  /** The service-account verifier. */
  readonly serviceAccount?: FederatedVerifier
  /** The workload-identity verifier. */
  readonly workload?: FederatedVerifier
  /**
   * The claim-mapped entitlement seam.
   *
   * The composition root builds one evaluator per federated family; the
   * resolver calls it for a verified federated credential and never for a
   * virtual key, whose record is the authority.
   */
  readonly entitlements?: FederatedEntitlementEvaluator
}

/** The family a bearer token should be verified as. */
const FAMILY_HEADER = 'x-aifudogs-credential-family'

/**
 * Extract the credential a request presented.
 *
 * Priority: an explicit virtual key (`x-api-key` or an `sk-gw-` bearer) wins
 * over a federated bearer. A request with no credential returns `undefined`
 * and the caller fails closed when auth is required.
 *
 * There is no IP fallback (D-credential-staging): an address is a condition
 * on a primary credential, never evidence of one.
 * @param headers - the request headers.
 * @returns the evidence, or `undefined`.
 */
export function extractCredential(headers: HeaderBag): CredentialEvidence | undefined {
  const apiKey = headers['x-api-key']
  const rawApiKey = Array.isArray(apiKey) ? apiKey[0] : apiKey
  if (typeof rawApiKey === 'string' && rawApiKey.startsWith('sk-gw-')) {
    return { family: 'virtual_key', presented: rawApiKey }
  }

  const authorization = headers.authorization ?? headers.Authorization
  const raw = Array.isArray(authorization) ? authorization[0] : authorization
  if (typeof raw === 'string') {
    // A scheme with no credential (`Authorization: Bearer`) is malformed, not
    // an opaque token: handing "Bearer" to the OIDC verifier would make an
    // empty header look like a credential family.
    if (/^Bearer\s*$/i.test(raw)) return undefined
    const token = raw.replace(/^Bearer\s+/i, '')
    if (token.startsWith('sk-gw-')) return { family: 'virtual_key', presented: token }
    if (token.length > 0) {
      const declared = headers[FAMILY_HEADER]
      const family = Array.isArray(declared) ? declared[0] : declared
      return {
        family: family === 'service_account' ? 'service_account' : 'oidc',
        token,
      }
    }
  }

  return undefined
}

/**
 * The local identity service: a façade over the identity file and the
 * immutable identity set.
 *
 * The file is a source of the tree and records, never a second authorization
 * model: every source (the file, a signed bundle, a local key write) builds an
 * {@link IdentitySet} and installs it as one reference, so the key store, the
 * tree, its index, the provisioned directory and the generation always belong
 * to the same snapshot (D-bundle-atomicity).
 */
/**
 * The version 1 document shape.
 *
 * Read only by the migration. A v1 document holds the legacy nested tree and
 * keys carrying the four fixed ids; both are gone from the v2 shape (D81).
 */
interface LegacyIdentityDocument {
  readonly version: 1
  readonly org?: {
    readonly orgId?: string
    readonly departments?: readonly {
      readonly id: string
      readonly teams?: readonly {
        readonly id: string
        readonly projects?: readonly {
          readonly id: string
          readonly applications?: readonly { readonly id: string }[]
        }[]
      }[]
    }[]
    readonly paths?: readonly string[]
  }
  readonly keys?: readonly (Omit<VirtualKeyRecord, 'orgUnitId' | 'path'> & {
    readonly departmentId?: string
    readonly teamId?: string
    readonly projectId?: string
    readonly applicationId?: string
    readonly path?: string
  })[]
  readonly ip?: LocalIdentityDocument['ip']
}

/** The legacy rendering of a v1 key's four fixed ids. */
function legacyPath(orgId: string, key: {
  readonly departmentId?: string
  readonly teamId?: string
  readonly projectId?: string
  readonly applicationId?: string
}): string {
  // The one renderer lives in core: the legacy fields render exactly as the
  // v1 key record did.
  return scopePath({
    orgId,
    ...(key.departmentId !== undefined ? { departmentId: key.departmentId } : {}),
    ...(key.teamId !== undefined ? { teamId: key.teamId } : {}),
    ...(key.projectId !== undefined ? { projectId: key.projectId } : {}),
    ...(key.applicationId !== undefined ? { applicationId: key.applicationId } : {}),
  })
}

/**
 * Convert a version-1 materialized path to the id-only path.
 *
 * A v1 path named every node as `org/<orgId>/<kind>/<id>/...`; the current
 * grammar keeps the organization and the node ids and drops the kind segments.
 * @param path - the v1 path.
 * @param orgId - the organization the path must belong to.
 * @returns the id-only path.
 */
function legacyPathIds(path: string, orgId: string): string {
  const withoutRoot = path.startsWith(LEGACY_SCOPE_ROOT) ? path.slice(LEGACY_SCOPE_ROOT.length) : path
  const segments = withoutRoot.split('/')
  if (segments[0] !== orgId) throw new Error(`the legacy path "${path}" belongs to "${segments[0] ?? ''}", not "${orgId}"`)
  const ids = [orgId]
  // v1 alternated kind/id after the organization; take the id of each pair.
  for (let index = 2; index < segments.length; index += 2) {
    const id = segments[index]
    if (id !== undefined && id.length > 0) ids.push(id)
  }
  return ids.join('/')
}

/**
 * Migrate a version 1 document to version 2 (D81).
 *
 * In place and idempotent: the legacy nested tree becomes the open node list,
 * and each key's four fixed ids become the one node it names plus that node's
 * path. The key material — the hashes, the salts and the expiry — is copied
 * untouched, so a migrated key keeps working.
 * @param legacy - the parsed v1 document.
 * @param fallbackOrgId - the organization to use when the document names none.
 * @returns the v2 document.
 */
export function migrateIdentityDocument(legacy: LegacyIdentityDocument, fallbackOrgId: string): LocalIdentityDocument {
  const orgId = legacy.org?.orgId ?? fallbackOrgId
  const rootPath = scopePath({ orgId })
  const units = new Map<string, OrgUnit>()
  const kinds = new Map<string, string>()
  const add = (path: string, kind: string): void => {
    const segments = path.split('/')
    if (segments[0] !== orgId) {
      throw new Error(`the legacy org tree names the malformed path "${path}"`)
    }
    for (let index = 1; index < segments.length; index += 1) {
      const id = segments[index]
      if (id === undefined || id.length === 0) {
        throw new Error(`the legacy org tree names the malformed path "${path}"`)
      }
      const nodePath = segments.slice(0, index + 1).join('/')
      const nodeKind = index === segments.length - 1 ? kind : kinds.get(id) ?? 'unit'
      kinds.set(id, nodeKind)
      if (units.has(nodePath)) continue
      const parentId = segments[index - 1]
      units.set(nodePath, {
        id,
        kind: nodeKind,
        name: id,
        path: nodePath,
        ...(parentId !== undefined ? { parentId } : {}),
      })
    }
  }
  units.set(rootPath, { id: orgId, kind: 'org', name: orgId, path: rootPath })
  for (const department of legacy.org?.departments ?? []) {
    const departmentPath = `${rootPath}/${department.id}`
    add(departmentPath, 'dept')
    for (const team of department.teams ?? []) {
      const teamPath = `${departmentPath}/${team.id}`
      add(teamPath, 'team')
      for (const project of team.projects ?? []) {
        const projectPath = `${teamPath}/${project.id}`
        add(projectPath, 'project')
        for (const application of project.applications ?? []) {
          add(`${projectPath}/${application.id}`, 'app')
        }
      }
    }
  }
  for (const path of legacy.org?.paths ?? []) add(legacyPathIds(path, orgId), 'unit')
  const keys = (legacy.keys ?? []).map((record) => {
    const declared = record.path !== undefined && record.path.length > 0
      ? legacyPathIds(record.path, orgId)
      : legacyPath(orgId, record)
    add(declared, kinds.get(declared.slice(declared.lastIndexOf('/') + 1)) ?? 'unit')
    const {
      departmentId: _department, teamId: _team, projectId: _project, applicationId: _application,
      path: _path, ...rest
    } = record
    return { ...rest, orgUnitId: declared.slice(declared.lastIndexOf('/') + 1), path: declared }
  })
  return {
    version: 2,
    org: { orgId, units: [...units.values()] },
    keys,
    ...(legacy.ip !== undefined ? { ip: legacy.ip } : {}),
  }
}

/**
 * Rewrite a v2 document's unit and key paths from the parent chain.
 *
 * A v2 file written before the path dropped its kind segments (or its leading
 * `org` level) is readable but carries the old strings. The parent chain is the
 * authority: `parentPath + '/' + id` produces the current path regardless of
 * the spelling the older writer used. The key records are joined by
 * `orgUnitId`; an older record that carries no unit id uses the last segment of
 * its old path, which is the node id in every grammar this code has shipped.
 * @param document - the parsed document.
 * @returns the same document, or a normalized copy.
 */
function normalizeDocumentPaths(document: LocalIdentityDocument): LocalIdentityDocument {
  const org = document.org
  if (!Array.isArray(document.keys) || org === undefined || typeof org.orgId !== 'string') return document
  const orgId = org.orgId
  const rootPath = scopePath({ orgId })
  const byId = new Map((org.units ?? []).map(unit => [unit.id, unit]))
  const pathOf = (id: string, seen: Set<string>): string | undefined => {
    if (id === orgId) return rootPath
    if (seen.has(id)) return undefined
    seen.add(id)
    const unit = byId.get(id)
    if (unit === undefined || unit.parentId === undefined) return undefined
    const parent = pathOf(unit.parentId, seen)
    return parent === undefined ? undefined : `${parent}/${id}`
  }
  let changed = false
  const units = org.units?.map((unit) => {
    const path = pathOf(unit.id, new Set())
    if (path === undefined || path === unit.path) return unit
    changed = true
    return { ...unit, path }
  })
  const pathById = new Map((units ?? []).map(unit => [unit.id, unit.path]))
  const keys = document.keys.map((record) => {
    const unitId = record.orgUnitId ?? record.path?.slice(record.path.lastIndexOf('/') + 1)
    const path = unitId === undefined ? undefined : pathById.get(unitId)
    if (path === undefined || path === record.path) return record
    changed = true
    return { ...record, path }
  })
  if (!changed) return document
  return {
    ...document,
    org: { ...org, ...(units === undefined ? {} : { units }) },
    keys,
  }
}

/**
 * Read a parsed identity document at any supported version.
 *
 * A v2 document is returned as-is. A v1 document is migrated in place (D81),
 * which is what lets an existing deployment upgrade without rewriting its
 * file by hand. Any other version is refused: a document this binary cannot
 * read is never half-applied.
 * @param parsed - the parsed JSON.
 * @param fallbackOrgId - the organization to use when a v1 document names none.
 * @returns the v2 document.
 */
function loadDocument(parsed: unknown, fallbackOrgId: string): LocalIdentityDocument {
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('the identity document is not an object')
  }
  const version = (parsed as { version?: unknown }).version
  if (version === 2) return normalizeDocumentPaths(parsed as LocalIdentityDocument)
  if (version === 1) return migrateIdentityDocument(parsed as LegacyIdentityDocument, fallbackOrgId)
  throw new Error('the identity file has an unsupported version')
}

export class LocalIdentity {
  /** The set currently admitting requests; replaced whole, never edited. */
  private set!: IdentitySet
  /** The creation options, reused by every later install. */
  private readonly creation: Omit<LocalIdentityOptions, 'document'>
  private sourcePath: string | undefined
  private sourceMtimeMs = 0
  /** How many local sets have been installed, for `local:<n>` generations. */
  private generationCounter = 0

  constructor(options: LocalIdentityOptions) {
    this.creation = options
    this.install(this.setOf(options.document, 'local:0', undefined))
  }

  /** The key store currently admitting requests. */
  get keys(): VirtualKeyStore {
    return this.set.keys
  }

  /**
   * The generation of the identity set currently admitting requests.
   *
   * A chain resolved from this set carries the generation, so the authorizer
   * can refuse to apply a newer policy to it (D-bundle-atomicity).
   */
  get generation(): string {
    return this.set.generation
  }

  /**
   * Install a whole identity set from one verified bundle.
   *
   * The bundle's generation is the identity generation: keys, tree, index and
   * directory are swapped together, so no admission can see a new tree with
   * old keys.
   * @param records - the bundle's key records.
   * @param tree - the tree those records validate against.
   * @param generation - the bundle generation.
   * @param scim - the provisioned directory the bundle carries, when one does.
   */
  installSnapshot(
    records: readonly VirtualKeyRecord[],
    tree: OrgTree | undefined,
    generation: string,
    scim?: ScimSnapshot,
  ): void {
    // The bundle's generation wins, but the local counter still advances so a
    // later local write cannot reuse a string this instance already handed out.
    this.advance()
    this.install(this.setOf(
      this.documentOf(records, tree),
      generation,
      scim === undefined ? undefined : scimDirectoryOf(scim),
    ))
  }

  /**
   * Resolve a request proved by a workload certificate (D-credential-staging).
   *
   * The SPIFFE id is the credential; it is supplied by the listener or a
   * trusted proxy that terminated mTLS, never by a bearer header. With the
   * workload verifier absent (the flag is off) this family is not accepted.
   * @param spiffeId - the verified peer's SPIFFE id.
   * @returns the resolution, or `undefined`.
   */
  async authenticateWorkload(spiffeId: string): Promise<PrincipalResolution | undefined> {
    if (this.creation.workload === undefined) return undefined
    return resolvePrincipal({ family: 'workload', token: spiffeId }, this.resolverOptions(this.set))
  }

  /**
   * Resolve one request's identity.
   * @param headers - the request headers.
   * @param clientAddress - the socket or forwarded address.
   * @returns the resolution, or `undefined` when the credential does not prove one.
   */
  async authenticate(headers: HeaderBag, clientAddress?: string): Promise<PrincipalResolution | undefined> {
    await this.refresh()
    const evidence = extractCredential(headers)
    if (evidence === undefined) return undefined
    // One snapshot per admission: a reload installs a new set, and this
    // request must not read half of each.
    const options: PrincipalResolverOptions = {
      ...this.resolverOptions(this.set),
      ...(clientAddress === undefined ? {} : { clientAddress }),
    }
    return resolvePrincipal(evidence, options)
  }

  /**
   * Reload the identity document when the file changes.
   *
   * Key create/rotate/revoke writes the document atomically; a running server
   * checks its mtime before each authentication, so the next request sees the
   * new key set without a restart.
   *
   * A reload replaces the keys, the tree, the index and the address condition.
   * The file carries no provisioning data, so the installed directory stays:
   * a bundle remains the authority on it.
   */
  private async refresh(): Promise<void> {
    if (this.sourcePath === undefined) return
    let mtimeMs: number
    try {
      mtimeMs = (await stat(this.sourcePath)).mtimeMs
    } catch {
      return
    }
    if (mtimeMs === this.sourceMtimeMs) return
    try {
      const raw = await readFile(this.sourcePath, 'utf8')
      const document = loadDocument(JSON.parse(raw), this.set.tree.orgId)
      if (document.org === undefined) return
      // A file replacement is an identity generation change, so a chain
      // resolved before it is not silently authorized against the new set.
      this.install(this.setOf(document, this.advance(), this.set.scim))
      this.sourceMtimeMs = mtimeMs
    } catch {
      // A half-written document keeps the last-known-good set.
    }
  }

  /**
   * Resolve, or throw the gateway's generic 401.
   *
   * The message never distinguishes an unknown key from a revoked one.
   * @param headers - the request headers.
   * @param clientAddress - the socket or forwarded address.
   * @returns the resolution.
   * @throws {GatewayError} when the credential does not prove an identity.
   */
  async require(headers: HeaderBag, clientAddress?: string): Promise<PrincipalResolution> {
    const resolution = await this.authenticate(headers, clientAddress)
    if (resolution === undefined) {
      throw new GatewayError('unauthorized', 'the credential is missing or invalid')
    }
    return resolution
  }

  /**
   * Replace the key set and its org tree (D40).
   *
   * The control plane distributes the whole key set in the signed bundle; a
   * running data plane installs it as one reference, so the next authentication
   * sees the new keys without a restart. A file-backed instance keeps reading
   * its file, but a successful bundle install is authoritative.
   * @param records - the new records.
   * @param tree - the tree those records validate against.
   */
  replaceKeys(records: readonly VirtualKeyRecord[], tree?: OrgTree): void {
    // Keys and tree swap together. The directory and the address condition are
    // not part of a key write, so the current ones stay installed.
    this.install(this.setOf(this.documentOf(records, tree), this.advance(), this.set.scim))
  }

  /** The persistable document, with the current key records. */
  toDocument(): LocalIdentityDocument {
    return {
      version: 2,
      org: this.set.tree,
      keys: this.set.keys.records,
      ...(this.set.ip !== undefined ? { ip: this.set.ip } : {}),
    }
  }

  /**
   * Install a set as the one admitting requests.
   *
   * The only write path: the reference is replaced whole, so a request that
   * captured the previous set reads one generation to the end.
   * @param set - the set to admit requests under.
   */
  private install(set: IdentitySet): void {
    this.set = set
  }

  /**
   * The next local generation.
   * @returns the generation string.
   */
  private advance(): string {
    return `local:${++this.generationCounter}`
  }

  /**
   * Build a set from a document with this instance's test seams.
   * @param document - the tree, the records and the address condition.
   * @param generation - the generation the set admits under.
   * @param scim - the provisioned directory to carry, when the source carries one.
   * @returns the set.
   */
  private setOf(
    document: IdentitySetDocument,
    generation: string,
    scim: ScimDirectory | undefined,
  ): IdentitySet {
    return identitySetOf(document, {
      ...(this.creation.hasher !== undefined ? { hasher: this.creation.hasher } : {}),
      ...(this.creation.now !== undefined ? { now: this.creation.now } : {}),
      generation,
      ...(scim !== undefined ? { scim } : {}),
    })
  }

  /**
   * The document facts a partial install keeps.
   *
   * A source that carries only records keeps the current address condition and,
   * when it omits a tree, the current tree.
   * @param records - the records to install.
   * @param tree - the tree to install, or `undefined` to keep the current one.
   * @returns the document facts.
   */
  private documentOf(records: readonly VirtualKeyRecord[], tree: OrgTree | undefined): IdentitySetDocument {
    return {
      org: tree ?? this.set.tree,
      keys: records,
      ...(this.set.ip !== undefined ? { ip: this.set.ip } : {}),
    }
  }

  /**
   * The resolver options for one set.
   *
   * Built per call from the set and the creation options, never cached: the
   * index is prebuilt, so this is a few field reads, and a request that
   * captured a set resolves entirely against it.
   * @param set - the set to resolve against.
   * @returns the resolver options.
   */
  private resolverOptions(set: IdentitySet): PrincipalResolverOptions {
    return {
      keys: set.keys,
      tree: set.tree,
      index: set.treeIndex,
      ...(this.creation.oidc !== undefined ? { oidc: this.creation.oidc } : {}),
      ...(this.creation.serviceAccount !== undefined ? { serviceAccount: this.creation.serviceAccount } : {}),
      ...(this.creation.workload !== undefined ? { workload: this.creation.workload } : {}),
      ...(set.ipAllowed !== undefined ? { ipAllowed: set.ipAllowed } : {}),
      ...(set.scim !== undefined ? { scim: set.scim } : {}),
      ...(this.creation.entitlements !== undefined ? { entitlements: this.creation.entitlements } : {}),
    }
  }

  /**
   * Load a local identity document.
   * @param path - the JSON file.
   * @param options - hasher/clock/verifier overrides.
   * @returns the service.
   */
  static async load(path: string, options: Omit<LocalIdentityOptions, 'document'> = {}): Promise<LocalIdentity> {
    const raw = await readFile(path, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`the identity file "${path}" is not valid JSON`)
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error(`the identity file "${path}" is not an object`)
    }
    const document = loadDocument(parsed, 'default')
    if (document.org === undefined || typeof document.org.orgId !== 'string') {
      throw new Error(`the identity file "${path}" has no org tree`)
    }
    const identity = new LocalIdentity({ ...options, document })
    identity.sourcePath = path
    try {
      identity.sourceMtimeMs = (await stat(path)).mtimeMs
    } catch {
      identity.sourceMtimeMs = 0
    }
    return identity
  }

  /**
   * Write the document, replacing the file atomically.
   * @param path - the destination.
   */
  async save(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.tmp`
    await writeFile(temporary, `${JSON.stringify(this.toDocument(), null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, path)
  }
}

/**
 * Project a resolution onto the canonical principal.
 * @param resolution - the resolution.
 * @returns the principal.
 */
export function principalOf(resolution: PrincipalResolution): ReturnType<typeof toPrincipal> {
  // D-attribution: the family and the attributed flag travel with the
  // principal. They are never inferred later from a key id or a tenant.
  return {
    ...toPrincipal(resolution.chain),
    credentialFamily: resolution.family,
    attributed: resolution.attributed,
  }
}
