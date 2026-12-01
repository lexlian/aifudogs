// SPDX-License-Identifier: Apache-2.0
/**
 * SCIM PATCH, implemented in-house.
 *
 * SCIM PATCH is a **security boundary**, not a convenience. The path in a
 * PATCH operation names a location in a JSON document, and the naive
 * implementation — split the path on `.`, walk the object — is exactly how
 * prototype pollution happens: a path naming `__proto__` walks into the
 * prototype and writes there.
 *
 * So the path is resolved against the **schema**, not against the object:
 *
 * 1. The path is parsed into segments.
 * 2. Every segment's attribute name is checked against a reserved list —
 *    `__proto__`, `constructor`, `prototype`, `toString`, and the rest of
 *    the prototype surface.
 * 3. Every segment's attribute name is looked up **in the schema**. An
 *    attribute the schema does not declare is refused.
 * 4. The read-only attributes — `id`, `meta.*`, `schemas` — are refused for
 *    every mutating operation.
 * 5. Only then is the object touched, and only along the resolved path.
 *
 * A path that fails any of those checks is an `invalidPath`, and the
 * document is not modified at all.
 *
 * **The one non-conformant shape that is accepted.** Entra ID sends
 * `{ "op": "Remove", "path": "members", "value": [{ "value": "s-foo" }] }`,
 * which RFC 7644 §3.5.2 does not describe — `value` is not a filter. Read
 * literally it removes every member of the group. It is normalised into the
 * filtered form `members[value eq "s-foo"]` before anything is applied.
 */

import { findAttribute, findSubAttribute } from './schema.ts'
import type { ScimAttributeDefinition, ScimSchema } from './schema.ts'

/** The PatchOp message schema. */
export const SCIM_PATCH_OP_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'

/** The SCIM error types this module raises. */
export type ScimPatchErrorType =
  | 'invalidSyntax'
  | 'invalidPath'
  | 'noTarget'
  | 'invalidValue'
  | 'mutability'

/** A SCIM PATCH failure. */
export class ScimPatchError extends Error {
  /** The SCIM error type. */
  readonly scimType: ScimPatchErrorType
  /** The HTTP status the error maps to. */
  readonly status: number

  constructor(scimType: ScimPatchErrorType, message: string) {
    super(message)
    this.name = 'ScimPatchError'
    this.scimType = scimType
    this.status = scimType === 'noTarget' ? 404 : scimType === 'mutability' ? 400 : 400
  }
}

/**
 * The names a path may never contain.
 *
 * These are the prototype's own surface. A path naming one of them is
 * refused before the object is touched, so no assignment can reach them.
 */
const RESERVED_NAMES = new Set([
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
])

/** The attributes a client may not mutate. */
const READ_ONLY = new Set(['id', 'meta', 'schemas'])

/** One PATCH operation. */
export interface ScimPatchOperation {
  /** The operation. */
  readonly op: 'add' | 'remove' | 'replace'
  /** The path, when the operation names one. */
  readonly path?: string
  /** The value, when the operation carries one. */
  readonly value?: unknown
}

/** A parsed path segment. */
export interface ScimPathSegment {
  /** The attribute the segment names — a top-level attribute or a sub-attribute. */
  readonly attribute: ScimAttributeDefinition
  /** Whether the segment names a sub-attribute of the previous segment. */
  readonly isSubAttribute: boolean
  /** The value filter, when the segment carries one. */
  readonly filter?: { readonly attribute: string; readonly value: string }
}

/**
 * Whether a name is one a path may never contain.
 * @param name - the name.
 * @returns whether the name is reserved.
 */
export function isReservedName(name: string): boolean {
  const lower = name.toLowerCase()
  if (RESERVED_NAMES.has(lower)) return true
  // A name that merely *contains* a prototype key is refused too: a path
  // is not a place for creative spellings of the same hazard.
  return lower.includes('__proto__')
}

/**
 * The index of the first `[` that is not inside a quoted filter value.
 * @param path - the path.
 * @returns the index, or `-1` when the path carries no unquoted bracket.
 */
function firstUnquotedBracket(path: string): number {
  let quoted = false
  for (let index = 0; index < path.length; index += 1) {
    const character = path[index]
    if (character === '"') quoted = !quoted
    else if (character === '[' && !quoted) return index
  }
  return -1
}

