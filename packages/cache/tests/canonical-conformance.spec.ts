// SPDX-License-Identifier: Apache-2.0
/**
 * Golden-vector conformance across the serializers.
 *
 * There are five canonical-JSON implementations in the workspace, with
 * deliberately different strictness. This programme does NOT merge them: the
 * registry and audit copies have recorded dependency-edge and strictness
 * reasons, and a shared low-level package is a cross-component decision.
 * This suite is the *record* of that accepted duplication — one corpus, five
 * serializers, byte equality where their semantics agree, and an explicit
 * pin of every place the strict audit serializer diverges.
 *
 * `cache/src/canonical.ts` remains the only request-hashing home. The corpus
 * here is the low-level serializer only; request identity stays in
 * `canonicalRequestText` / `cacheKey`.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { canonicalJson as cacheCanonicalJson } from '../src/canonical.ts'
import { canonicalJson as pluginCanonicalJson } from '../../plugin/src/bundle.ts'
import { canonicalJson as budgetCanonicalJson } from '../../budget/src/snapshot.ts'
import { CanonicalJsonError, canonicalJson as auditCanonicalJson } from '../../audit/src/canonical.ts'
import { registryBundlePayload } from '../../registry/src/bundle.ts'
// The standalone verifiers are accepted copies, not shared code. Their
// pure helpers are ESM-named-exported and imported here to pin their bytes.
import {
  canonicalJson as chainCanonicalJson,
  checkpointPayload as chainCheckpointPayload,
  sha256Hex as chainSha256Hex,
  signingPayload as chainSigningPayload,
} from '../../../scripts/verify-audit-chain.mjs'
import { signingPayload as packSigningPayload } from '../../../scripts/verify-audit-pack.mjs'
import {
  candidatesDigest as replayCandidatesDigest,
  canonicalJson as replayCanonicalJson,
  sha256Hex as replaySha256Hex,
} from '../../../scripts/replay-route-evidence.mjs'

/**
 * The registry serializer is private (its dependency-edge reason is recorded
 * in `registry/src/bundle.ts`). Its public payload is the canonical JSON of a
 * fixed envelope, so embedding the corpus as the sole `models` entry exposes
 * exactly the bytes that serializer produces for it.
 */
const REGISTRY_ENVELOPE = {
  alg: 'ed25519',
  format: 3,
  generation: 1,
  issuedAt: '2026-01-01T00:00:00.000Z',
  kid: 'test',
  providers: [],
  virtualModels: [],
}

/** The registry payload's canonical JSON for one corpus value in `models`. */
function registryPayloadFor(value: unknown): string {
  return registryBundlePayload({
    ...REGISTRY_ENVELOPE,
    models: [value],
  } as Parameters<typeof registryBundlePayload>[0])
}

/** The exact payload bytes expected when the corpus canonicalizes to `text`. */
function expectedRegistryPayload(text: string): string {
  return `{"alg":"ed25519","format":3,"generation":1,"issuedAt":"2026-01-01T00:00:00.000Z","kid":"test","models":[${text}],"providers":[],"virtualModels":[]}`
}

/** Cases where all five serializers promise the same bytes. */
const AGREE = [
  {
    name: 'flat object, keys out of insertion order',
    value: { z: 1, a: 'x', m: true, n: null },
    canonical: '{"a":"x","m":true,"n":null,"z":1}',
  },
  {
    name: 'nested objects sort keys while arrays keep their order',
    value: { list: [{ b: 2, a: 1 }, 'x', 3], nested: { y: { d: 4, c: 3 }, x: 0 } },
    canonical: '{"list":[{"a":1,"b":2},"x",3],"nested":{"x":0,"y":{"c":3,"d":4}}}',
  },
  {
    name: 'empty containers',
    value: { empty: {}, list: [] },
    canonical: '{"empty":{},"list":[]}',
  },
  {
    name: 'escaping and UTF-16 key sort order',
    value: { 'é': '☃', 'a"b': 'line\nbreak', '': 'empty' },
    canonical: '{"":"empty","a\\"b":"line\\nbreak","é":"☃"}',
  },
  {
    name: 'numbers inside the safe-integer range',
    value: { n: 1.5, neg: -0 },
    canonical: '{"n":1.5,"neg":0}',
  },
] as const

