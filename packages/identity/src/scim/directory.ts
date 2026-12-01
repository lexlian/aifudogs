// SPDX-License-Identifier: Apache-2.0
/**
 * The SCIM directory.
 *
 * SCIM is implemented in-house. `scimgateway` is the obvious dependency, but
 * its transitive Unlicense dependency is outside the Apache-2.0 boundary
 * (decision D12), so the protocol is ours to implement.
 *
 * **The mapping to the principal chain is ours either way.** SCIM provisions
 * *users* and *groups*; the gateway authorizes against an org → department →
 * team → project → application chain. This module is the seam between the
 * two, and it is where the deny-by-default rule lives: a user whose group
 * mapping fails resolves **without** the group-derived attributes, and any
 * policy that requires such an attribute denies rather than granting on a
 * partial mapping.
 */

import { randomUUID } from 'node:crypto'
import { applyPatch, validatePatchDocument } from './patch.ts'
import type { ScimPatchOperation } from './patch.ts'
import { GROUP_SCHEMA, USER_SCHEMA } from './schema.ts'
import type { ScimSchema } from './schema.ts'
import type { FederatedClaims } from '../principal.ts'

/** A resource's metadata. */
export interface ScimMeta {
  /** The resource type. */
  readonly resourceType: 'User' | 'Group'
  /** When the resource was created. */
  readonly created: string
  /** When the resource last changed. */
  readonly lastModified: string
}

/** A complex value with a `value` and an optional `display`. */
export interface ScimReference {
  /** The referenced id. */
  value: string
  /** The display name. */
  display?: string
  /** The reference type, for group members. */
  type?: 'User' | 'Group'
}

/** A provisioned user. */
export interface ScimUser {
  /** The user's id. */
  id: string
  /** The IdP's own id. */
  externalId?: string
  /** The login name. */
  userName: string
  /** The display name. */
  displayName?: string
  /** Whether the account is active. */
  active: boolean
  /** The user's email addresses. */
  emails: ScimReference[]
  /** The groups the user belongs to. */
  groups: ScimReference[]
  /** The user's entitlements. */
  entitlements?: ScimReference[]
  /** The user's roles. */
  roles?: ScimReference[]
  /** The organization. */
  org?: string
  /** The department. */
  department?: string
  /** The team. */
  team?: string
  /** The project. */
  project?: string
  /** The application. */
  application?: string
  /** The resource's metadata. */
  meta: ScimMeta
}

/** A provisioned group. */
export interface ScimGroup {
  /** The group's id. */
  id: string
  /** The IdP's own id. */
  externalId?: string
  /** The group's name. */
  displayName: string
  /** The group's members. */
  members: ScimReference[]
  /** The organization. */
  org?: string
  /** The department. */
  department?: string
  /** The team. */
  team?: string
  /** The resource's metadata. */
  meta: ScimMeta
}

/** The options the directory is built with. */
export interface ScimDirectoryOptions {
  /** The id generator, injected for deterministic tests. */
  readonly id?: () => string
  /** The clock, injected for deterministic tests. */
  readonly now?: () => Date
}

/** A directory's persisted form. */
export interface ScimSnapshot {
  /** Every provisioned user. */
  readonly users: readonly ScimUser[]
  /** Every provisioned group. */
  readonly groups: readonly ScimGroup[]
  /**
   * The join keys of users deleted from the directory (offboarding tombstones).
   *
   * A deleted user is gone from {@link users}, so without a tombstone the
   * sign-in seam cannot tell "never provisioned" (keep the IdP mapping) from
   * "provisioned then offboarded" (deny). The tombstone survives the snapshot
   * round trip; re-provisioning the same key clears it.
   */
  readonly deleted?: readonly string[]
}

/**
 * The join keys a user answers to: the login name, then the IdP external id.
 * @param user - the provisioned user.
 * @returns the non-empty keys.
 */
function joinKeys(user: { userName?: string; externalId?: string }): string[] {
  const keys: string[] = []
  if (user.userName !== undefined) keys.push(user.userName)
  if (user.externalId !== undefined) keys.push(user.externalId)
  return keys
}

/** The clock, defaulting to the wall clock. */
function clockOf(options: ScimDirectoryOptions): () => Date {
  return options.now ?? (() => new Date())
}

/** The id generator, defaulting to a UUID. */
function idOf(options: ScimDirectoryOptions): () => string {
  return options.id ?? (() => randomUUID())
}

/**
 * The SCIM directory: the provisioned users and groups.
 *
 * The directory owns the SCIM semantics; persistence is the caller's. The
 * control plane writes a {@link ScimSnapshot} per tenant after every mutation
 *  and calls {@link restore} when it builds the directory, so a
 * restart or a second instance sees the same provisioned users.
 */