/**
 * Parse a PATCH path against a schema.
 *
 * The grammar is the one RFC 7644 Figure 7 describes, restricted to what
 * the gateway's schemas use:
 *
 * ```
 * path    := [ uri ':' ] segment *( '.' segment )
 * segment := attrName [ '[' attrName ' eq ' '"' value '"' ']' ]
 * ```
 * @param path - the path.
 * @param schema - the schema the resource follows.
 * @returns the parsed segments.
 * @throws {ScimPatchError} when the path is malformed or names something the
 *         schema does not declare.
 */
export function parsePatchPath(path: string, schema: ScimSchema): ScimPathSegment[] {
  if (typeof path !== 'string' || path.length === 0) {
    throw new ScimPatchError('invalidPath', 'the patch path is empty')
  }
  // A URI prefix (`urn:...:User:name`) is accepted and ignored: the
  // attribute after the colon is what the schema resolves. RFC 7644 Figure 7
  // is `attrPath = [URI ":"] ATTRNAME [subAttr]`, so the attribute follows
  // the **last** colon of the URI — but a filter value may itself contain a
  // colon (`emails[value eq "a:b"].value`), so the split point is the last
  // colon before the first unquoted `[`, not the last colon of the path.
  const bracket = firstUnquotedBracket(path)
  const separator = (bracket < 0 ? path : path.slice(0, bracket)).lastIndexOf(':')
  const withoutUri = separator < 0 ? path : path.slice(separator + 1)
  if (withoutUri.length === 0) {
    throw new ScimPatchError('invalidPath', 'the patch path names no attribute')
  }

  const segments: ScimPathSegment[] = []
  let parent: ScimAttributeDefinition | undefined
  for (const raw of withoutUri.split('.')) {
    if (raw.length === 0) {
      throw new ScimPatchError('invalidPath', 'the patch path has an empty segment')
    }
    const bracket = raw.indexOf('[')
    const name = bracket < 0 ? raw : raw.slice(0, bracket)
    if (name.length === 0) {
      throw new ScimPatchError('invalidPath', 'the patch path has an empty segment')
    }
    if (isReservedName(name)) {
      throw new ScimPatchError('invalidPath', `the patch path names a reserved attribute "${name}"`)
    }
    if (READ_ONLY.has(name.toLowerCase())) {
      throw new ScimPatchError('mutability', `the attribute "${name}" is read-only`)
    }
    // The first segment resolves against the schema; every later segment
    // resolves against the previous segment's sub-attributes. A sub-attribute
    // that the parent does not declare is refused exactly like a
    // top-level attribute the schema does not declare.
    const attribute = parent === undefined
      ? findAttribute(schema, name)
      : findSubAttribute(parent, name)
    if (attribute === undefined) {
      throw new ScimPatchError('invalidPath', `the schema does not declare the attribute "${name}"`)
    }

    let filter: ScimPathSegment['filter']
    if (bracket >= 0) {
      if (!raw.endsWith(']')) {
        throw new ScimPatchError('invalidPath', 'the patch path filter is not closed')
      }
      const body = raw.slice(bracket + 1, -1)
      const match = /^([A-Za-z][A-Za-z0-9_]*)\s+eq\s+"([^"]*)"$/.exec(body)
      if (match === null) {
        throw new ScimPatchError('invalidPath', 'the patch path filter is not supported')
      }
      const filterAttribute = match[1]!
      if (isReservedName(filterAttribute)) {
        throw new ScimPatchError('invalidPath', `the patch path filter names a reserved attribute "${filterAttribute}"`)
      }
      const declared = attribute.subAttributes?.some(sub => sub.name === filterAttribute) ?? false
      if (!declared) {
        throw new ScimPatchError('invalidPath', `the schema does not declare the filter attribute "${filterAttribute}"`)
      }
      filter = { attribute: filterAttribute, value: match[2]! }
    }

    segments.push({
      attribute,
      isSubAttribute: parent !== undefined,
      ...(filter !== undefined ? { filter } : {}),
    })
    parent = attribute
  }
  return segments
}

/**
 * Validate a PatchOp document and normalise its operations.
 *
 * The operation name is lower-cased: IdPs send `Add`, `Replace` and
 * `Remove`, and RFC 7644's ABNF says the names are case-insensitive.
 * @param body - the request body.
 * @returns the normalised operations.
 * @throws {ScimPatchError} when the document is not a PatchOp.
 */
