// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane's entities.
 *
 * The org tree is the thing the data plane's principal chain is validated
 * against — the chain is only as good as the tree it names. The control
 * plane owns the tree; the data plane reads it through the policy bundle.
 *
 * The entities are deliberately flat rows with parent ids rather than
 * nested documents: the store is SQL, and a hierarchy over SQL is a set of
 * foreign keys, not a document. The nesting the product shows is derived
 * from the flat rows.
 */

import type { Scope } from '@aifudogs/gateway-policy'

/** An organization. */
export interface Organization {
  /** The organization's id. */
  readonly id: string
  /** The organization's display name. */
  readonly name: string
  /** When the organization was created. */
  readonly createdAt: string
}

/** A department. */
export interface Department {
  readonly id: string
  readonly orgId: string
  readonly name: string
}

/** A team. */
export interface Team {
  readonly id: string
  readonly orgId: string
  readonly departmentId: string
  readonly name: string
}

/** A project. */
export interface Project {
  readonly id: string
  readonly orgId: string
  readonly departmentId: string
  readonly teamId: string
  readonly name: string
}

/** An application. */
export interface Application {
  readonly id: string
  readonly orgId: string
  readonly departmentId: string
  readonly teamId: string
  readonly projectId: string
  readonly name: string
}

/**
 * A cost centre — the billing dimension.
 *
 * A cost centre is hierarchical (a department's cost centre rolls up into
 * the organization's) and its code is unique per organization, so a ledger
 * row tagged with a cost-centre code always resolves to exactly one node.
 */
export interface CostCentre {
  readonly id: string
  readonly orgId: string
  /** The cost centre's code, unique per organization. */
  readonly code: string
  /** The cost centre's display name. */
  readonly name: string
  /** The parent cost centre, when this one rolls up into another. */
  readonly parentId?: string
}

/**
 * A refusal from the org-tree write path (D80).
 *
 * The org tree is written through the admin API, so every refusal is the
 * caller's mistake and names what was wrong. The API turns it into a `400`
 * with the message intact; the store raises it so the rule lives with the
 * data it protects, whichever way the write arrives.
 */
export class OrgTreeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OrgTreeError'
  }
}

/**
 * A registered org-unit kind (D80).
 *
 * A kind is **data**, not code: the nine seeded kinds are the default, and a
 * tenant adds `division`, `squad` or `business_unit` without a migration.
 */
export interface OrgUnitKind {
  /** The kind's name; also the name of the path segment's level. */
  readonly kind: string
  /** The display order. It is **not** a depth constraint — `allowedParents` is. */
  readonly rank: number
  /** The kinds this kind may sit under. */
  readonly allowedParents: readonly string[]
  /**
   * The path segment this kind contributes.
   *
   * Unique per organization, because the materialized path is parsed back into
   * kinds: an ambiguous segment makes the parse wrong.
   */
  readonly segment: string
  /** Whether one node of this kind may exist under a parent. */
  readonly singletonPerParent: boolean
}

/** The input to a kind definition. */
export interface DefineOrgUnitKindInput {
  /** The kind's name. */
  readonly kind: string
  /** The display order; zero or more. */
  readonly rank: number
  /** The kinds this kind may sit under. */
  readonly allowedParents: readonly string[]
  /** The path segment this kind contributes. */
  readonly segment: string
  /** Whether one node of this kind may exist under a parent. */
  readonly singletonPerParent: boolean
}

/**
 * The input to a kind edit.
 *
 * Every field is optional, and an absent field keeps its current value: a
 * partial edit never silently resets the rest of the kind.
 */
export interface UpdateOrgUnitKindInput {
  /** The new display order. */
  readonly rank?: number
  /** The new list of kinds this kind may sit under. */
  readonly allowedParents?: readonly string[]
  /** The new path segment. */
  readonly segment?: string
  /** The new singleton flag. */
  readonly singletonPerParent?: boolean
}

