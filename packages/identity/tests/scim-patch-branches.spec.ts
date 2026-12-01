// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  GROUP_SCHEMA,
  SCIM_PATCH_OP_SCHEMA,
  USER_SCHEMA,
  applyPatch,
  parsePatchPath,
  validatePatchDocument,
} from '@aifudogs/gateway-identity'
import type { ScimSchema } from '@aifudogs/gateway-identity'

/**
 * The PATCH boundary's remaining shapes: the path grammar's malformed edges,
 * the document's optional keys, and every write/remove/validate branch that a
 * real IdP can reach. The fuzz suite proves the prototype surface stays shut;
 * this suite proves the *ordinary* branches behave — a filtered write targets
 * one member, a path-less add merges a list, and a schema's read-only
 * attribute is refused even when it is not one of the fixed `id`/`meta`
 * names.
 */

/** Build a PatchOp document. */
function patchBody(operations: readonly unknown[]): unknown {
  return { schemas: [SCIM_PATCH_OP_SCHEMA], Operations: operations }
}

/** A schema with the shapes the fixed User schema does not carry. */
const TEST_SCHEMA: ScimSchema = {
  id: 'urn:test:scim:Patch',
  name: 'Patch',
  description: 'the branch fixture',
  attributes: [
    { name: 'id', type: 'string', multiValued: false, required: false, caseExact: true, mutability: 'readOnly', returned: 'default' },
    { name: 'locked', type: 'string', multiValued: false, required: false, caseExact: true, mutability: 'readOnly', returned: 'default' },
    { name: 'kind', type: 'string', multiValued: false, required: false, caseExact: true, mutability: 'readWrite', returned: 'default', canonicalValues: ['alpha', 'beta'] },
    { name: 'flag', type: 'boolean', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'note', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'tags', type: 'string', multiValued: true, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    { name: 'profile', type: 'complex', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', subAttributes: [
      { name: 'nick', type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default' },
    ] },
  ],
}

describe('the SCIM PATCH path grammar', () => {
  it('refuses a URI prefix that names no attribute', () => {
    expect(() => parsePatchPath('urn:', USER_SCHEMA)).toThrow(/names no attribute/)
  })

  it('resolves the attribute after a full schema URN', () => {
    // RFC 7644's `attrPath = [URI ":"] ATTRNAME` puts the
    // attribute after the *last* colon of the URI, not after the first.
    const segments = parsePatchPath('urn:ietf:params:scim:schemas:core:2.0:User:displayName', USER_SCHEMA)
    expect(segments.map(segment => segment.attribute.name)).toEqual(['displayName'])
  })

  it('resolves a URN path that carries a bracketed filter', () => {
    const segments = parsePatchPath(
      'urn:ietf:params:scim:schemas:core:2.0:User:emails[type eq "work"].value',
      USER_SCHEMA,
    )
    expect(segments.map(segment => segment.attribute.name)).toEqual(['emails', 'value'])
    expect(segments[0]!.filter).toEqual({ attribute: 'type', value: 'work' })
    expect(segments[1]!.isSubAttribute).toBe(true)
  })

  it('does not split on a colon inside a quoted filter value', () => {
    const segments = parsePatchPath('emails[value eq "a:b"].value', USER_SCHEMA)
    expect(segments.map(segment => segment.attribute.name)).toEqual(['emails', 'value'])
  })

  it('resolves a bare attribute with no URN', () => {
    expect(parsePatchPath('displayName', USER_SCHEMA).map(segment => segment.attribute.name))
      .toEqual(['displayName'])
    expect(parsePatchPath('emails[type eq "work"].value', USER_SCHEMA).map(segment => segment.attribute.name))
      .toEqual(['emails', 'value'])
  })

  it('refuses a segment that is only a filter', () => {
    expect(() => parsePatchPath('[value eq "x"]', GROUP_SCHEMA)).toThrow(/empty segment/)
  })

  it('refuses an unclosed filter', () => {
    expect(() => parsePatchPath('members[value eq "x"', GROUP_SCHEMA)).toThrow(/not closed/)
  })

  it('refuses a filter on an attribute with no sub-attributes', () => {
    expect(() => parsePatchPath('displayName[value eq "x"]', GROUP_SCHEMA))
      .toThrow(/does not declare the filter attribute/)
  })
})

describe('the SCIM PATCH document shape', () => {
  it('refuses a body that is not an object', () => {
    expect(() => validatePatchDocument(null)).toThrow(/not an object/)
    expect(() => validatePatchDocument([])).toThrow(/not an object/)
    expect(() => validatePatchDocument('patch')).toThrow(/not an object/)
  })

  it('refuses a document with no Operations array', () => {
    expect(() => validatePatchDocument({ schemas: [SCIM_PATCH_OP_SCHEMA] }))
      .toThrow(/no Operations array/)
  })

  it('accepts the lower-case operations key', () => {
    const parsed = validatePatchDocument({
      schemas: [SCIM_PATCH_OP_SCHEMA],
      operations: [{ op: 'Add', path: 'displayName', value: 'Tester' }],
    })
    expect(parsed).toEqual([{ op: 'add', path: 'displayName', value: 'Tester' }])
  })

  it('refuses an operation that is not an object', () => {
    expect(() => validatePatchDocument(patchBody([null]))).toThrow(/not an object/)
    expect(() => validatePatchDocument(patchBody([['add']]))).toThrow(/not an object/)
  })

  it('refuses a non-string operation name', () => {
    expect(() => validatePatchDocument(patchBody([{ op: 42, path: 'displayName' }])))
      .toThrow(/not supported/)
  })

  it('refuses a remove whose path is empty', () => {
    expect(() => validatePatchDocument(patchBody([{ op: 'remove', path: '' }])))
      .toThrow(/needs a path/)
  })

  it('omits the path and value keys an operation does not carry', () => {
    const [remove, add] = validatePatchDocument(patchBody([
      { op: 'remove', path: 'displayName' },
      { op: 'add', value: {} },
    ]))
    expect('value' in remove!).toBe(false)
    expect('path' in add!).toBe(false)
  })
})

describe('SCIM PATCH writes', () => {
  it('refuses an add or replace that carries no value', () => {
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'add', path: 'displayName' }], USER_SCHEMA))
      .toThrow(/carries no value/)
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'replace', path: 'displayName' }], USER_SCHEMA))
      .toThrow(/carries no value/)
  })

  it('refuses a path whose parent does not hold an object', () => {
    expect(() => applyPatch({ userName: 'alice', name: 'Alice' }, [{ op: 'add', path: 'name.familyName', value: 'A' }], USER_SCHEMA))
      .toThrow(/does not hold a value/)
    expect(() => applyPatch({ userName: 'alice', name: [] }, [{ op: 'add', path: 'name.familyName', value: 'A' }], USER_SCHEMA))
      .toThrow(/does not hold a value/)
  })

  it('refuses a filtered write when the attribute is not a list', () => {
    expect(() => applyPatch(
      { displayName: 'team' },
      [{ op: 'replace', path: 'members[value eq "u-1"]', value: { value: 'u-9' } }],
      GROUP_SCHEMA,
    )).toThrow(/not a multi-valued attribute/)
  })

  it('replaces the member a filter names', () => {
    const patched = applyPatch(
      { displayName: 'team', members: [{ value: 'u-1' }, { value: 'u-2' }] },
      [{ op: 'replace', path: 'members[value eq "u-1"]', value: { value: 'u-9' } }],
      GROUP_SCHEMA,
    )
    expect(patched.members).toEqual([{ value: 'u-9' }, { value: 'u-2' }])
  })

  it('appends every value an add carries and creates a list when absent', () => {
    const existing = applyPatch(
      { userName: 'alice', emails: [{ value: 'a@example.com' }] },
      [{ op: 'add', path: 'emails', value: [{ value: 'b@example.com' }, { value: 'c@example.com' }] }],
      USER_SCHEMA,
    )
    expect(existing.emails).toEqual([
      { value: 'a@example.com' },
      { value: 'b@example.com' },
      { value: 'c@example.com' },
    ])
    const created = applyPatch(
      { userName: 'alice' },
      [{ op: 'add', path: 'emails', value: [{ value: 'b@example.com' }] }],
      USER_SCHEMA,
    )
    expect(created.emails).toEqual([{ value: 'b@example.com' }])
  })

  it('refuses a write to a read-only attribute the schema declares', () => {
    // `locked` is not one of the fixed `id`/`meta`/`schemas` names: the
    // refusal comes from the schema's mutability, not the reserved list.
    expect(() => applyPatch({ id: 'x' }, [{ op: 'replace', path: 'locked', value: 'open' }], TEST_SCHEMA))
      .toThrow(/read-only/)
  })
})

