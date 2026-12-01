// SPDX-License-Identifier: Apache-2.0
/**
 * The org-tree builders.
 *
 * Two paths produce the tree a credential's chain validates against: the
 * control plane's signed key set arrives as records and is turned into a tree
 * at `serve` startup, and the CLI adds one node path to the local document as
 * an operator creates a key. Both are identity facts, so they live beside the
 * resolver rather than in the composition root and the CLI.
 */

import { scopePath } from '@aifudogs/gateway-core'
import type { VirtualKeyRecord } from './keys.ts'
import type { OrgTree, OrgUnit } from './principal.ts'

/**
 * Build the org tree a distributed key set validates against.
 *
 * The control plane's key records carry their chain; the data plane's resolver
 * checks that chain before admitting a key. The bundle is signed, so this is a
 * shape check, not a trust boundary.
 * @param records - the key records.
 * @param expectedOrgId - the organization this data plane serves, when known.
 * @returns the tree, or `undefined` when the set is empty.
 */
export function orgTreeFromRecords(records: readonly VirtualKeyRecord[], expectedOrgId?: string): OrgTree | undefined {
  return orgTreeFromRecordsIsolated(records, expectedOrgId, issue => {
    throw new Error(issue.message)
  }).tree
}

/** One key the bundle could not install because its org path is malformed. */
export interface MalformedKeyPath {
  /** The key id, so the operator can find and revoke it. */
  readonly id: string
  /** The path as the record carries it. */
  readonly path: string
  /** The refusal the single-record builder would have thrown. */
  readonly message: string
}

/** The accepted key set and the tree it validates against. */
export interface IsolatedOrgTree {
  /** The records whose org path is well formed; the rest were reported. */
  readonly records: VirtualKeyRecord[]
  /** The tree built from `records`, or `undefined` when the set is empty. */
  readonly tree: OrgTree | undefined
}

/**
 * Build the org tree while isolating a per-key malformed path.
 *
 * A single malformed path used to throw from {@link orgTreeFromRecords}, so one
 * bad key record refused the whole signed key set and every credential 401'd
 * until the record was removed by hand. The bundle-level checks (one
 * organization, the expected organization) stay fail-closed; only a key's own
 * path is isolated, and the caller names each skipped key. A non-empty set in
 * which **no** key has a usable path is still refused: installing zero
 * credentials would look like a working gateway that rejects everything.
 * @param records - the key records.
 * @param expectedOrgId - the organization this data plane serves, when known.
 * @param onMalformedPath - called once per skipped record.
 * @returns the accepted records and their tree.
 * @throws {Error} on a multi-org or wrong-org bundle, or when every record's
 *   path is malformed.
 */
export function orgTreeFromRecordsIsolated(
  records: readonly VirtualKeyRecord[],
  expectedOrgId: string | undefined,
  onMalformedPath: (issue: MalformedKeyPath) => void,
): IsolatedOrgTree {
  const first = records[0]
  if (first === undefined) return { records: [], tree: undefined }
  const orgId = first.orgId
  // D-multi-tenant-identity: one data plane serves one organization. A
  // multi-org bundle used to skip every tenant but the first, so those keys
  // silently 401'd. Refuse the bundle and name the organizations
  // instead; the caller fails startup at `stage: identity`.
  const orgs = [...new Set(records.map(record => record.orgId))].sort()
  if (orgs.length > 1) {
    throw new Error(`the identity bundle spans ${orgs.length} organizations (${orgs.join(', ')}); one data plane serves one organization`)
  }
  if (expectedOrgId !== undefined && orgId !== expectedOrgId) {
    throw new Error(`the identity bundle belongs to "${orgId}", but this data plane serves "${expectedOrgId}"`)
  }
  // D81: the tree is an open node list, built from the paths the bundle's
  // own keys carry. Every ancestor of a key's path becomes a node, so the
  // chain validates against the tree the bundle installed rather than
  // against a second, hard-coded shape.
  const units = new Map<string, OrgUnit>()
  const rootPath = scopePath({ orgId })
  units.set(rootPath, { id: orgId, kind: 'org', name: orgId, path: rootPath })
  const accepted: VirtualKeyRecord[] = []
  let skipped = 0
  for (const record of records) {
    // The org check above makes a foreign record impossible; keep the guard
    // so a future refactor cannot reintroduce a silent skip.
    if (record.orgId !== orgId) {
      throw new Error(`the identity bundle mixes organizations "${orgId}" and "${record.orgId}"`)
    }
    const path = record.path
    if (path === undefined || path.length === 0) {
      accepted.push(record)
      continue
    }
    const segments = path.split('/')
    // The first segment is the organization id; every later segment is a node
    // id. The path does not carry the node's kind, so the rebuilt tree labels
    // every non-root node `unit`; admission validates paths, not kinds. The
    // whole path is checked before any node is added, so a rejected record
    // cannot leave a half-built branch behind.
    const malformed = segments[0] !== orgId || segments.some(segment => segment.length === 0)
    if (malformed) {
      skipped += 1
      onMalformedPath({ id: record.id, path, message: `the key "${record.id}" carries the malformed path "${path}"` })
      continue
    }
    accepted.push(record)
    for (let index = 1; index < segments.length; index += 1) {
      const id = segments[index]!
      const nodePath = segments.slice(0, index + 1).join('/')
      if (units.has(nodePath)) continue
      const parentId = segments[index - 1]
      units.set(nodePath, {
        id,
        kind: 'unit',
        name: id,
        path: nodePath,
        ...(parentId !== undefined && parentId.length > 0 ? { parentId } : {}),
      })
    }
  }
  if (accepted.length === 0) {
    throw new Error(`every key in the identity bundle (${String(skipped)}) carries a malformed org path; refusing the key set`)
  }
  return { records: accepted, tree: { orgId, units: [...units.values()] } }
}