describe('golden vectors: byte equality across the five serializers', () => {
  it.each(AGREE)('$name', ({ value, canonical }) => {
    expect(cacheCanonicalJson(value)).toBe(canonical)
    expect(pluginCanonicalJson(value)).toBe(canonical)
    expect(budgetCanonicalJson(value)).toBe(canonical)
    expect(auditCanonicalJson(value)).toBe(canonical)
    expect(registryPayloadFor(value)).toBe(expectedRegistryPayload(canonical))
  })
})

describe('pinned divergences: the strict serializer refuses what the key serializers accept', () => {
  it('rejects non-finite numbers that the four relaxed serializers render as null', () => {
    const value = { n: Number.NaN }
    const relaxed = '{"n":null}'
    expect(cacheCanonicalJson(value)).toBe(relaxed)
    expect(pluginCanonicalJson(value)).toBe(relaxed)
    expect(budgetCanonicalJson(value)).toBe(relaxed)
    expect(registryPayloadFor(value)).toBe(expectedRegistryPayload(relaxed))
    expect(() => auditCanonicalJson(value)).toThrow(CanonicalJsonError)
    expect(() => auditCanonicalJson(value)).toThrow(/has no canonical JSON form/)
  })

  it('pins the three different treatments of an undefined member', () => {
    const value: Record<string, unknown> = { a: 1, b: undefined }
    // cache and registry drop it; plugin and budget leave an invalid token;
    // audit refuses the payload outright.
    expect(cacheCanonicalJson(value)).toBe('{"a":1}')
    expect(registryPayloadFor(value)).toBe(expectedRegistryPayload('{"a":1}'))
    expect(pluginCanonicalJson(value)).toBe('{"a":1,"b":undefined}')
    expect(budgetCanonicalJson(value)).toBe('{"a":1,"b":undefined}')
    expect(() => auditCanonicalJson(value)).toThrow(CanonicalJsonError)
    expect(() => auditCanonicalJson(value)).toThrow(/undefined has no canonical JSON form/)
  })

  it('pins the Date divergence: four render {}, audit renders ISO-8601', () => {
    const value = { at: new Date('2026-01-01T00:00:00.000Z') }
    expect(cacheCanonicalJson(value)).toBe('{"at":{}}')
    expect(pluginCanonicalJson(value)).toBe('{"at":{}}')
    expect(budgetCanonicalJson(value)).toBe('{"at":{}}')
    expect(registryPayloadFor(value)).toBe(expectedRegistryPayload('{"at":{}}'))
    expect(auditCanonicalJson(value)).toBe('{"at":"2026-01-01T00:00:00.000Z"}')
  })

  it('pins bigint: the relaxed serializers throw a TypeError, audit a CanonicalJsonError', () => {
    const value = { n: 1n }
    expect(() => cacheCanonicalJson(value)).toThrow(TypeError)
    expect(() => pluginCanonicalJson(value)).toThrow(TypeError)
    expect(() => budgetCanonicalJson(value)).toThrow(TypeError)
    expect(() => registryPayloadFor(value)).toThrow(TypeError)
    expect(() => auditCanonicalJson(value)).toThrow(CanonicalJsonError)
  })

  it('pins the non-plain-object divergence', () => {
    const value = { m: new Map([['a', 1]]) }
    expect(cacheCanonicalJson(value)).toBe('{"m":{}}')
    expect(pluginCanonicalJson(value)).toBe('{"m":{}}')
    expect(budgetCanonicalJson(value)).toBe('{"m":{}}')
    expect(registryPayloadFor(value)).toBe(expectedRegistryPayload('{"m":{}}'))
    expect(() => auditCanonicalJson(value)).toThrow(/only plain objects and arrays/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Standalone verifiers.
//
// These three .mjs CLIs import no gateway package: the gated copies stay
// deliberate, so an auditor can verify evidence without loading the producer's
// code. The vectors below pin their current bytes as ACCEPTED COPIES — they
// must never be "fixed" to import shared code. The golden vectors above are
// unchanged.
// ─────────────────────────────────────────────────────────────────────────────

describe('accepted copies: script-local canonical JSON', () => {
  it.each(AGREE)('chain + replay serializer match the corpus: $name', ({ value, canonical }) => {
    expect(chainCanonicalJson(value)).toBe(canonical)
    expect(replayCanonicalJson(value)).toBe(canonical)
  })

  it('preserves array order in both script copies (JSON family rule)', () => {
    const value = ['b', 'a', { z: 1, a: 2 }]
    const canonical = '["b","a",{"a":2,"z":1}]'
    expect(chainCanonicalJson(value)).toBe(canonical)
    expect(replayCanonicalJson(value)).toBe(canonical)
  })

  it('pins the strictness of the script copies on values the relaxed serializers accept', () => {
    const nan = { n: Number.NaN }
    expect(cacheCanonicalJson(nan)).toBe('{"n":null}')
    expect(() => chainCanonicalJson(nan)).toThrow(/has no canonical JSON form/)
    expect(() => replayCanonicalJson(nan)).toThrow(/not finite/)

    const undef: Record<string, unknown> = { a: undefined }
    expect(() => chainCanonicalJson(undef)).toThrow(/undefined has no canonical JSON form/)
    expect(() => replayCanonicalJson(undef)).toThrow(/candidate field a is undefined/)

    // Both script copies reject Date, where cache renders {} and audit renders
    // an ISO string — a byte-level divergence pinned here, not harmonised.
    const date = { at: new Date('2026-01-01T00:00:00.000Z') }
    expect(cacheCanonicalJson(date)).toBe('{"at":{}}')
    expect(auditCanonicalJson(date)).toBe('{"at":"2026-01-01T00:00:00.000Z"}')
    expect(() => chainCanonicalJson(date)).toThrow(/only plain objects and arrays/)
    expect(() => replayCanonicalJson(date)).toThrow(/only plain objects and arrays/)

    expect(() => chainCanonicalJson({ n: 1n })).toThrow(/bigint has no canonical JSON form/)
    expect(() => replayCanonicalJson({ n: 1n })).toThrow(/no canonical JSON form \(bigint\)/)
    expect(() => chainCanonicalJson({ m: new Map([['a', 1]]) })).toThrow(/only plain objects and arrays/)
    expect(() => replayCanonicalJson({ m: new Map([['a', 1]]) })).toThrow(/only plain objects and arrays/)
  })
})

describe('accepted copies: line-family signing payload', () => {
  const members = [
    { path: 'records.ndjson', sha256: 'b'.repeat(64) },
    { path: 'keys.json', sha256: 'a'.repeat(64) },
    { path: 'checkpoints.jsonl', sha256: 'c'.repeat(64) },
  ]
  const expected =
    `checkpoints.jsonl:${'c'.repeat(64)}\n` +
    `keys.json:${'a'.repeat(64)}\n` +
    `records.ndjson:${'b'.repeat(64)}\n`

  it('chain and pack copies emit sorted path:sha256 lines with a trailing newline on every line', () => {
    expect(chainSigningPayload(members)).toBe(expected)
    expect(packSigningPayload(members)).toBe(expected)
    expect(expected.endsWith('\n')).toBe(true)
  })

  it('a single member still ends with a newline', () => {
    const single = [{ path: 'witness.jsonl', sha256: 'f'.repeat(64) }]
    const line = `witness.jsonl:${'f'.repeat(64)}\n`
    expect(chainSigningPayload(single)).toBe(line)
    expect(packSigningPayload(single)).toBe(line)
  })

  it('does not mutate the caller member order', () => {
    const input = [...members]
    chainSigningPayload(input)
    packSigningPayload(input)
    expect(input).toEqual(members)
  })
})

describe('accepted copies: checkpoint signature payload', () => {
  const signed = {
    version: 1,
    chainId: 'chain-1',
    ledgerId: 'dp-1',
    genesis: '0'.repeat(64),
    seq: 2,
    hash: 'a'.repeat(64),
    at: '2026-01-01T00:00:00.000Z',
    records: 2,
    alg: 'Ed25519',
    kid: 'audit-1',
    prev: { seq: 1, hash: 'b'.repeat(64) },
    signature: 'must-not-appear-in-payload',
  }

  it('pins the exact signed bytes: keys sorted, prev nested, signature excluded, no trailing newline', () => {
    expect(chainCheckpointPayload(signed)).toBe(
      '{"alg":"Ed25519","at":"2026-01-01T00:00:00.000Z","chainId":"chain-1","genesis":"' +
        '0'.repeat(64) +
        '","hash":"' +
        'a'.repeat(64) +
        '","kid":"audit-1","ledgerId":"dp-1","prev":{"hash":"' +
        'b'.repeat(64) +
        '","seq":1},"records":2,"seq":2,"version":1}',
    )
    expect(chainCheckpointPayload(signed)).not.toContain('must-not-appear-in-payload')
  })

  it('omits optional alg/kid/prev when absent', () => {
    const unsigned = {
      version: 1,
      chainId: 'c',
      ledgerId: 'l',
      genesis: '0'.repeat(64),
      seq: 1,
      hash: 'd'.repeat(64),
      at: 't',
      records: 1,
    }
    expect(chainCheckpointPayload(unsigned)).toBe(
      '{"at":"t","chainId":"c","genesis":"' +
        '0'.repeat(64) +
        '","hash":"' +
        'd'.repeat(64) +
        '","ledgerId":"l","records":1,"seq":1,"version":1}',
    )
  })
})

describe('accepted copies: hashing helpers', () => {
  const SHA256_OF_TEST = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'

  it('both script sha256Hex copies emit lowercase hex over UTF-8 text', () => {
    expect(chainSha256Hex('test')).toBe(SHA256_OF_TEST)
    expect(replaySha256Hex('test')).toBe(SHA256_OF_TEST)
  })

  it('pins the route candidate digest (sha256 of the canonical candidate array)', () => {
    const candidates = [
      { model: 'm-b', provider: 'p', selected: false },
      { model: 'm-a', provider: 'p', selected: true },
    ]
    const canonical = '[{"model":"m-b","provider":"p","selected":false},{"model":"m-a","provider":"p","selected":true}]'
    expect(replayCanonicalJson(candidates)).toBe(canonical)
    expect(replayCandidatesDigest(candidates)).toBe(
      '05b8cbec633e37485aeeb6fa322da73b6414fb4c4b5f8a715f4159b91d118188',
    )
  })
})

describe('the standalone-verifier boundary', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolve(here, '../../..')
  const standaloneScripts = [
    'scripts/verify-audit-chain.mjs',
    'scripts/verify-audit-pack.mjs',
    'scripts/replay-route-evidence.mjs',
  ]

  it.each(standaloneScripts)('%s contains no gateway-package reference', (relative) => {
    const source = readFileSync(resolve(repoRoot, relative), 'utf8')
    // Stricter than an import-only scan: no @aifudogs specifier of any kind may
    // appear in a standalone verifier, so the independence property cannot be
    // eroded by a "harmless" comment or a lazy shared import.
    expect(source).not.toMatch(/@aifudogs\//)
  })

  it('the accepted-copy helpers are exported from every script', () => {
    expect(typeof chainCanonicalJson).toBe('function')
    expect(typeof chainSigningPayload).toBe('function')
    expect(typeof chainSha256Hex).toBe('function')
    expect(typeof chainCheckpointPayload).toBe('function')
    expect(typeof packSigningPayload).toBe('function')
    expect(typeof replayCanonicalJson).toBe('function')
    expect(typeof replaySha256Hex).toBe('function')
    expect(typeof replayCandidatesDigest).toBe('function')
  })
})