describe('SCIM PATCH removals', () => {
  it('refuses a removal from a multi-valued attribute that is not a list', () => {
    expect(() => applyPatch({ displayName: 'team', members: 'u-1' }, [{ op: 'remove', path: 'members' }], GROUP_SCHEMA))
      .toThrow(/not a multi-valued attribute/)
  })

  it('refuses a filtered removal that matches nothing', () => {
    expect(() => applyPatch(
      { displayName: 'team', members: [{ value: 'u-1' }] },
      [{ op: 'remove', path: 'members[value eq "u-9"]' }],
      GROUP_SCHEMA,
    )).toThrow(/matches the removal/)
  })

  it('removes a member named by a plain reference string', () => {
    const patched = applyPatch(
      { displayName: 'team', members: [{ value: 'u-1' }, { value: 'u-2' }] },
      [{ op: 'remove', path: 'members', value: 'u-1' }],
      GROUP_SCHEMA,
    )
    expect(patched.members).toEqual([{ value: 'u-2' }])
  })

  it('refuses a removal whose references match no member', () => {
    const members = [{ value: 'u-1' }, { value: 'u-2' }]
    expect(() => applyPatch(
      { displayName: 'team', members },
      [{ op: 'remove', path: 'members', value: [{ value: 'u-9' }] }],
      GROUP_SCHEMA,
    )).toThrow(/matches the removal/)
    // A value that is neither a string nor a list of references names nothing.
    expect(() => applyPatch(
      { displayName: 'team', members },
      [{ op: 'remove', path: 'members', value: 42 }],
      GROUP_SCHEMA,
    )).toThrow(/matches the removal/)
  })

  it('skips entries a filter cannot inspect', () => {
    const patched = applyPatch(
      { displayName: 'team', members: ['u-1', 5] },
      [{ op: 'remove', path: 'members[value eq "u-1"]' }],
      GROUP_SCHEMA,
    )
    expect(patched.members).toEqual([5])
  })

  it('removes a sub-attribute and keeps its siblings', () => {
    const patched = applyPatch(
      { userName: 'alice', name: { givenName: 'Alice', familyName: 'A' } },
      [{ op: 'remove', path: 'name.familyName' }],
      USER_SCHEMA,
    )
    expect(patched.name).toEqual({ givenName: 'Alice' })
  })

  it('refuses to remove a required attribute', () => {
    expect(() => applyPatch({ displayName: 'team' }, [{ op: 'remove', path: 'displayName' }], GROUP_SCHEMA))
      .toThrow(/is required/)
  })

  it('removes an optional scalar attribute', () => {
    const patched = applyPatch(
      { userName: 'alice', displayName: 'Alice' },
      [{ op: 'remove', path: 'displayName' }],
      USER_SCHEMA,
    )
    expect('displayName' in patched).toBe(false)
  })
})