/**
 * Add a node to the tree if it is missing (D81).
 *
 * The open form: any kind, under any parent. The root is created when the
 * tree has none, so a caller may name a node of a tenant-defined kind without
 * pre-seeding the tree.
 * @param tree - the tree to extend.
 * @param node - the node to ensure.
 * @returns the tree and the node's materialized path.
 */
export function ensureOrgUnit(
  tree: OrgTree,
  node: { readonly kind: string; readonly name: string; readonly parentPath?: string },
): { readonly tree: OrgTree; readonly path: string } {
  const rootPath = scopePath({ orgId: tree.orgId })
  const parentPath = node.parentPath !== undefined && node.parentPath.length > 0
    ? node.parentPath
    : rootPath
  if (parentPath !== rootPath && !parentPath.startsWith(`${rootPath}/`)) {
    throw new Error(`the parent path "${parentPath}" is not under "${rootPath}"`)
  }
  const id = node.name
  const path = `${parentPath}/${id}`
  const units = [...(tree.units ?? [{ id: tree.orgId, kind: 'org', name: tree.orgId, path: rootPath }])]
  if (units.some(unit => unit.path === path)) return { tree, path }
  // Every ancestor must exist, or the tree is not closed and the chain would
  // validate against a parent the tenant never created.
  if (path !== rootPath && !units.some(unit => unit.path === parentPath)) {
    throw new Error(`the parent path "${parentPath}" names no node in the tree`)
  }
  const parentId = parentPath.slice(parentPath.lastIndexOf('/') + 1)
  units.push({ id, kind: node.kind, name: node.name, path, parentId })
  return { tree: { ...tree, units }, path }
}

/**
 * Add every node of a materialized path to the tree (D81).
 *
 * The inverse of {@link ensureOrgUnit} for a path the caller already has: each
 * segment after the organization is a node id, and the ancestors are created as
 * needed so the tree stays closed. Idempotent.
 * @param tree - the tree to extend.
 * @param path - the materialized path.
 * @param kinds - the kind of each node after the root, when the caller knows
 *   it; a path does not carry kinds, so an unknown node is labelled `unit`.
 * @returns the tree.
 */
export function ensureOrgTreePath(tree: OrgTree, path: string, kinds: readonly string[] = []): OrgTree {
  const segments = path.split('/')
  if (segments[0] !== tree.orgId) {
    throw new Error(`the path "${path}" is not under "${scopePath({ orgId: tree.orgId })}"`)
  }
  for (const segment of segments) {
    if (segment.length === 0) throw new Error(`"${path}" is not a well-formed org path`)
  }
  const rootPath = scopePath({ orgId: tree.orgId })
  const units = new Map<string, OrgUnit>(
    (tree.units ?? [{ id: tree.orgId, kind: 'org', name: tree.orgId, path: rootPath }])
      .map(unit => [unit.path, unit]),
  )
  for (let index = 1; index < segments.length; index += 1) {
    const id = segments[index]
    if (id === undefined || id.length === 0) throw new Error(`"${path}" is not a well-formed org path`)
    const nodePath = segments.slice(0, index + 1).join('/')
    if (units.has(nodePath)) continue
    const parentId = segments[index - 1]
    units.set(nodePath, {
      id,
      kind: kinds[index - 1] ?? 'unit',
      name: id,
      path: nodePath,
      ...(parentId !== undefined ? { parentId } : {}),
    })
  }
  return { ...tree, units: [...units.values()] }
}
