// SPDX-License-Identifier: Apache-2.0
/**
 * The immutable identity set (D-bundle-atomicity).
 *
 * One organization's admission state — the key store with its verification
 * cache, the org tree and its prebuilt index, the provisioned directory, the
 * address condition and the generation — as one reference. A source (the
 * identity file, a signed bundle, a local key write) builds the next set and
 * the façade installs it, so no admission can observe a new tree beside the
 * old keys.
 *
 * A set is never mutated after construction. The store's cache dies with the
 * set, which is what makes "rotation takes effect on the next request" true.
 */

import { cidrMatcher } from './cidr.ts'
import { VirtualKeyStore } from './keys.ts'
import type { KeyHasher, VirtualKeyRecord } from './keys.ts'
import { OrgTreeIndex } from './principal.ts'
import type { FederatedClaims, OrgTree } from './principal.ts'
import { ScimDirectory } from './scim/directory.ts'
import type { ScimSnapshot } from './scim/directory.ts'

/**
 * The address condition on a primary credential (D-credential-staging).
 *
 * The same shape as the document's `ip` section: an address narrows a verified
 * credential and never proves one.
 */
export interface IdentitySetIp {
  /** The addresses or CIDR networks a verified credential must come from. */
  readonly allow: readonly string[]
  /** Ignored. Retained so an older document parses instead of failing. */
  readonly principal?: FederatedClaims
}

/** The document facts one identity set is built from. */
export interface IdentitySetDocument {
  /** The local org tree. */
  readonly org: OrgTree
  /** Plaintext-free key records. */
  readonly keys: readonly VirtualKeyRecord[]
  /** The address condition the source carries, when it carries one. */
  readonly ip?: IdentitySetIp
}

/** The dependencies and provenance of one identity set. */
export interface IdentitySetOptions {
  /** The hasher, for tests. */
  readonly hasher?: KeyHasher
  /** The clock, for tests. */
  readonly now?: () => Date
  /** The generation the set admits under. */
  readonly generation: string
  /** The provisioned directory to carry, when the source carries one. */
  readonly scim?: ScimDirectory
}

/** The fields a {@link IdentitySet} is constructed from. */
export interface IdentitySetParts {
  /** The key store. */
  readonly keys: VirtualKeyStore
  /** The org tree. */
  readonly tree: OrgTree
  /** The index built over {@link tree}. */
  readonly treeIndex: OrgTreeIndex
  /** The generation. */
  readonly generation: string
  /** The provisioned directory, when the source carries one. */
  readonly scim?: ScimDirectory
  /** The address condition, when the source carries one. */
  readonly ip?: IdentitySetIp
}

/**
 * One immutable identity snapshot.
 *
 * Everything an admission reads comes from one instance, so a request that
 * captures the set reads keys, tree, index, directory and generation from the
 * same generation (D-bundle-atomicity).
 */
export class IdentitySet {
  /** The key store, with the verified-key cache. */
  readonly keys: VirtualKeyStore
  /** The org tree the records validate against. */
  readonly tree: OrgTree
  /** The prebuilt index over {@link tree}. */
  readonly treeIndex: OrgTreeIndex
  /** The generation every chain resolved from this set carries. */
  readonly generation: string
  /** The provisioned directory this set carries (D-scim-surface). */
  readonly scim: ScimDirectory | undefined
  /** The address condition this set carries, when its source had one. */
  readonly ip: IdentitySetIp | undefined
  /** The matcher over {@link ip}; absent when the set carries no condition. */
  readonly ipAllowed: ((address: string) => boolean) | undefined

  /**
   * Assemble a set from already-built parts.
   * @param parts - the store, the tree and its index, the generation, and the
   * optional directory and address condition.
   */
  constructor(parts: IdentitySetParts) {
    this.keys = parts.keys
    this.tree = parts.tree
    this.treeIndex = parts.treeIndex
    this.generation = parts.generation
    this.scim = parts.scim
    this.ip = parts.ip
    this.ipAllowed = parts.ip === undefined ? undefined : cidrMatcher(parts.ip.allow)
  }
}

/**
 * Build an identity set from one document.
 *
 * The store is constructed once per set, not per operation: the index and the
 * address matcher are built here too, so a resolution only reads them.
 * @param document - the tree, the records and the address condition.
 * @param options - the hasher/clock overrides, the generation and the
 * directory to carry.
 * @returns the set.
 */
export function identitySetOf(document: IdentitySetDocument, options: IdentitySetOptions): IdentitySet {
  return new IdentitySet({
    keys: new VirtualKeyStore({
      ...(options.hasher !== undefined ? { hasher: options.hasher } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      // The data plane pays for one Argon2id derivation per key per TTL; the
      // cache lives with this snapshot and dies with it.
      cache: {},
      records: document.keys,
    }),
    tree: document.org,
    treeIndex: new OrgTreeIndex(document.org),
    generation: options.generation,
    ...(options.scim !== undefined ? { scim: options.scim } : {}),
    ...(document.ip !== undefined ? { ip: document.ip } : {}),
  })
}

/**
 * Restore the provisioned directory a verified bundle carried.
 * @param snapshot - the bundle's SCIM section.
 * @returns the rebuilt directory.
 */
export function scimDirectoryOf(snapshot: ScimSnapshot): ScimDirectory {
  const directory = new ScimDirectory()
  directory.restore(snapshot)
  return directory
}
