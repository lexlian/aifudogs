// SPDX-License-Identifier: Apache-2.0
/**
 * Resource resolution.
 *
 * The discipline comes from the harness's `dsh-api-gateway`:
 * `callResources()` resolves the resources a call touches **from validated
 * arguments, before any lookup**, and a malformed resource id yields
 * `undefined` — a deny — rather than an allow.
 *
 * The gateway's ABAC layer mirrors that exactly. The order is not an
 * implementation detail: if a lookup ran first, a malformed id could be
 * resolved by accident (a lookup that matches nothing, or matches something
 * the caller should not have reached), and the decision would be made on the
 * lookup's answer instead of the id's validity.
 *
 * Three classes of id are refused outright:
 *
 * - **Syntactically invalid** — empty, over-long, or carrying a character
 *   that has no business in an id.
 * - **Prototype keys** — `__proto__`, `constructor`, `prototype`. The same
 *   refusal the SCIM PATCH path makes, for the same reason.
 * - **Out of subtree** — an id that names a scope the caller is not inside.
 */

import { resourceScope, scopeCovers } from './scope.ts'
import type { Resource, ResourceKind, Scope } from './types.ts'

/** The longest id the gateway accepts. */
export const MAX_RESOURCE_ID_LENGTH = 128

/** The characters an id may contain after its first character. */
const ID_BODY = /^[A-Za-z0-9._:@=+-]*$/

/** The names that would reach a prototype. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype'])

/** The options one resolution is made with. */
export interface ResolveResourceOptions {
  /**
   * The attributes of the resource, for the ABAC rules.
   *
   * The callback runs **after** the id is validated, so an attacker cannot
   * use a malformed id to probe the store.
   */
  readonly attributes?: (kind: ResourceKind, id: string) => Readonly<Record<string, string>>
}

/**
 * Whether a resource id is syntactically valid.
 *
 * The test is deliberately narrow. An id is an opaque handle: letters,
 * digits, and a small set of separators. Anything else — a path separator, a
 * space, a control character, a `..` segment — is refused rather than
 * sanitised, because a sanitised id is a different id and the caller asked
 * about the one it sent.
 * @param id - the id.
 * @returns whether the id is well-formed.
 */
export function isValidResourceId(id: string): boolean {
  if (typeof id !== 'string') return false
  if (id.length === 0 || id.length > MAX_RESOURCE_ID_LENGTH) return false
  if (RESERVED.has(id.toLowerCase())) return false
  if (!/^[A-Za-z0-9]/.test(id)) return false
  if (!ID_BODY.test(id.slice(1))) return false
  if (id.includes('..')) return false
  return true
}

/**
 * Resolve one resource from a caller's arguments.
 *
 * The resolution happens entirely from the arguments: no store is consulted,
 * and no rule is evaluated. A malformed id, or one that names a scope
 * outside the caller's subtree, resolves to `undefined` — which the caller
 * must treat as a deny.
 * @param kind - the resource kind.
 * @param id - the resource id, optionally prefixed with its scope
 *             (`department:engineering`).
 * @param scope - the caller's scope.
 * @param options - the resolution options.
 * @returns the resolved resource, or `undefined` when the id does not resolve.
 */
export function resolveResource(
  kind: ResourceKind,
  id: string,
  scope: Scope,
  options: ResolveResourceOptions = {},
): Resource | undefined {
  if (!isValidResourceId(id)) return undefined

  const colon = id.indexOf(':')
  if (colon >= 0) {
    const prefix = id.slice(0, colon)
    const value = id.slice(colon + 1)
    if (!isValidResourceId(value)) return undefined
    // A scope prefix must name the resource's own kind: a `model` resource
    // cannot claim to be a department.
    if (prefix !== kind) return undefined
    const derived = resourceScope(kind, id, scope)
    // The caller may only reach inside its own subtree.
    if (!scopeCovers(scope, derived)) return undefined
    return {
      kind,
      id: value,
      scope: derived,
      attributes: options.attributes?.(kind, value) ?? {},
    }
  }

  return {
    kind,
    id,
    scope,
    attributes: options.attributes?.(kind, id) ?? {},
  }
}

/** The result of resolving a request's resources. */
export interface ResolvedResources {
  /** The resources, in the order they were requested. */
  readonly resources: readonly Resource[]
}

/**
 * Resolve every resource a request touches, before any lookup.
 *
 * All-or-nothing: if one id fails to resolve, the whole set fails. A request
 * that names three resources and gets one malformed is refused as a whole —
 * a partially-resolved set would let the caller reason about which of their
 * ids were honoured.
 * @param requests - the resource arguments.
 * @param scope - the caller's scope.
 * @param options - the resolution options.
 * @returns the resolved resources, or `undefined` when any id failed.
 */
export function resolveResources(
  requests: readonly { readonly kind: ResourceKind; readonly id: string }[],
  scope: Scope,
  options: ResolveResourceOptions = {},
): ResolvedResources | undefined {
  const resources: Resource[] = []
  for (const request of requests) {
    const resolved = resolveResource(request.kind, request.id, scope, options)
    if (resolved === undefined) return undefined
    resources.push(resolved)
  }
  return { resources }
}

/**
 * Describe a resolution failure, for an audit record.
 *
 * The message never echoes the offending id: an id can carry a secret in a
 * customer-chosen name, and an audit record is a durable artefact.
 * @param kind - the resource kind.
 * @param reason - the failure reason.
 * @returns the description.
 */
export function describeResolutionFailure(kind: ResourceKind, reason: string): string {
  return `the ${kind} resource id is not resolvable (${reason})`
}

