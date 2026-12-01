// SPDX-License-Identifier: Apache-2.0
/**
 * Canonical JSON.
 *
 * A hash chain is only re-verifiable if the bytes that were hashed are
 * reproducible. `JSON.stringify` is not: two objects with the same members in
 * a different insertion order serialize differently. This module defines one
 * serialization and nothing else:
 *
 * - object members are sorted by UTF-16 code unit of the key;
 * - strings use `JSON.stringify`'s escaping, which is stable across engines;
 * - numbers use ECMAScript `Number::toString` (`JSON.stringify`), so they are
 *   deterministic within the language but must stay within safe-integer range
 *   where exactness across languages matters;
 * - `Date` values become their ISO-8601 string;
 * - `undefined`, functions, symbols, bigints, and non-finite numbers are
 *   **rejected** rather than silently dropped — an audit payload that loses a
 *   field between the writer and the verifier is a chain that lies.
 *
 * The serialization is the wire contract: a Python or Go verifier can
 * reproduce it with a sorted-key JSON encoder and the same escaping rules.
 */

import { createHash } from 'node:crypto'

/** Raised when a value cannot be serialized deterministically. */
export class CanonicalJsonError extends TypeError {
  constructor(message: string) {
    super(message)
    this.name = 'CanonicalJsonError'
  }
}

/**
 * Serialize a value deterministically.
 * @param value - the value; JSON-compatible except for the rejections above.
 * @returns the canonical JSON text.
 * @throws CanonicalJsonError - when the value cannot be represented exactly.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set(), '$')
}

/**
 * The canonical UTF-8 bytes of a value.
 * @param value - the value.
 * @returns the bytes.
 */
export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJson(value))
}

/**
 * SHA-256 of the canonical JSON, as lowercase hex.
 * @param value - the value.
 * @returns 64 hex characters.
 */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

/**
 * SHA-256 of a string or byte sequence, as lowercase hex.
 * @param input - UTF-8 text or bytes.
 * @returns 64 hex characters.
 */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

/** Serialize one value, carrying the recursion stack and the current path. */
function serialize(value: unknown, stack: Set<object>, at: string): string {
  if (value === null) return 'null'

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(`${at}: ${String(value)} has no canonical JSON form`)
      }
      return JSON.stringify(value)
    case 'object':
      break
    default:
      throw new CanonicalJsonError(`${at}: ${typeof value} has no canonical JSON form`)
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CanonicalJsonError(`${at}: an invalid Date has no canonical JSON form`)
    }
    return JSON.stringify(value.toISOString())
  }

  if (stack.has(value)) {
    throw new CanonicalJsonError(`${at}: cyclic reference`)
  }
  stack.add(value)
  try {
    if (Array.isArray(value)) {
      const parts = value.map((child, index) => serialize(child, stack, `${at}[${index}]`))
      return `[${parts.join(',')}]`
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CanonicalJsonError(`${at}: only plain objects and arrays have a canonical JSON form`)
    }
    const record = value as Record<string, unknown>
    const parts: string[] = []
    for (const key of Object.keys(record).sort()) {
      const child = record[key]
      if (child === undefined) {
        throw new CanonicalJsonError(`${at}.${key}: undefined has no canonical JSON form`)
      }
      parts.push(`${JSON.stringify(key)}:${serialize(child, stack, `${at}.${key}`)}`)
    }
    return `{${parts.join(',')}}`
  } finally {
    stack.delete(value)
  }
}
