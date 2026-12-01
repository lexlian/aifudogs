// SPDX-License-Identifier: Apache-2.0
/**
 * The SCIM schemas.
 *
 * SCIM validation is **receiver-side**: a request is interpreted in the
 * context of the server's own schema, with no document-validation pass a
 * client could pre-check against. The schema is therefore not documentation
 * — it is the thing the PATCH path resolves against, and a path naming an
 * attribute the schema does not declare is refused.
 *
 * The two schemas here are the RFC 7643 core ones: `User` and `Group`, with
 * the enterprise extension attributes the gateway's chain needs.
 */

/** An attribute's type. */
export type ScimAttributeType = 'string' | 'boolean' | 'decimal' | 'integer' | 'dateTime' | 'reference' | 'complex'

/** An attribute's mutability. */
export type ScimMutability = 'readOnly' | 'readWrite' | 'immutable'

/** One attribute definition. */
export interface ScimAttributeDefinition {
  /** The attribute's name. */
  readonly name: string
  /** The attribute's type. */
  readonly type: ScimAttributeType
  /** Whether the attribute holds several values. */
  readonly multiValued: boolean
  /** Whether the attribute is required. */
  readonly required: boolean
  /** Whether the attribute's values are case-sensitive. */
  readonly caseExact: boolean
  /** The attribute's mutability. */
  readonly mutability: ScimMutability
  /** Whether the attribute is returned in a response. */
  readonly returned: 'always' | 'never' | 'default' | 'request'
  /** The sub-attributes, for a complex attribute. */
  readonly subAttributes?: readonly ScimAttributeDefinition[]
  /** The values the attribute accepts. */
  readonly canonicalValues?: readonly string[]
  /** The resource types a reference attribute may point at. */
  readonly referenceTypes?: readonly string[]
  /** Whether the attribute's values are unique within the resource. */
  readonly uniqueness?: 'server' | 'global' | 'none'
}

/** One SCIM schema. */
export interface ScimSchema {
  /** The schema's id, in URN form. */
  readonly id: string
  /** The schema's name. */
  readonly name: string
  /** The schema's description. */
  readonly description: string
  /** The schema's attributes. */
  readonly attributes: readonly ScimAttributeDefinition[]
}

/** The `User` schema. */
export const USER_SCHEMA: ScimSchema = {
  id: 'urn:ietf:params:scim:schemas:core:2.0:User',
  name: 'User',
  description: 'A human principal.',
  attributes: [
    { name: 'id', type: 'string', multiValued: false, required: false, caseExact: true, mutability: 'readOnly', returned: 'default', uniqueness: 'server' },
    { name: 'externalId', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'userName', type: 'string', multiValued: false, required: true, caseExact: false, mutability: 'immutable', returned: 'default', uniqueness: 'server' },
    { name: 'name', type: 'complex', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'formatted', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'familyName', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'givenName', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    ] },
    { name: 'displayName', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'active', type: 'boolean', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'emails', type: 'complex', multiValued: true, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'value', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'type', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', canonicalValues: ['work', 'home', 'other'] },
      { name: 'primary', type: 'boolean', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    ] },
    { name: 'groups', type: 'complex', multiValued: true, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'value', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'display', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    ] },
    { name: 'entitlements', type: 'complex', multiValued: true, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'value', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    ] },
    { name: 'roles', type: 'complex', multiValued: true, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'value', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'display', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    ] },
    { name: 'org', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'department', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'team', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'project', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'application', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
  ],
}

/** The `Group` schema. */
export const GROUP_SCHEMA: ScimSchema = {
  id: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  name: 'Group',
  description: 'A named set of principals.',
  attributes: [
    { name: 'id', type: 'string', multiValued: false, required: false, caseExact: true, mutability: 'readOnly', returned: 'default', uniqueness: 'server' },
    { name: 'externalId', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'displayName', type: 'string', multiValued: false, required: true, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'server' },
    { name: 'members', type: 'complex', multiValued: true, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'value', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'display', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
      { name: 'type', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', canonicalValues: ['User', 'Group'] },
    ] },
    { name: 'org', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'department', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'team', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
  ],
}

/**
 * Find an attribute by name.
 * @param schema - the schema.
 * @param name - the attribute's name.
 * @returns the definition, or `undefined`.
 */
export function findAttribute(schema: ScimSchema, name: string): ScimAttributeDefinition | undefined {
  return schema.attributes.find(attribute => attribute.name === name)
}

/**
 * Find a sub-attribute by name.
 * @param attribute - the parent attribute.
 * @param name - the sub-attribute's name.
 * @returns the definition, or `undefined`.
 */
export function findSubAttribute(
  attribute: ScimAttributeDefinition,
  name: string,
): ScimAttributeDefinition | undefined {
  return attribute.subAttributes?.find(sub => sub.name === name)
}

/**
 * The schema a resource type uses.
 * @param type - the resource type, `User` or `Group`.
 * @returns the schema, or `undefined` for an unknown type.
 */
export function schemaFor(type: string): ScimSchema | undefined {
  if (type === 'User') return USER_SCHEMA
  if (type === 'Group') return GROUP_SCHEMA
  return undefined
}
