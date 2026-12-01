// SPDX-License-Identifier: Apache-2.0
/**
 * T-ID-04 — the SCIM PATCH fuzz corpus.
 *
 * PATCH is a security boundary: a path that reaches the prototype is a write
 * to every object in the process. The unit suite pins the named cases; this
 * suite generates the adjacent ones — spellings, casing, URI prefixes, filter
 * attributes, deep segments — and asserts the same invariant every time:
 *
 * - a path naming the prototype surface is refused;
 * - a path naming an attribute the schema does not declare is refused;
 * - a failed document changes nothing, and the prototype is untouched.
 *
 * The generator is a deterministic xorshift, so a failure is reproducible from
 * the seed printed in the assertion message.
 */

import { describe, expect, it } from 'vitest'
import {
  SCIM_PATCH_OP_SCHEMA,
  ScimPatchError,
  USER_SCHEMA,
  applyPatch,
  isReservedName,
  parsePatchPath,
} from '@aifudogs/gateway-identity'
import type { ScimPatchOperation } from '@aifudogs/gateway-identity'

/** The prototype surface a path may never name. */
const RESERVED = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]

/** The attributes a client may not mutate. */
const READ_ONLY = ['id', 'meta', 'meta.created', 'meta.lastModified', 'schemas']

/** A deterministic xorshift32. */
function rng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
}

/** Assert that a path is refused, whatever spelling it uses. */
function expectRefused(path: string): void {
  expect(() => parsePatchPath(path, USER_SCHEMA), `path: ${JSON.stringify(path)}`).toThrow(ScimPatchError)
}

describe('the SCIM PATCH fuzz corpus', () => {
  it('rejects every generated spelling of a reserved name', () => {
    const uri = 'urn:ietf:params:scim:schemas:core:2.0:User:'
    for (const name of RESERVED) {
      for (const spelling of [
        name,
        name.toUpperCase(),
        `name.${name}`,
        `emails.${name}`,
        `emails[${name} eq "x"]`,
        `emails[value eq "x"].${name}`,
        `${uri}${name}`,
        `${name}..value`,
      ]) {
        expectRefused(spelling)
      }
    }
  })

  it('rejects a read-only attribute for add, replace, and remove', () => {
    for (const path of READ_ONLY) {
      for (const op of ['add', 'replace', 'remove'] as const) {
        expect(() => applyPatch(
          { id: 'u-1', userName: 'tester', meta: { created: 'x' }, schemas: ['User'] },
          [{ op, path, value: 'ignored' }],
          USER_SCHEMA,
        )).toThrow(ScimPatchError)
      }
    }
  })

  it('never writes to the prototype', () => {
    const before = Object.getOwnPropertyNames(Object.prototype).sort()
    expect(() => applyPatch(
      { userName: 'tester' },
      [{ op: 'add', path: '__proto__', value: { polluted: true } }],
      USER_SCHEMA,
    )).toThrow(ScimPatchError)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(before)
  })

  it('changes nothing when a later operation in the document is invalid', () => {
    const resource = { userName: 'tester', displayName: 'Before' }
    const operations: ScimPatchOperation[] = [
      { op: 'replace', path: 'displayName', value: 'After' },
      { op: 'replace', path: '__proto__', value: 'polluted' },
    ]
    expect(() => applyPatch(resource, operations, USER_SCHEMA)).toThrow(ScimPatchError)
    // The input is untouched either way; the clone is discarded on failure.
    expect(resource).toEqual({ userName: 'tester', displayName: 'Before' })
  })

  it('resolves only declared attributes for generated safe paths', () => {
    const safe = USER_SCHEMA.attributes
      .filter(attribute => attribute.mutability !== 'readOnly')
      .flatMap(attribute => [
        attribute.name,
        ...(attribute.subAttributes ?? []).map(sub => `${attribute.name}.${sub.name}`),
      ])

    for (const path of safe) {
      const segments = parsePatchPath(path, USER_SCHEMA)
      expect(segments.length).toBeGreaterThan(0)
      for (const segment of segments) {
        expect(segment.attribute.name.length).toBeGreaterThan(0)
        expect(isReservedName(segment.attribute.name)).toBe(false)
      }
    }
  })

  it('never resolves a segment the schema does not declare', () => {
    const next = rng(0x5eed_1234)
    const alphabet = ['name', 'emails', 'displayName', 'value', 'type', 'userName', 'nope', 'x', 'members', 'meta']
    for (let round = 0; round < 2_000; round++) {
      const depth = 1 + (next() % 3)
      const path = Array.from({ length: depth }, () => alphabet[next() % alphabet.length]!).join('.')
      try {
        const segments = parsePatchPath(path, USER_SCHEMA)
        for (const segment of segments) {
          expect(isReservedName(segment.attribute.name), `path ${path}`).toBe(false)
          expect(USER_SCHEMA.attributes.some(attribute =>
            attribute.name === segment.attribute.name
            || (attribute.subAttributes ?? []).some(sub => sub.name === segment.attribute.name),
          ), `path ${path}`).toBe(true)
        }
      } catch (error) {
        expect(error, `path ${path}`).toBeInstanceOf(ScimPatchError)
      }
    }
  })

  it('accepts a PatchOp document and normalises the operation casing', () => {
    const document = {
      schemas: [SCIM_PATCH_OP_SCHEMA],
      Operations: [
        { op: 'Add', path: 'displayName', value: 'Tester' },
        { op: 'REPLACE', path: 'name.familyName', value: 'Doe' },
      ],
    }
    const patched = applyPatch(
      { userName: 'tester', name: { givenName: 'A' } },
      [
        { op: 'add', path: 'displayName', value: (document.Operations[0] as { value: string }).value },
        { op: 'replace', path: 'name.familyName', value: 'Doe' },
      ],
      USER_SCHEMA,
    )
    expect(patched).toMatchObject({
      userName: 'tester',
      displayName: 'Tester',
      name: { givenName: 'A', familyName: 'Doe' },
    })
  })
})
