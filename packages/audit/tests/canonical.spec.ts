// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  CanonicalJsonError,
  canonicalBytes,
  canonicalHash,
  canonicalJson,
  sha256Hex,
} from '@aifudogs/gateway-audit'

/** Two equal events always hash identically; a changed value does not. */

describe('canonical JSON', () => {
  it('renders sorted keys recursively', () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":1}')
  })

  it('gives two insertion orders the same hash', () => {
    expect(canonicalHash({ b: 2, a: 1 })).toBe(canonicalHash({ a: 1, b: 2 }))
    expect(canonicalHash({ outer: { z: 1, a: 2 } })).toBe(canonicalHash({ outer: { a: 2, z: 1 } }))
  })

  it('changes the hash when a value changes', () => {
    expect(canonicalHash({ a: 1 })).not.toBe(canonicalHash({ a: 2 }))
    expect(canonicalHash({ a: '1' })).not.toBe(canonicalHash({ a: 1 }))
  })

  it('keeps array order significant', () => {
    expect(canonicalJson([1, 2, 3])).toBe('[1,2,3]')
    expect(canonicalHash([1, 2])).not.toBe(canonicalHash([2, 1]))
  })

  it('encodes strings with JSON escaping, including control characters', () => {
    expect(canonicalJson({ s: 'a\u0000b\n"c"' })).toBe('{"s":"a\\u0000b\\n\\"c\\""}')
    expect(canonicalJson({ s: '中文' })).toBe('{"s":"中文"}')
  })

  it('serializes Date as ISO-8601', () => {
    expect(canonicalJson({ at: new Date('2026-11-11T00:00:00.000Z') })).toBe('{"at":"2026-11-11T00:00:00.000Z"}')
  })

  it('produces UTF-8 bytes that hash to the canonical hash', () => {
    const value = { b: [1, 'two'], a: { c: true } }
    expect(sha256Hex(canonicalBytes(value))).toBe(canonicalHash(value))
    expect(canonicalHash(value)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects values that have no exact representation', () => {
    expect(() => canonicalJson({ a: undefined })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ a: 1n })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ a: () => 1 })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ at: new Date('not a date') })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ a: new Map([['k', 1]]) })).toThrow(CanonicalJsonError)
    expect(() => canonicalJson({ a: Buffer.from('x') })).toThrow(CanonicalJsonError)
  })

  it('rejects a cycle instead of overflowing the stack', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(() => canonicalJson(cycle)).toThrow(/cyclic reference/)
  })

  it('allows the same object twice when it is not a cycle', () => {
    const shared = { a: 1 }
    expect(canonicalJson({ first: shared, second: shared })).toBe('{"first":{"a":1},"second":{"a":1}}')
  })
})
