import { describe, expect, it } from 'vitest'
import {
  GROUP_SCHEMA,
  SCIM_PATCH_OP_SCHEMA,
  ScimDirectory,
  ScimPatchError,
  USER_SCHEMA,
  applyDirectory,
  applyPatch,
  isReservedName,
  parsePatchPath,
  validatePatchDocument,
} from '@aifudogs/gateway-identity'
import type { FederatedClaims, ScimPatchOperation } from '@aifudogs/gateway-identity'

/** Build a PatchOp document. */
function patch(operations: readonly unknown[]): unknown {
  return { schemas: [SCIM_PATCH_OP_SCHEMA], Operations: operations }
}

/** The operations of a PatchOp document. */
function operations(...entries: ScimPatchOperation[]): ScimPatchOperation[] {
  return entries
}

describe('the SCIM PATCH path resolver', () => {
  it('refuses a prototype-pollution path', () => {
    for (const path of ['__proto__', 'constructor.prototype', 'name.__proto__', 'toString', 'valueOf']) {
      expect(() => parsePatchPath(path, USER_SCHEMA)).toThrow(ScimPatchError)
    }
  })

  it('refuses a path naming an attribute the schema does not declare', () => {
    expect(() => parsePatchPath('unknownAttribute', USER_SCHEMA)).toThrow(/does not declare/)
  })

  it('refuses a path naming a read-only attribute', () => {
    for (const path of ['id', 'meta', 'meta.created', 'schemas']) {
      expect(() => parsePatchPath(path, USER_SCHEMA)).toThrow(ScimPatchError)
    }
  })

  it('refuses a path that skips a segment', () => {
    expect(() => parsePatchPath('', USER_SCHEMA)).toThrow(ScimPatchError)
    expect(() => parsePatchPath('name..familyName', USER_SCHEMA)).toThrow(ScimPatchError)
  })

  it('resolves a declared attribute', () => {
    const segments = parsePatchPath('name.familyName', USER_SCHEMA)
    expect(segments).toHaveLength(2)
    expect(segments[0]?.attribute.name).toBe('name')
    expect(segments[1]?.attribute.name).toBe('familyName')
  })

  it('resolves a value filter', () => {
    const segments = parsePatchPath('members[value eq "u-1"]', GROUP_SCHEMA)
    expect(segments[0]?.filter).toEqual({ attribute: 'value', value: 'u-1' })
  })

  it('refuses a filter attribute the schema does not declare', () => {
    expect(() => parsePatchPath('members[nickname eq "x"]', GROUP_SCHEMA)).toThrow(/does not declare/)
  })

  it('names the prototype surface', () => {
    expect(isReservedName('__proto__')).toBe(true)
    expect(isReservedName('CONSTRUCTOR')).toBe(true)
    expect(isReservedName('displayName')).toBe(false)
  })
})