describe('SCIM PATCH value validation', () => {
  it('refuses a boolean attribute given a non-boolean', () => {
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'replace', path: 'active', value: 'yes' }], USER_SCHEMA))
      .toThrow(/is a boolean/)
    expect(applyPatch({ userName: 'alice' }, [{ op: 'replace', path: 'active', value: true }], USER_SCHEMA).active)
      .toBe(true)
  })

  it('refuses a string attribute given a non-string', () => {
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'replace', path: 'displayName', value: 42 }], USER_SCHEMA))
      .toThrow(/is a string/)
  })

  it('refuses a complex attribute given a scalar', () => {
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'replace', path: 'name', value: 'Alice' }], USER_SCHEMA))
      .toThrow(/is a complex value/)
  })

  it('refuses a canonical value outside the declared set', () => {
    expect(() => applyPatch({ id: 'x' }, [{ op: 'replace', path: 'kind', value: 'gamma' }], TEST_SCHEMA))
      .toThrow(/does not accept/)
    expect(applyPatch({ id: 'x' }, [{ op: 'replace', path: 'kind', value: 'alpha' }], TEST_SCHEMA).kind)
      .toBe('alpha')
  })

  it('refuses a complex value naming a reserved or undeclared sub-attribute', () => {
    expect(() => applyPatch(
      { id: 'x' },
      [{ op: 'replace', path: 'profile', value: JSON.parse('{"__proto__":"x"}') }],
      TEST_SCHEMA,
    )).toThrow(/reserved attribute/)
    expect(() => applyPatch(
      { id: 'x' },
      [{ op: 'replace', path: 'profile', value: { nick: 'n', nope: 'x' } }],
      TEST_SCHEMA,
    )).toThrow(/no sub-attribute/)
    expect(applyPatch({ id: 'x' }, [{ op: 'replace', path: 'profile', value: { nick: 'n' } }], TEST_SCHEMA).profile)
      .toEqual({ nick: 'n' })
  })
})