/** One node of the open org tree. */
export interface OrgUnit {
  /** The node's id. */
  readonly id: string
  /** The tenant. */
  readonly orgId: string
  /** The parent node, when this one is not the root. */
  readonly parentId?: string
  /** The kind this node is. */
  readonly kind: string
  /** The node's display name. */
  readonly name: string
  /** The materialized path, `<org>/<id>/<id>/…`; kinds are columns, not segments. */
  readonly path: string
  /**
   * The budget tag a key issued under this unit inherits (D83).
   *
   * Applied **at issuance** and then pinned to the key: a re-org does not
   * re-tag a credential, and a renamed tag does not move a closed period.
   */
  readonly defaultBudgetTagId?: string
}

/** The input to a node creation. */
export interface CreateOrgUnitInput {
  /** The node's id; generated when omitted. */
  readonly id?: string
  /** The parent node. */
  readonly parentId: string
  /** The kind the node is. */
  readonly kind: string
  /** The node's display name. */
  readonly name: string
  /** The budget tag a key issued here inherits (D83). */
  readonly defaultBudgetTagId?: string
}

/**
 * What a node removal did (D80).
 *
 * A node that has ever carried spend is **deactivated**, never deleted: the
 * ledger row keeps its path snapshot, and a closed period must not lose its
 * charge. A node with no history at all is deleted.
 */
export interface OrgUnitRemoval {
  /** Whether the node was deactivated or deleted outright. */
  readonly outcome: 'deactivated' | 'deleted'
  /** The node's id. */
  readonly id: string
  /** The node's materialized path, unchanged by the removal. */
  readonly path: string
  /** When the node was deactivated; absent for a deletion. */
  readonly disabledAt?: string
}

/**
 * The web console's operation roles (D84).
 *
 * Three **kind-agnostic** capability names. A role says *what* may be done; a
 * delegation says *where*, over a subtree of any kind. The level-specific
 * names this replaced (`org_admin`, `department_admin`, `team_admin`,
 * `project_admin`) could not survive an open tree: a `division` is a node, not
 * a role, and a tenant defines its own kinds.
 */
export const CONSOLE_ROLES = ['admin', 'operator', 'viewer'] as const

/** The console operation role. */
export type ConsoleRole = (typeof CONSOLE_ROLES)[number]

/**
 * Whether a value is one of the console's operation roles.
 * @param value - the candidate.
 * @returns whether it is a console role.
 */
export function isConsoleRole(value: unknown): value is ConsoleRole {
  return typeof value === 'string' && (CONSOLE_ROLES as readonly string[]).includes(value)
}

/** A delegation: who administers which subtree (D84). */
export interface Delegation {
  readonly id: string
  readonly orgId: string
  /** The delegated principal. */
  readonly principalId: string
  /**
   * The node whose subtree this grant covers.
   *
   * **Where**, not what. A grant at the organization root is an
   * organization-wide admin.
   */
  readonly scopeUnitId: string
  /**
   * What the delegation grants, from the console's three operation roles.
   *
   * Kind-agnostic by construction (D84): there is no `division_admin`, because
   * a `division` is a node, not a role. A level-specific name could not
   * survive a tenant-defined kind.
   */
  readonly capability: ConsoleRole
}

/** The shape of a cost-centre rollup. */
export interface CostCentreNode extends CostCentre {
  /** The child cost centres. */
  readonly children: readonly CostCentreNode[]
}


/**
 * The scope a delegation covers.
 * @param delegation - the delegation.
 * @returns the scope.
 */
export function delegationScope(delegation: Delegation, unitPath: string): Scope {
  return {
    orgId: delegation.orgId,
    orgUnitId: delegation.scopeUnitId,
    path: unitPath,
  }
}

/**
 * The scope an application node lives under.
 * @param application - the application.
 * @returns the scope.
 */
export function applicationScope(application: Application): Scope {
  return {
    orgId: application.orgId,
    departmentId: application.departmentId,
    teamId: application.teamId,
    projectId: application.projectId,
    applicationId: application.id,
  }
}

/** The scope a cost centre lives under. */
export interface CostCentreScope {
  /** The organization. */
  readonly orgId: string
  /** The department the cost centre belongs to, when it does. */
  readonly departmentId?: string
}



/** The delegation record an organization-wide admin holds: the root's subtree. */
export function orgDelegation(principalId: string, orgId: string): Delegation {
  return {
    id: `${orgId}:org:${principalId}`,
    orgId,
    principalId,
    scopeUnitId: orgId,
    capability: 'admin',
  }
}