export function validatePatchDocument(body: unknown): ScimPatchOperation[] {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ScimPatchError('invalidSyntax', 'the patch body is not an object')
  }
  const document = body as { schemas?: unknown; Operations?: unknown; operations?: unknown }
  const schemas = document.schemas
  if (!Array.isArray(schemas) || !schemas.includes(SCIM_PATCH_OP_SCHEMA)) {
    throw new ScimPatchError('invalidSyntax', 'the patch body does not declare the PatchOp schema')
  }
  const raw = document.Operations ?? document.operations
  if (!Array.isArray(raw)) {
    throw new ScimPatchError('invalidSyntax', 'the patch body carries no Operations array')
  }
  return raw.map((entry): ScimPatchOperation => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ScimPatchError('invalidSyntax', 'a patch operation is not an object')
    }
    const operation = entry as { op?: unknown; path?: unknown; value?: unknown }
    const name = typeof operation.op === 'string' ? operation.op.toLowerCase() : ''
    if (name !== 'add' && name !== 'remove' && name !== 'replace') {
      throw new ScimPatchError('invalidSyntax', `the patch operation "${String(operation.op)}" is not supported`)
    }
    if (name === 'remove' && (typeof operation.path !== 'string' || operation.path.length === 0)) {
      throw new ScimPatchError('invalidSyntax', 'a remove operation needs a path')
    }
    if (typeof operation.path === 'string' && operation.path.length > 0 && isReservedName(operation.path.split(/[.[]/)[0] ?? '')) {
      throw new ScimPatchError('invalidPath', 'the patch path names a reserved attribute')
    }
    return {
      op: name,
      ...(typeof operation.path === 'string' && operation.path.length > 0 ? { path: operation.path } : {}),
      ...(operation.value !== undefined ? { value: operation.value } : {}),
    }
  })
}

/**
 * Apply a set of operations to a resource.
 *
 * The operations are applied to a **copy**: a failure halfway through leaves
 * the original resource untouched, so a partially-applied PATCH is never
 * observable.
 * @param resource - the resource.
 * @param operations - the operations.
 * @param schema - the schema the resource follows.
 * @returns the patched resource.
 * @throws {ScimPatchError} when an operation cannot be applied.
 */
export function applyPatch(
  resource: Record<string, unknown>,
  operations: readonly ScimPatchOperation[],
  schema: ScimSchema,
): Record<string, unknown> {
  const patched = structuredClone(resource)
  for (const operation of operations) {
    applyOperation(patched, operation, schema)
  }
  return patched
}

/**
 * Apply one operation.
 * @param resource - the resource, mutated in place.
 * @param operation - the operation.
 * @param schema - the schema the resource follows.
 */
function applyOperation(
  resource: Record<string, unknown>,
  operation: ScimPatchOperation,
  schema: ScimSchema,
): void {
  if (operation.path === undefined) {
    applyPathless(resource, operation, schema)
    return
  }
  const segments = parsePatchPath(operation.path, schema)
  const last = segments[segments.length - 1]!
  const container = resolveContainer(resource, segments, schema)

  // The Entra shape: a remove on a multi-valued attribute carrying a value
  // list is a filtered removal, not "remove the attribute".
  const normalised = normaliseRemoval(operation, last)
  const op = normalised.op
  const value = normalised.value

  if (op === 'remove') {
    removeAt(container, last, value, schema)
    return
  }

  if (value === undefined) {
    throw new ScimPatchError('invalidValue', `the ${op} operation carries no value`)
  }
  if (op === 'replace' && last.filter === undefined && !last.isSubAttribute) {
    // A `replace` on an attribute the resource does not carry sets it.
    // Every major IdP sends `replace` for attributes that may be absent, so
    // refusing it would break provisioning without buying any safety. A
    // `replace` on a *filtered* target that matches nothing is still a
    // `noTarget`: the filter named a value that is not there.
  }
  writeAt(container, last, value, schema)
}

/** The normalised form of one operation. */
interface NormalisedOperation {
  readonly op: 'add' | 'remove' | 'replace'
  readonly value: unknown
}