export class ScimDirectory {
  private readonly users = new Map<string, ScimUser>()
  private readonly groups = new Map<string, ScimGroup>()
  private readonly deleted = new Set<string>()
  // The sign-in join is on the hot path; the maps are kept in step with the
  // user records by index()/unindex() rather than scanned per request.
  private readonly byName = new Map<string, ScimUser>()
  private readonly byExternalId = new Map<string, ScimUser>()
  private readonly options: ScimDirectoryOptions

  constructor(options: ScimDirectoryOptions = {}) {
    this.options = options
  }

  /** The schema the user resource follows. */
  get userSchema(): ScimSchema {
    return USER_SCHEMA
  }

  /** The schema the group resource follows. */
  get groupSchema(): ScimSchema {
    return GROUP_SCHEMA
  }

  /**
   * The directory's persisted form.
   * @returns a snapshot that {@link restore} can read back.
   */
  snapshot(): ScimSnapshot {
    return {
      users: [...this.users.values()],
      groups: [...this.groups.values()],
      ...(this.deleted.size === 0 ? {} : { deleted: [...this.deleted] }),
    }
  }

  /**
   * Restore a snapshot.
   *
   * The snapshot is the one this directory produced (or its predecessor), so
   * the ids, `meta` timestamps, and references survive unchanged. Nothing is
   * remapped: a member reference that resolved before the restart resolves
   * after it.
   * @param snapshot - the snapshot.
   */
  restore(snapshot: ScimSnapshot): void {
    this.users.clear()
    this.groups.clear()
    this.deleted.clear()
    this.byName.clear()
    this.byExternalId.clear()
    for (const user of snapshot.users) {
      this.users.set(user.id, user)
      this.index(user)
    }
    for (const group of snapshot.groups) this.groups.set(group.id, group)
    for (const key of snapshot.deleted ?? []) this.deleted.add(key)
  }

  /**
   * Whether a provisioned user was deleted from the directory.
   *
   * The sign-in seam checks this before the "unknown principal keeps the IdP
   * mapping" fallback, so an offboarded user is denied rather than restored
   * through the IdP alone.
   * @param joinKey - a login name or an external id.
   * @returns whether that key belongs to a deleted user.
   */
  isDeleted(joinKey: string): boolean {
    return this.deleted.has(joinKey)
  }

  /** Forget the tombstones a re-provisioned user no longer needs. */
  private forgetDeleted(...keys: (string | undefined)[]): void {
    for (const key of keys) {
      if (key !== undefined) this.deleted.delete(key)
    }
  }

  /** Add a user to the join indexes. */
  private index(user: ScimUser): void {
    this.byName.set(user.userName, user)
    if (user.externalId !== undefined) this.byExternalId.set(user.externalId, user)
  }

  /** Remove a user from the join indexes. */
  private unindex(user: ScimUser): void {
    if (this.byName.get(user.userName)?.id === user.id) this.byName.delete(user.userName)
    if (user.externalId !== undefined && this.byExternalId.get(user.externalId)?.id === user.id) {
      this.byExternalId.delete(user.externalId)
    }
  }