describe('path-less SCIM PATCH operations', () => {
  it('refuses a path-less operation whose value is not an object', () => {
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'add', value: 'displayName' }], USER_SCHEMA))
      .toThrow(/needs an object value/)
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'add', value: null }], USER_SCHEMA))
      .toThrow(/needs an object value/)
  })

  it('refuses a path-less value naming a reserved attribute', () => {
    expect(() => applyPatch(
      { userName: 'alice' },
      [{ op: 'add', value: JSON.parse('{"__proto__":1}') }],
      USER_SCHEMA,
    )).toThrow(/reserved attribute/)
  })

  it('refuses a path-less replace of an attribute the resource does not carry', () => {
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'replace', value: { displayName: 'x' } }], USER_SCHEMA))
      .toThrow(/is not set/)
    const patched = applyPatch(
      { userName: 'alice', displayName: 'Alice' },
      [{ op: 'replace', value: { displayName: 'Alicia' } }],
      USER_SCHEMA,
    )
    expect(patched.displayName).toBe('Alicia')
  })

  it('merges a multi-valued attribute a path-less add names', () => {
    const merged = applyPatch(
      { userName: 'alice', emails: [{ value: 'a@example.com' }] },
      [{ op: 'add', value: { emails: { value: 'b@example.com' } } }],
      USER_SCHEMA,
    )
    expect(merged.emails).toEqual([{ value: 'a@example.com' }, { value: 'b@example.com' }])
    const created = applyPatch(
      { userName: 'alice' },
      [{ op: 'add', value: { emails: [{ value: 'b@example.com' }, { value: 'c@example.com' }] } }],
      USER_SCHEMA,
    )
    expect(created.emails).toHaveLength(2)
  })

  it('validates a scalar a path-less add names', () => {
    expect(applyPatch({ userName: 'alice' }, [{ op: 'add', value: { displayName: 'Alice' } }], USER_SCHEMA).displayName)
      .toBe('Alice')
    expect(() => applyPatch({ userName: 'alice' }, [{ op: 'add', value: { active: 'yes' } }], USER_SCHEMA))
      .toThrow(/is a boolean/)
  })
})