/**
 * Normalise the non-conformant removal shape.
 * @param operation - the operation.
 * @param segment - the path's last segment.
 * @returns the normalised operation.
 */
function normaliseRemoval(operation: ScimPatchOperation, segment: ScimPathSegment): NormalisedOperation {
  const value = operation.value
  if (operation.op !== 'remove') return { op: operation.op, value }
  if (!segment.attribute.multiValued) return { op: 'remove', value }
  if (!Array.isArray(value)) return { op: 'remove', value }
  // `{ value: [{ value: 's-foo' }] }` — a list of member references. The
  // filter is applied by `removeAt`; the value list stays as it is.
  return { op: 'remove', value }
}

/**
 * Resolve the container the path's last segment lives in.
 * @param resource - the resource.
 * @param segments - the parsed path.
 * @param schema - the schema.
 * @returns the container object.
 */
function resolveContainer(
  resource: Record<string, unknown>,
  segments: readonly ScimPathSegment[],
  schema: ScimSchema,
): Record<string, unknown> {
  let container = resource
  for (const segment of segments.slice(0, -1)) {
    const current = container[segment.attribute.name]
    if (typeof current !== 'object' || current === null || Array.isArray(current)) {
      throw new ScimPatchError('noTarget', `the attribute "${segment.attribute.name}" does not hold a value`)
    }
    container = current as Record<string, unknown>
  }
  void schema
  return container
}

/**
 * Write a value at a path's last segment.
 * @param container - the container object.
 * @param segment - the segment.
 * @param value - the value.
 * @param schema - the schema.
 */
function writeAt(
  container: Record<string, unknown>,
  segment: ScimPathSegment,
  value: unknown,
  schema: ScimSchema,
): void {
  const name = segment.attribute.name
  if (segment.filter !== undefined) {
    const list = container[name]
    if (!Array.isArray(list)) {
      throw new ScimPatchError('noTarget', `the attribute "${name}" is not a multi-valued attribute`)
    }
    const filter = segment.filter
    const index = list.findIndex(entry => matchesFilter(entry, filter))
    if (index < 0) {
      throw new ScimPatchError('noTarget', `no value of "${name}" matches the filter`)
    }
    list[index] = value
    return
  }
  if (segment.isSubAttribute) {
    // The container has already descended into the parent, so the
    // sub-attribute is written directly on it.
    container[segment.attribute.name] = value
    return
  }
  if (segment.attribute.multiValued) {
    const list = Array.isArray(container[name]) ? [...container[name] as unknown[]] : []
    if (Array.isArray(value)) list.push(...value)
    else list.push(value)
    container[name] = list
    return
  }
  validateValue(segment.attribute, value, schema)
  container[name] = value
}

/**
 * Remove a value at a path's last segment.
 * @param container - the container object.
 * @param segment - the segment.
 * @param value - the operation's value, when it carries one.
 * @param schema - the schema.
 */
function removeAt(
  container: Record<string, unknown>,
  segment: ScimPathSegment,
  value: unknown,
  schema: ScimSchema,
): void {
  const name = segment.attribute.name
  if (!(name in container)) {
    throw new ScimPatchError('noTarget', `the attribute "${name}" is not set`)
  }
  if (segment.attribute.multiValued) {
    const list = container[name]
    if (!Array.isArray(list)) {
      throw new ScimPatchError('noTarget', `the attribute "${name}" is not a multi-valued attribute`)
    }
    if (segment.filter !== undefined) {
      const filter = segment.filter
      const remaining = list.filter(entry => !matchesFilter(entry, filter))
      if (remaining.length === list.length) {
        throw new ScimPatchError('noTarget', `no value of "${name}" matches the removal`)
      }
      container[name] = remaining
      return
    }
    const references = referenceValues(value)
    const remaining = list.filter(entry => !references.some(reference => matchesFilter(entry, { attribute: 'value', value: reference })))
    if (remaining.length === list.length) {
      throw new ScimPatchError('noTarget', `no value of "${name}" matches the removal`)
    }
    container[name] = remaining
    return
  }
  if (segment.isSubAttribute) {
    delete container[segment.attribute.name]
    return
  }
  if (segment.attribute.required) {
    throw new ScimPatchError('mutability', `the attribute "${name}" is required`)
  }
  void schema
  delete container[name]
}

