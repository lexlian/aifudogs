// SPDX-License-Identifier: Apache-2.0
/**
 * Resource scope derivation.
 *
 * The path grammar and subtree comparison are `@aifudogs/gateway-core`'s
 * (`core/src/org.ts`); this module re-exports them so the policy package's
 * public surface is unchanged, and owns the one policy-specific question: the
 * scope a resource lives under, derived from its id.
 */

import type { ResourceKind, Scope } from './types.ts'

export {
  ORG_LEVELS,
  isScopePath,
  parseScopePath,
  scopeCovers,
  scopePath,
  scopeSegments,
  scopeWithin,
} from '@aifudogs/gateway-core'

/**
 * The scope of a resource, derived from its id and the caller's scope.
 *
 * A resource id may name a scope of its own — `department:engineering` — in
 * which case the resource's scope is that node. An id that names no scope
 * inherits the caller's, which is how a resource that belongs to the
 * organization (a price card, a policy bundle) is modelled.
 * @param kind - the resource kind.
 * @param id - the resource id.
 * @param caller - the caller's scope.
 * @returns the resource's scope.
 */
export function resourceScope(kind: ResourceKind, id: string, caller: Scope): Scope {
  const separator = id.indexOf(':')
  if (separator <= 0) return caller
  const named = id.slice(0, separator)
  const value = id.slice(separator + 1)
  if (value.length === 0) return caller
  if (named !== kind) return caller
  switch (named) {
    case 'org':
      return { orgId: value }
    case 'department':
      return { orgId: caller.orgId, departmentId: value }
    case 'team':
      return { orgId: caller.orgId, ...(caller.departmentId !== undefined ? { departmentId: caller.departmentId } : {}), teamId: value }
    case 'project':
      return {
        orgId: caller.orgId,
        ...(caller.departmentId !== undefined ? { departmentId: caller.departmentId } : {}),
        ...(caller.teamId !== undefined ? { teamId: caller.teamId } : {}),
        projectId: value,
      }
    case 'application':
      return {
        orgId: caller.orgId,
        ...(caller.departmentId !== undefined ? { departmentId: caller.departmentId } : {}),
        ...(caller.teamId !== undefined ? { teamId: caller.teamId } : {}),
        ...(caller.projectId !== undefined ? { projectId: caller.projectId } : {}),
        applicationId: value,
      }
    default:
      return caller
  }
}
