// SPDX-License-Identifier: Apache-2.0
/**
 * The Bun additive spike: `canonicalJson` under Bun's own test runner.
 *
 * NO RUNNER COLLECTS THIS FILE. The Vitest include patterns match
 * `*.spec.ts` under `packages`, `scripts`, `tests/integration` and
 * `tests/perf`, and this file is `*.bun.test.ts` — so it is neither run by
 * `bun run test` nor by CI. It is a spike that records what Bun's runner
 * would say about the audit package's canonical JSON, and it is kept as a
 * written record rather than as a test.
 *
 * To run it deliberately:
 *
 *     bun test tests/bun/canonical-json.bun.test.ts
 *
 * The behaviour it asserts is covered for real by the Vitest suite in
 * `packages/audit/tests/`.
 */
import { describe, expect, it } from 'bun:test'
import { canonicalJson } from '@aifudogs/gateway-audit'

describe('canonicalJson (bun additive spike)', () => {
  it('does not change the serialized text when object member order changes', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }))
  })

  it('serializes a Date as its ISO-8601 string', () => {
    expect(canonicalJson({ at: new Date('2026-11-19T00:00:00.000Z') })).toBe(
      '{"at":"2026-11-19T00:00:00.000Z"}',
    )
  })

  it('sorts keys recursively in nested objects', () => {
    expect(canonicalJson({ outer: { z: 1, a: { d: 4, c: 3 } } })).toBe(
      '{"outer":{"a":{"c":3,"d":4},"z":1}}',
    )
  })
})