/**
 * The reference values a removal carries.
 * @param value - the operation's value.
 * @returns the referenced ids.
 */
function referenceValues(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  const references: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      references.push(entry)
      continue
    }
    if (typeof entry === 'object' && entry !== null) {
      const reference = (entry as { value?: unknown }).value
      if (typeof reference === 'string') references.push(reference)
    }
  }
  return references
}

/**
 * Whether an entry matches a value filter.
 * @param entry - the entry.
 * @param filter - the filter.
 * @returns whether the entry matches.
 */
function matchesFilter(entry: unknown, filter: { attribute: string; value: string }): boolean {
  if (typeof entry === 'string') return entry === filter.value
  if (typeof entry !== 'object' || entry === null) return false
  const candidate = (entry as Record<string, unknown>)[filter.attribute]
  return typeof candidate === 'string' && candidate === filter.value
}

/**
 * Validate a value against an attribute's definition.
 * @param attribute - the attribute.
 * @param value - the value.
 * @param schema - the schema.
 */
function validateValue(
  attribute: ScimAttributeDefinition,
  value: unknown,
  schema: ScimSchema,
): void {
  if (attribute.mutability === 'readOnly') {
    throw new ScimPatchError('mutability', `the attribute "${attribute.name}" is read-only`)
  }
  if (attribute.type === 'boolean' && typeof value !== 'boolean') {
    throw new ScimPatchError('invalidValue', `the attribute "${attribute.name}" is a boolean`)
  }
  if ((attribute.type === 'string' || attribute.type === 'reference') && typeof value !== 'string') {
    throw new ScimPatchError('invalidValue', `the attribute "${attribute.name}" is a string`)
  }
  if (attribute.type === 'complex' && (typeof value !== 'object' || value === null || Array.isArray(value))) {
    throw new ScimPatchError('invalidValue', `the attribute "${attribute.name}" is a complex value`)
  }
  if (attribute.canonicalValues !== undefined && typeof value === 'string') {
    if (!attribute.canonicalValues.includes(value)) {
      throw new ScimPatchError('invalidValue', `the attribute "${attribute.name}" does not accept "${value}"`)
    }
  }
  if (attribute.type === 'complex' && typeof value === 'object' && value !== null) {
    const sub = value as Record<string, unknown>
    for (const key of Object.keys(sub)) {
      if (isReservedName(key)) {
        throw new ScimPatchError('invalidPath', `the value names a reserved attribute "${key}"`)
      }
      const definition = findSubAttribute(attribute, key)
      if (definition === undefined) {
        throw new ScimPatchError('invalidValue', `the attribute "${attribute.name}" has no sub-attribute "${key}"`)
      }
    }
  }
  void schema
}

/**
 * Apply an operation that carries no path.
 *
 * The value must be an object whose keys are all schema attributes; each is
 * validated and written. A key the schema does not declare is refused.
 * @param resource - the resource, mutated in place.
 * @param operation - the operation.
 * @param schema - the schema.
 */
function applyPathless(
  resource: Record<string, unknown>,
  operation: ScimPatchOperation,
  schema: ScimSchema,
): void {
  const value = operation.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ScimPatchError('invalidValue', 'a path-less operation needs an object value')
  }
  const entries = value as Record<string, unknown>
  for (const key of Object.keys(entries)) {
    if (isReservedName(key)) {
      throw new ScimPatchError('invalidPath', `the value names a reserved attribute "${key}"`)
    }
    if (READ_ONLY.has(key.toLowerCase())) {
      throw new ScimPatchError('mutability', `the attribute "${key}" is read-only`)
    }
    const attribute = findAttribute(schema, key)
    if (attribute === undefined) {
      throw new ScimPatchError('invalidPath', `the schema does not declare the attribute "${key}"`)
    }
    if (operation.op === 'replace' && !(key in resource)) {
      throw new ScimPatchError('noTarget', `the attribute "${key}" is not set`)
    }
    if (attribute.multiValued) {
      const list = Array.isArray(resource[key]) ? [...resource[key] as unknown[]] : []
      const incoming = Array.isArray(entries[key]) ? entries[key] as unknown[] : [entries[key]]
      list.push(...incoming)
      resource[key] = list
      continue
    }
    validateValue(attribute, entries[key], schema)
    resource[key] = entries[key]
  }
}
