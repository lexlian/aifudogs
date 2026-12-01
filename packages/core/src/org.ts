// SPDX-License-Identifier: Apache-2.0
/**
 * The organization scope and its materialized path.
 *
 * A scope is the unit of delegation: "this role, over this subtree". The path
 * form makes the comparison a prefix test, which is exactly the semantics an
 * administrator expects — a department admin administers the teams inside the
 * department, and not the department's sibling.
 *
 * ```
 * acme
 * acme/engineering/11111111-1111-4111-8111-111111111111
 * acme/engineering/11111111-1111-4111-8111-111111111111/platform/22222222-2222-4222-8222-222222222222
 * acme/holdings/33333333-3333-4333-8333-333333333333/emea/44444444-4444-4444-8444-444444444444
 * ```
 *
 * The first segment is the organization id. After it, segments **alternate**:
 * positions 1, 3, 5, … are mutable, name-derived display segments, and the
 * positions that follow them, 2, 4, 6, …, are immutable UUID node ids. The leaf
 * of a non-root path is always the UUID. Renaming a node changes its display
 * segment and the display segments of every descendant, but never a UUID; a
 * control-side history table maps old paths to new ones.
 *
 * Paths written under the **legacy** all-id grammar (`acme/eng/platform`) are
 * still read: when no segment at index 2, 4, 6, … carries a UUID, every post-root
 * segment is treated as a node id. {@link scopeSegments} is the one reader that
 * resolves the two shapes.
 *
 * This module is the one grammar. Identity, policy, the ledger and the control
 * plane all render and parse the same shape here.
 *
 * **The kinds are tenant data (D80, D81).** The parser therefore checks only
 * the shape: at least one segment, every segment non-empty. Whether a path
 * names real nodes, and what kind each node is, is checked where the tree is
 * known.
 *
 * What a path names is checked where the tree is known, not here: the control
 * plane owns `org_unit` and refuses a scope that resolves to no node. This
 * module cannot know a tenant's kinds, so it checks the shape and the shape
 * only.
 */

/** A scope in the org hierarchy: the organization and the optional levels under it. */
export interface OrgScope {
  /** The organization. */
  readonly orgId: string
  /**
   * The node this scope names (D81).
   *
   * One credential names one node. Under the open tree the four fixed ids
   * below cannot express it — a `division` is not a `department` — so the node
   * is named by its id, and the materialized path carries the lineage.
   */
  readonly orgUnitId?: string
  /** The department. */
  readonly departmentId?: string
  /** The team. */
  readonly teamId?: string
  /** The project. */
  readonly projectId?: string
  /** The application. */
  readonly applicationId?: string
  /**
   * The materialized path, when the caller has one.
   *
   * The open tree (D26) lets a tenant define kinds the fixed fields cannot
   * name; the path is the authority in that case. When it is absent, the path
   * is derived from the fixed fields.
   */
  readonly path?: string
}

/**
 * The retired leading segment of a materialized path.
 *
 * Older documents, control rows and signed bundles rendered the organization
 * as `org/<orgId>`. The current grammar renders `<orgId>`; migration code names
 * the retired spelling once, here, instead of open-coding it in every reader.
 * @deprecated migration only.
 */
export const LEGACY_SCOPE_ROOT = 'org/'

/**
 * A field below the organization, in hierarchy order.
 *
 * @deprecated The four fixed levels are the legacy vocabulary. D81 removes
 * them from the chain, the key record, the ledger row and the policy scope;
 * this type goes with them.
 */
export type OrgLevelField = 'departmentId' | 'teamId' | 'projectId' | 'applicationId'

/**
 * The fixed levels, in hierarchy order.
 *
 * @deprecated The seeded kinds are data now (`org_unit_kind`), and the path is
 * the authority (D80, D81). This table survives only to order a path for a
 * credential that still carries the legacy fixed fields; the keyword no longer
 * appears in the path.
 */
export const ORG_LEVELS = [
  ['departmentId', 'dept'],
  ['teamId', 'team'],
  ['projectId', 'project'],
  ['applicationId', 'app'],
] as const satisfies readonly (readonly [OrgLevelField, string])[]

/**
 * Render a scope as a path.
 *
 * The path is `/`-separated and each level names its kind, so `dept/eng` and
 * `team/eng` are different scopes — an id reused across levels never
 * collides. A materialized path wins when present.
 *
 * The derivation from the four fixed fields is the **legacy** path: it
 * survives only for a credential that still carries them (D81 removes the
 * fields, and the path becomes the only rendering).
 *
 * **The invariant.** A scope that names a node (`orgUnitId`) must carry that
 * node's path. A scope without a path is the organization's root. The
 * identity layer holds that invariant — a credential always carries the path
 * of the node it names, and one that does not resolve is refused at admission
 * (D85) — so the derivation below is never the only record of a node's
 * lineage.
 * @param scope - the scope.
 * @returns the path.
 */
export function scopePath(scope: OrgScope): string {
  if (scope.path !== undefined && scope.path.length > 0) return scope.path
  // The organization id is the root segment; every later segment is an id.
  // The kind each id names is a column on the tree, not a path segment.
  const parts = [scope.orgId]
  for (const [field] of ORG_LEVELS) {
    const id = scope[field]
    if (id !== undefined && id.length > 0) parts.push(id)
  }
  return parts.join('/')
}