  /**
   * Create a user.
   * @param input - the user's attributes.
   * @returns the created user.
   */
  createUser(input: Partial<ScimUser> & { userName: string }): ScimUser {
    if (this.findUserByName(input.userName) !== undefined) {
      throw new Error(`a SCIM user named "${input.userName}" already exists`)
    }
    const now = clockOf(this.options)().toISOString()
    const user: ScimUser = {
      id: idOf(this.options)(),
      userName: input.userName,
      active: input.active ?? true,
      emails: input.emails ?? [],
      groups: input.groups ?? [],
      ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.entitlements !== undefined ? { entitlements: input.entitlements } : {}),
      ...(input.roles !== undefined ? { roles: input.roles } : {}),
      ...(input.org !== undefined ? { org: input.org } : {}),
      ...(input.department !== undefined ? { department: input.department } : {}),
      ...(input.team !== undefined ? { team: input.team } : {}),
      ...(input.project !== undefined ? { project: input.project } : {}),
      ...(input.application !== undefined ? { application: input.application } : {}),
      meta: { resourceType: 'User', created: now, lastModified: now },
    }
    this.users.set(user.id, user)
    this.index(user)
    this.forgetDeleted(user.userName, user.externalId)
    return user
  }

  /**
   * Read a user.
   * @param id - the user's id.
   * @returns the user, or `undefined`.
   */
  getUser(id: string): ScimUser | undefined {
    return this.users.get(id)
  }

  /**
   * Find a user by login name.
   * @param userName - the login name.
   * @returns the user, or `undefined`.
   */
  findUserByName(userName: string): ScimUser | undefined {
    return this.byName.get(userName)
  }

  /**
   * Find a user by the IdP's external id.
   *
   * The sign-in join falls back to this when the login name differs, so a
   * directory with a different `userName` still resolves.
   * @param externalId - the IdP's id.
   * @returns the user, or `undefined`.
   */
  findUserByExternalId(externalId: string): ScimUser | undefined {
    return this.byExternalId.get(externalId)
  }

  /**
   * List the users, optionally filtered.
   *
   * The filter grammar is the one SCIM uses for the common case:
   * `userName eq "alice"`. An unsupported filter matches nothing rather than
   * everything — a filter the server cannot evaluate must not widen the
   * result set.
   * @param filter - the filter.
   * @returns the matching users.
   */
  listUsers(filter?: string): ScimUser[] {
    const users = [...this.users.values()]
    if (filter === undefined) return users
    // RFC 7644 filters are case-insensitive in the attribute and operator;
    // `active` is a boolean and the rest are strings.
    const match = /^([A-Za-z][A-Za-z0-9_]*)\s+eq\s+(?:"([^"]*)"|(true|false))$/i.exec(filter.trim())
    if (match === null) return []
    const attribute = match[1]!.toLowerCase()
    const value = match[2] ?? match[3]
    if (value === undefined) return []
    if (attribute === 'active') {
      const active = value.toLowerCase() === 'true'
      return users.filter(user => user.active === active)
    }
    if (attribute !== 'username' && attribute !== 'externalid' && attribute !== 'id') return []
    return users.filter((user) => {
      const candidate = attribute === 'username'
        ? user.userName
        : attribute === 'externalid'
          ? user.externalId
          : user.id
      return candidate === value
    })
  }

  /**
   * Replace a user wholesale.
   * @param id - the user's id.
   * @param input - the new attributes.
   * @returns the replaced user.
   */
  replaceUser(id: string, input: Partial<ScimUser> & { userName: string }): ScimUser {
    const existing = this.users.get(id)
    if (existing === undefined) throw new Error(`no SCIM user with the id "${id}"`)
    const now = clockOf(this.options)().toISOString()
    // RFC 7644 §3.5.1: PUT replaces the resource. An omitted mutable
    // attribute is cleared, not retained from the previous representation.
    const replaced: ScimUser = {
      ...input,
      id: existing.id,
      userName: input.userName,
      active: input.active ?? true,
      emails: input.emails ?? [],
      groups: input.groups ?? [],
      meta: { resourceType: 'User', created: existing.meta.created, lastModified: now },
    }
    this.unindex(existing)
    this.users.set(id, replaced)
    this.index(replaced)
    if (replaced.active) this.forgetDeleted(replaced.userName, replaced.externalId)
    return replaced
  }

  /**
   * Patch a user.
   * @param id - the user's id.
   * @param body - the PatchOp document.
   * @returns the patched user.
   */
  patchUser(id: string, body: unknown): ScimUser {
    const existing = this.users.get(id)
    if (existing === undefined) throw new Error(`no SCIM user with the id "${id}"`)
    const operations = validatePatchDocument(body)
    const patched = applyPatch(existing as unknown as Record<string, unknown>, operations, USER_SCHEMA)
    const now = clockOf(this.options)().toISOString()
    const user = { ...existing, ...patched, id: existing.id, meta: { ...existing.meta, lastModified: now } } as ScimUser
    this.unindex(existing)
    this.users.set(id, user)
    this.index(user)
    if (user.active) this.forgetDeleted(user.userName, user.externalId)
    return user
  }

  /**
   * Delete a user.
   * @param id - the user's id.
   * @returns whether the user existed.
   */
  deleteUser(id: string): boolean {
    const user = this.users.get(id)
    if (user === undefined) return false
    // Offboarding leaves a tombstone: without it the sign-in seam would treat
    // the deleted user as never provisioned and restore the IdP-only mapping.
    for (const key of joinKeys(user)) this.deleted.add(key)
    this.unindex(user)
    return this.users.delete(id)
  }

  /**
   * Create a group.
   * @param input - the group's attributes.
   * @returns the created group.
   */
  createGroup(input: Partial<ScimGroup> & { displayName: string }): ScimGroup {
    const now = clockOf(this.options)().toISOString()
    const group: ScimGroup = {
      id: idOf(this.options)(),
      displayName: input.displayName,
      members: input.members ?? [],
      ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
      ...(input.org !== undefined ? { org: input.org } : {}),
      ...(input.department !== undefined ? { department: input.department } : {}),
      ...(input.team !== undefined ? { team: input.team } : {}),
      meta: { resourceType: 'Group', created: now, lastModified: now },
    }
    this.groups.set(group.id, group)
    return group
  }

  /**
   * Read a group.
   * @param id - the group's id.
   * @returns the group, or `undefined`.
   */
  getGroup(id: string): ScimGroup | undefined {
    return this.groups.get(id)
  }

  /**
   * List the groups, optionally filtered.
   *
   * `displayName`, `externalId`, and `id` are the attributes an IdP filters
   * a group list by; the attribute and operator are case-insensitive, as
   * RFC 7644 requires.
   * @param filter - the filter expression, when one was sent.
   * @returns the groups.
   */
  listGroups(filter?: string): ScimGroup[] {
    const groups = [...this.groups.values()]
    if (filter === undefined) return groups
    const match = /^([A-Za-z][A-Za-z0-9_]*)\s+eq\s+"([^"]*)"$/i.exec(filter.trim())
    if (match === null) return []
    const attribute = match[1]!.toLowerCase()
    const value = match[2]!
    if (attribute !== 'displayname' && attribute !== 'externalid' && attribute !== 'id') return []
    return groups.filter((group) => {
      const candidate = attribute === 'displayname'
        ? group.displayName
        : attribute === 'externalid'
          ? group.externalId
          : group.id
      return candidate === value
    })
  }

  /**
   * Replace a group wholesale.
   *
   * `PUT` replaces every mutable attribute — a member list omitted from the
   * request is cleared, not retained — while the id and creation time stay.
   * @param id - the group's id.
   * @param input - the new attributes.
   * @returns the replaced group.
   */
  replaceGroup(id: string, input: Partial<ScimGroup> & { displayName: string }): ScimGroup {
    const existing = this.groups.get(id)
    if (existing === undefined) throw new Error(`no SCIM group with the id "${id}"`)
    const now = clockOf(this.options)().toISOString()
    const replaced: ScimGroup = {
      ...input,
      id: existing.id,
      displayName: input.displayName,
      members: input.members ?? [],
      meta: { resourceType: 'Group', created: existing.meta.created, lastModified: now },
    }
    this.groups.set(id, replaced)
    return replaced
  }

  /**
   * Patch a group.
   * @param id - the group's id.
   * @param body - the PatchOp document.
   * @returns the patched group.
   */
  patchGroup(id: string, body: unknown): ScimGroup {
    const existing = this.groups.get(id)
    if (existing === undefined) throw new Error(`no SCIM group with the id "${id}"`)
    const operations: ScimPatchOperation[] = validatePatchDocument(body)
    const patched = applyPatch(existing as unknown as Record<string, unknown>, operations, GROUP_SCHEMA)
    const now = clockOf(this.options)().toISOString()
    const group = { ...existing, ...patched, id: existing.id, meta: { ...existing.meta, lastModified: now } } as ScimGroup
    this.groups.set(id, group)
    return group
  }

  /**
   * Delete a group.
   * @param id - the group's id.
   * @returns whether the group existed.
   */
  deleteGroup(id: string): boolean {
    return this.groups.delete(id)
  }

  /**
   * Resolve a user onto the principal chain.
   *
   * The user's own scope attributes win. A group contributes only the
   * attributes the user does not already carry, and only when the group
   * resolves — a group id that names nothing is skipped rather than
   * half-applied.
   *
   * A user with no organization resolves to `undefined`: the chain is
   * incomplete, and an incomplete chain is a deny.
   * @param user - the user.
   * @returns the chain's claims, or `undefined`.
   */
  chainOf(user: ScimUser): FederatedClaims | undefined {
    const orgId = user.org ?? this.firstGroupAttribute(user, 'org')
    if (orgId === undefined) return undefined
    const departmentId = user.department ?? this.firstGroupAttribute(user, 'department')
    const teamId = user.team ?? this.firstGroupAttribute(user, 'team')
    const roles = (user.roles ?? []).map(role => role.value)
    const principalType = roles.includes('service_account') ? 'service_account' : 'user'
    return {
      principalId: user.id,
      principalType,
      orgId,
      ...(departmentId !== undefined ? { departmentId } : {}),
      ...(teamId !== undefined ? { teamId } : {}),
      ...(user.project !== undefined ? { projectId: user.project } : {}),
      ...(user.application !== undefined ? { applicationId: user.application } : {}),
      ...(roles.length > 0 ? { roles } : {}),
    }
  }

  /**
   * The first value a user's groups carry for an attribute.
   * @param user - the user.
   * @param attribute - the attribute's name.
   * @returns the value, or `undefined`.
   */
  private firstGroupAttribute(user: ScimUser, attribute: 'org' | 'department' | 'team'): string | undefined {
    for (const reference of user.groups) {
      const group = this.groups.get(reference.value)
      if (group === undefined) continue
      const value = group[attribute]
      if (value !== undefined) return value
    }
    return undefined
  }
}