describe('the SCIM PATCH document', () => {
  it('refuses a body that is not a PatchOp', () => {
    expect(() => validatePatchDocument({})).toThrow(/PatchOp schema/)
    expect(() => validatePatchDocument({ schemas: ['urn:other'] })).toThrow(/PatchOp schema/)
  })

  it('refuses an unsupported operation', () => {
    expect(() => validatePatchDocument(patch([{ op: 'move', path: 'a' }]))).toThrow(/not supported/)
  })

  it('refuses a remove without a path', () => {
    expect(() => validatePatchDocument(patch([{ op: 'remove' }]))).toThrow(/needs a path/)
  })

  it('lower-cases the operation name', () => {
    const parsed = validatePatchDocument(patch([{ op: 'Replace', path: 'displayName', value: 'x' }]))
    expect(parsed[0]?.op).toBe('replace')
  })

  it('refuses a prototype-pollution path before touching the resource', () => {
    const resource = { userName: 'alice' }
    expect(() => validatePatchDocument(patch([{ op: 'add', path: '__proto__.polluted', value: true }])))
      .toThrow(ScimPatchError)
    expect(() => applyPatch(resource, operations({ op: 'add', path: '__proto__.polluted', value: true }), USER_SCHEMA))
      .toThrow(ScimPatchError)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('SCIM PATCH application', () => {
  it('replaces a scalar attribute', () => {
    const resource = { userName: 'alice', displayName: 'Alice' }
    const patched = applyPatch(resource, operations({ op: 'replace', path: 'displayName', value: 'Alice A' }), USER_SCHEMA)
    expect(patched.displayName).toBe('Alice A')
    expect(resource.displayName).toBe('Alice')
  })

  it('adds a sub-attribute', () => {
    const resource = { userName: 'alice', name: { givenName: 'Alice' } }
    const patched = applyPatch(resource, operations({ op: 'add', path: 'name.familyName', value: 'A' }), USER_SCHEMA)
    expect(patched.name).toEqual({ givenName: 'Alice', familyName: 'A' })
  })

  it('appends to a multi-valued attribute', () => {
    const resource = { userName: 'alice', emails: [{ value: 'a@example.com' }] }
    const patched = applyPatch(resource, operations({ op: 'add', path: 'emails', value: { value: 'b@example.com' } }), USER_SCHEMA)
    expect(patched.emails).toHaveLength(2)
  })

  it('removes a multi-valued member by filter', () => {
    const resource = { displayName: 'team', members: [{ value: 'u-1' }, { value: 'u-2' }] }
    const patched = applyPatch(resource, operations({ op: 'remove', path: 'members[value eq "u-1"]' }), GROUP_SCHEMA)
    expect(patched.members).toEqual([{ value: 'u-2' }])
  })

  it('removes only the named member for the Entra shape', () => {
    // Entra sends `{ op: 'Remove', path: 'members', value: [{ value: 's-foo' }] }`,
    // which read literally removes every member.
    const resource = {
      displayName: 'team',
      members: [{ value: 'u-1' }, { value: 'u-2' }],
    }
    const patched = applyPatch(
      resource,
      operations({ op: 'remove', path: 'members', value: [{ value: 'u-1' }] }),
      GROUP_SCHEMA,
    )
    expect(patched.members).toEqual([{ value: 'u-2' }])
  })

  it('sets an attribute a replace names but the resource does not carry', () => {
    // Every major IdP sends `replace` for attributes that may be absent.
    const resource = { userName: 'alice' }
    const patched = applyPatch(resource, operations({ op: 'replace', path: 'displayName', value: 'x' }), USER_SCHEMA)
    expect(patched.displayName).toBe('x')
  })

  it('refuses a replace whose filtered target matches nothing', () => {
    const resource = { displayName: 'team', members: [{ value: 'u-1' }] }
    expect(() => applyPatch(resource, operations({ op: 'replace', path: 'members[value eq "u-9"]', value: { value: 'u-9' } }), GROUP_SCHEMA))
      .toThrow(/matches/)
  })

  it('refuses to remove an attribute that is not set', () => {
    const resource = { userName: 'alice' }
    expect(() => applyPatch(resource, operations({ op: 'remove', path: 'displayName' }), USER_SCHEMA))
      .toThrow(/not set/)
  })

  it('refuses a path-less operation carrying an undeclared attribute', () => {
    const resource = { userName: 'alice' }
    expect(() => applyPatch(resource, operations({ op: 'add', value: { unknown: 1 } }), USER_SCHEMA))
      .toThrow(/does not declare/)
  })

  it('refuses a path-less operation carrying a read-only attribute', () => {
    const resource = { userName: 'alice' }
    expect(() => applyPatch(resource, operations({ op: 'replace', value: { id: 'x' } }), USER_SCHEMA))
      .toThrow(/read-only/)
  })

  it('leaves the resource untouched when one operation fails', () => {
    const resource = { userName: 'alice', displayName: 'Alice' }
    expect(() => applyPatch(resource, operations(
      { op: 'replace', path: 'displayName', value: 'Changed' },
      { op: 'replace', path: 'id', value: 'x' },
    ), USER_SCHEMA)).toThrow(ScimPatchError)
    expect(resource.displayName).toBe('Alice')
  })
})

describe('the SCIM directory', () => {
  const directory = new ScimDirectory({
    id: (() => {
      let counter = 0
      return () => `id-${++counter}`
    })(),
    now: () => new Date('2026-06-01T00:00:00.000Z'),
  })

  it('creates a user and finds it by name', () => {
    const user = directory.createUser({ userName: 'alice', org: 'acme' })
    expect(user.id).toBe('id-1')
    expect(directory.findUserByName('alice')?.id).toBe('id-1')
  })

  it('refuses a duplicate user name', () => {
    expect(() => directory.createUser({ userName: 'alice', org: 'acme' })).toThrow(/already exists/)
  })

  it('lists users with a filter', () => {
    expect(directory.listUsers('userName eq "alice"')).toHaveLength(1)
    expect(directory.listUsers('userName eq "bob"')).toHaveLength(0)
  })

  it('matches nothing for a filter it cannot evaluate', () => {
    expect(directory.listUsers('emails.value co "example"')).toHaveLength(0)
  })

  it('resolves a user onto the chain', () => {
    const user = directory.createUser({ userName: 'bob', org: 'acme', department: 'eng' })
    const chain = directory.chainOf(user)
    expect(chain?.orgId).toBe('acme')
    expect(chain?.departmentId).toBe('eng')
    expect(chain?.principalType).toBe('user')
  })

  it('resolves nothing for a user with no organization', () => {
    const user = directory.createUser({ userName: 'carol' })
    expect(directory.chainOf(user)).toBeUndefined()
  })

  it('inherits the group scope when the user carries none', () => {
    const group = directory.createGroup({ displayName: 'platform', org: 'acme', department: 'eng' })
    const user = directory.createUser({ userName: 'dave', groups: [{ value: group.id }] })
    const chain = directory.chainOf(user)
    expect(chain?.orgId).toBe('acme')
    expect(chain?.departmentId).toBe('eng')
  })

  it('keeps the user scope when both the user and a group carry one', () => {
    const group = directory.createGroup({ displayName: 'platform', org: 'acme', department: 'eng' })
    const user = directory.createUser({ userName: 'erin', org: 'acme', department: 'sales', groups: [{ value: group.id }] })
    expect(directory.chainOf(user)?.departmentId).toBe('sales')
  })

  it('skips a group that does not resolve', () => {
    const user = directory.createUser({ userName: 'frank', org: 'acme', groups: [{ value: 'missing' }] })
    const chain = directory.chainOf(user)
    expect(chain?.orgId).toBe('acme')
    expect(chain?.departmentId).toBeUndefined()
  })

  it('patches a user', () => {
    const user = directory.createUser({ userName: 'gina', org: 'acme' })
    const patched = directory.patchUser(user.id, patch([{ op: 'replace', path: 'displayName', value: 'Gina' }]))
    expect(patched.displayName).toBe('Gina')
  })
})

describe('the SCIM offboarding tombstone', () => {
  /** Claims an IdP would prove for a principal. */
  const claims = (principalId: string): FederatedClaims => ({
    principalId,
    principalType: 'user',
    orgId: 'acme',
    roles: [],
  })

  it('denies a deleted provisioned user instead of falling back to the IdP', () => {
    const directory = new ScimDirectory()
    const user = directory.createUser({ userName: 'ada@acme.test', org: 'acme', active: true })
    expect(applyDirectory(claims('ada@acme.test'), directory)).toBeDefined()
    expect(directory.deleteUser(user.id)).toBe(true)
    expect(applyDirectory(claims('ada@acme.test'), directory)).toBeUndefined()
  })

  it('matches a tombstone by the external id as well as the login name', () => {
    const directory = new ScimDirectory()
    const user = directory.createUser({ userName: 'ada@acme.test', externalId: 'ext-ada', org: 'acme' })
    directory.deleteUser(user.id)
    expect(applyDirectory(claims('ext-ada'), directory)).toBeUndefined()
  })

  it('carries the tombstone through the snapshot and clears it on re-provision', () => {
    const directory = new ScimDirectory()
    const user = directory.createUser({ userName: 'ada@acme.test', org: 'acme' })
    directory.deleteUser(user.id)

    const restored = new ScimDirectory()
    restored.restore(directory.snapshot())
    expect(applyDirectory(claims('ada@acme.test'), restored)).toBeUndefined()

    restored.createUser({ userName: 'ada@acme.test', org: 'acme', active: true })
    expect(applyDirectory(claims('ada@acme.test'), restored)).toBeDefined()
  })

  it('does not tombstone a principal the directory never provisioned', () => {
    const directory = new ScimDirectory()
    // The "unknown principal keeps the IdP mapping" rule is unchanged.
    expect(applyDirectory(claims('grace@acme.test'), directory)).toBeDefined()
  })
})