/**
 * Parse a scope path back into a scope.
 *
 * The parser is **structural**: the first segment is the organization id and
 * every segment must be non-empty. Under the paired grammar the leaf is a UUID
 * node id; under the legacy all-id grammar it is the last id. The parser does
 * not distinguish the two — both are one path, kept verbatim — and it does not
 * check the vocabulary, because a tenant's kinds are its own data (D80).
 *
 * The returned scope carries the **path** rather than the four fixed fields,
 * so re-rendering it reproduces the input exactly. That is what makes the
 * open tree work: `scopePath(parseScopePath(p)) === p` for every well-formed
 * `p`, whether or not this module knows its kinds.
 *
 * Whether the path names a **real** node is checked where the tree is known —
 * the control plane owns `org_unit` and refuses a scope that resolves to
 * nothing. This module cannot know a tenant's kinds, so it checks the shape
 * and the shape only.
 * @param path - the scope path.
 * @returns the scope, or `undefined` when the path is malformed.
 */
export function parseScopePath(path: string): OrgScope | undefined {
  const segments = path.split('/')
  if (segments.length === 0) return undefined
  const orgId = segments[0]
  if (orgId === undefined || orgId.length === 0) return undefined
  for (const segment of segments) {
    if (segment.length === 0) return undefined
  }
  // The leaf of the path is the node the scope names: a UUID under the paired
  // grammar, an id under the legacy one; the organization's own root is the
  // leaf of a one-segment path. Its shape is irrelevant to the parser.
  const leaf = segments[segments.length - 1]
  if (leaf === undefined || leaf.length === 0) return undefined
  return { orgId, orgUnitId: leaf, path }
}

/**
 * Whether a value is structurally a scope path.
 *
 * Exactly the question {@link parseScopePath} asks, asked without building the
 * scope: at least one non-empty segment, every segment non-empty. The rule
 * lives in one place, so the check and the parse cannot drift apart.
 * @param value - the candidate.
 * @returns whether it is a path of the right shape.
 */
export function isScopePath(value: string): boolean {
  return parseScopePath(value) !== undefined
}

/** The shape of an immutable UUID node id in a paired path. */
const UUID_SEGMENT = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/**
 * The level/id pairs of a path, in order.
 *
 * Only **node ids** are returned. Under the paired grammar the display segments
 * at positions 1, 3, 5, … are mutable slugs and are skipped; the ids are the
 * UUIDs at positions 2, 4, 6, …. A display segment that happens to look like an
 * id is therefore never emitted as one. This is the read side the budget plugin
 * uses to find a principal's unit ancestors without a second parser.
 *
 * Legacy paths written before the paired grammar carried ids at every position
 * and have no UUID at index 2, 4, 6, …. They keep their old reading: every
 * post-root segment is an id. The heuristic is shape-based rather than a parity
 * check, because a legacy path may also have an even number of segments.
 * @param path - the scope path.
 * @returns the pairs; an unpaired trailing display segment is ignored.
 */
export function scopeSegments(path: string): readonly { readonly level: string; readonly id: string }[] {
  const segments = path.split('/')
  const pairs: { level: string; id: string }[] = []
  const root = segments[0]
  // The root pair is synthesized: the first segment is the organization id.
  if (root !== undefined && root.length > 0) pairs.push({ level: 'org', id: root })
  // A UUID at index 2, 4, 6, … means the path was written with paired segments;
  // the positions before them are display segments, not ids. With no such
  // position the path is a legacy all-id path and every segment is an id.
  const paired = segments.some((segment, index) =>
    index >= 2 && index % 2 === 0 && UUID_SEGMENT.test(segment))
  if (paired) {
    for (let index = 2; index < segments.length; index += 2) {
      const id = segments[index]
      if (id === undefined || id.length === 0) continue
      pairs.push({ level: 'unit', id })
    }
  } else {
    for (let index = 1; index < segments.length; index += 1) {
      const id = segments[index]
      if (id === undefined || id.length === 0) continue
      pairs.push({ level: 'unit', id })
    }
  }
  return pairs
}

/**
 * Narrow a value to the scope fields.
 *
 * A caller that holds a wider object (a principal, a claim set, a delegation)
 * uses this instead of listing the six fields again; an absent optional field
 * is omitted rather than set to `undefined`.
 * @param source - the wider value.
 * @returns a fresh scope with only the scope fields.
 */
export function pickScope(source: OrgScope): OrgScope {
  return {
    orgId: source.orgId,
    ...(source.orgUnitId !== undefined ? { orgUnitId: source.orgUnitId } : {}),
    ...(source.departmentId !== undefined ? { departmentId: source.departmentId } : {}),
    ...(source.teamId !== undefined ? { teamId: source.teamId } : {}),
    ...(source.projectId !== undefined ? { projectId: source.projectId } : {}),
    ...(source.applicationId !== undefined ? { applicationId: source.applicationId } : {}),
    ...(source.path !== undefined ? { path: source.path } : {}),
  }
}

/**
 * Whether a grant's scope covers a target's scope.
 *
 * A grant covers its own scope and everything beneath it. It never covers a
 * sibling, and it never covers an ancestor — a team admin administers the
 * team's projects, not the department the team sits in.
 * @param grant - the granted scope.
 * @param target - the scope being acted on.
 * @returns whether the grant covers the target.
 */
export function scopeCovers(grant: OrgScope, target: OrgScope): boolean {
  const grantPath = scopePath(grant)
  const targetPath = scopePath(target)
  return targetPath === grantPath || targetPath.startsWith(`${grantPath}/`)
}

/**
 * Whether one scope is the same as, or inside, another.
 * @param inner - the candidate descendant.
 * @param outer - the candidate ancestor.
 * @returns whether `inner` is inside `outer`.
 */
export function scopeWithin(inner: OrgScope, outer: OrgScope): boolean {
  return scopeCovers(outer, inner)
}
