// SPDX-License-Identifier: Apache-2.0
/**
 * The unified gateway config bundle's wire contract.
 *
 * A bundle is one signed envelope carrying five sections. This suite pins the
 * fixed refusal order (format → shape → signature → required sections →
 * unchanged-on-cold-start), the canonical payload bytes, and the HTTP client's
 * path/token/SSE behaviour — including the `gateway-bundle` event alias and a
 * stream URL being normalized back to the deployment base.
 */
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  GATEWAY_BUNDLE_ACK_PATH,
  GATEWAY_BUNDLE_FORMAT,
  GATEWAY_BUNDLE_PATH,
  GATEWAY_BUNDLE_STREAM_PATH,
  OPTIONAL_BUNDLE_SECTIONS,
  REQUIRED_BUNDLE_SECTIONS,
  SECTION_APPLY_CLASS,
  HttpGatewayBundleClient,
  gatewayBundleGeneration,
  gatewayBundlePayload,
  sectionDigest,
  verifyGatewayBundle,
} from '../src/index.ts'
import type {
  BundleSection,
  BundleSectionName,
  GatewayBundleVerifier,
  GatewayConfigBundle,
  PolicyFetch,
} from '../src/index.ts'

const SECRET = 'gateway-bundle-test-key'

function signature(canonical: string, kid = 'k1'): string {
  return createHmac('sha256', SECRET).update(kid).update('\u0000').update(canonical).digest('hex')
}

const verifier: GatewayBundleVerifier = {
  verify: (canonical, signatureValue, kid) => signature(canonical, kid) === signatureValue,
}

/** A verifier that throws, to prove a broken verifier is a refusal rather than a crash. */
const throwingVerifier: GatewayBundleVerifier = {
  verify: () => { throw new Error('keyring unavailable') },
}

function sections(): Record<BundleSectionName, BundleSection> {
  const present = (name: BundleSectionName, marker: string): BundleSection => ({
    status: 'present',
    digest: sectionDigest({ status: 'present', digest: 'sha256:' + '0'.repeat(64), applyClass: SECTION_APPLY_CLASS[name], document: { marker } }),
    applyClass: SECTION_APPLY_CLASS[name],
    document: { marker },
  })
  return {
    deploymentConfig: present('deploymentConfig', 'deployment'),
    accessPolicy: present('accessPolicy', 'policy'),
    budget: present('budget', 'budget'),
    modelRegistry: present('modelRegistry', 'registry'),
    priceCatalog: present('priceCatalog', 'catalog'),
  }
}

/** Build a correctly signed bundle, optionally changing envelope fields. */
function bundle(overrides: Partial<GatewayConfigBundle> = {}, custom?: Record<BundleSectionName, BundleSection>): GatewayConfigBundle {
  const base = {
    formatVersion: GATEWAY_BUNDLE_FORMAT,
    version: 1,
    compiledAt: '2026-11-23T00:00:00.000Z',
    sections: custom ?? sections(),
    artifactDependencies: [],
    kid: 'k1',
  }
  const generation = gatewayBundleGeneration(base as GatewayConfigBundle)
  const unsigned = { ...base, generation }
  return { ...unsigned, signature: signature(gatewayBundlePayload(unsigned as GatewayConfigBundle)) } as GatewayConfigBundle
}

/** Replace one section and re-sign, so only the intended fact changes. */
function withSection(
  candidate: GatewayConfigBundle,
  name: BundleSectionName,
  patch: Partial<BundleSection>,
): GatewayConfigBundle {
  const changed = {
    ...candidate,
    sections: { ...candidate.sections, [name]: { ...candidate.sections[name], ...patch } as BundleSection },
  }
  const generation = gatewayBundleGeneration(changed)
  const unsigned = { ...changed, generation }
  return { ...unsigned, signature: signature(gatewayBundlePayload(unsigned as GatewayConfigBundle)) } as GatewayConfigBundle
}

/** The exact sorted-key serializer from registry/src/bundle.ts, as a reference. */
function referenceCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(referenceCanonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${referenceCanonicalJson(child)}`)
  return `{${entries.join(',')}}`
}

describe('the gateway bundle envelope', () => {
  it('exposes the §10.6 constants', () => {
    expect(GATEWAY_BUNDLE_FORMAT).toBe(1)
    expect(REQUIRED_BUNDLE_SECTIONS).toEqual(['deploymentConfig', 'accessPolicy', 'budget', 'modelRegistry'])
    expect(OPTIONAL_BUNDLE_SECTIONS).toEqual(['priceCatalog'])
    expect(GATEWAY_BUNDLE_PATH).toBe('/admin/api/admin/bundle')
    expect(GATEWAY_BUNDLE_STREAM_PATH).toBe('/admin/gateway-bundle/stream')
    expect(GATEWAY_BUNDLE_ACK_PATH).toBe('/admin/api/admin/bundle/instances')
  })

  it('canonicalizes the payload byte-for-byte like the registry serializer', () => {
    const candidate = bundle()
    const expected = referenceCanonicalJson({
      formatVersion: candidate.formatVersion,
      version: candidate.version,
      compiledAt: candidate.compiledAt,
      sections: candidate.sections,
      artifactDependencies: candidate.artifactDependencies,
      kid: candidate.kid,
    })
    expect(gatewayBundlePayload(candidate)).toBe(expected)
    // Neither the signature nor the generation is covered.
    expect(gatewayBundlePayload({ ...candidate, signature: 'other', generation: 'sha256:' + 'f'.repeat(64) }))
      .toBe(expected)
  })

  it('derives a stable generation from the payload', () => {
    const candidate = bundle()
    expect(candidate.generation).toBe(gatewayBundleGeneration(candidate))
    expect(candidate.generation).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(gatewayBundleGeneration({ ...candidate, signature: 'other' })).toBe(candidate.generation)
  })

  it('verifies a well-formed bundle', () => {
    expect(verifyGatewayBundle(bundle(), verifier)).toEqual({ ok: true, bundle: bundle() })
  })

  it('accepts the audit envelope ed25519: signature prefix', () => {
    const candidate = bundle()
    const prefixed = { ...candidate, signature: `ed25519:${candidate.signature}` }
    expect(verifyGatewayBundle(prefixed, verifier)).toEqual({ ok: true, bundle: prefixed })
  })
})

describe('the verification refusal matrix', () => {
  it('refuses an unknown format before trying the signature', () => {
    const bad = { ...bundle(), formatVersion: 999, signature: 'not-a-signature' }
    expect(verifyGatewayBundle(bad, verifier)).toMatchObject({ ok: false, code: 'unsupported-format' })
    expect(verifyGatewayBundle(undefined, verifier)).toMatchObject({ ok: false, code: 'malformed' })
  })

  it('refuses malformed shapes before the signature', () => {
    const badVersion = { ...bundle(), version: -1, signature: 'nope' }
    expect(verifyGatewayBundle(badVersion, verifier)).toMatchObject({ ok: false, code: 'malformed', reason: /version/ })
    const badDigest = withSection(bundle(), 'budget', { digest: 'md5:abc' })
    expect(verifyGatewayBundle(badDigest, verifier)).toMatchObject({ ok: false, code: 'malformed', reason: /digest/ })
    const missing = sections()
    missing.budget = {
      status: 'present',
      digest: 'sha256:' + '4'.repeat(64),
      applyClass: 'live',
    } as BundleSection
    expect(verifyGatewayBundle(bundle(1, missing), verifier)).toMatchObject({
      ok: false, code: 'malformed', reason: /document/,
    })
  })

  it('refuses a signature that does not verify, and a verifier that throws', () => {
    expect(verifyGatewayBundle({ ...bundle(), signature: 'tampered' }, verifier))
      .toMatchObject({ ok: false, code: 'tampered' })
    expect(verifyGatewayBundle(bundle(), throwingVerifier)).toMatchObject({ ok: false, code: 'tampered' })
  })

  it('refuses an absent required section but allows an absent priceCatalog', () => {
    const absent = withSection(bundle(), 'accessPolicy', {
      status: 'absent', reason: 'no policy', digest: 'sha256:' + '1'.repeat(64), applyClass: 'live',
      document: undefined,
    })
    expect(verifyGatewayBundle(absent, verifier)).toMatchObject({
      ok: false, code: 'missing-required-section', reason: /accessPolicy/,
    })
    // A section key that is missing outright gets the same named refusal as an
    // `absent` one, not a generic shape error.
    const sections = { ...bundle().sections } as Record<BundleSectionName, BundleSection>
    delete (sections as Partial<Record<BundleSectionName, BundleSection>>)['accessPolicy']
    // Rebuild so the envelope is still validly signed for the shortened map.
    const shortened = bundle({}, sections)
    expect(verifyGatewayBundle(shortened, verifier)).toMatchObject({
      ok: false, code: 'missing-required-section', reason: /accessPolicy/,
    })

    const clean = withSection(bundle(), 'priceCatalog', {
      status: 'absent', reason: 'catalog unavailable', applyClass: 'refresh', document: undefined,
    })
    expect(verifyGatewayBundle(clean, verifier)).toEqual({ ok: true, bundle: clean })
  })

  it('refuses unchanged sections on a cold start, but accepts them with a baseline', () => {
    const unchanged = withSection(bundle(), 'budget', {
      status: 'unchanged', digest: 'sha256:' + '2'.repeat(64), applyClass: 'live', document: undefined,
    })
    expect(verifyGatewayBundle(unchanged, verifier, { hasBaseline: false })).toMatchObject({
      ok: false, code: 'unchanged-without-baseline', reason: /budget/,
    })
    expect(verifyGatewayBundle(unchanged, verifier, { hasBaseline: true })).toEqual({ ok: true, bundle: unchanged })
  })

  it('honours a narrowed requiredSections option', () => {
    const noPolicy = withSection(bundle(), 'accessPolicy', {
      status: 'absent', reason: 'not needed', applyClass: 'live', document: undefined,
    })
    expect(verifyGatewayBundle(noPolicy, verifier).ok).toBe(false)
    expect(verifyGatewayBundle(noPolicy, verifier, { requiredSections: [] })).toEqual({ ok: true, bundle: noPolicy })
  })
})

// ---------------------------------------------------------------------------
// HTTP client + SSE
// ---------------------------------------------------------------------------

interface Captured {
  readonly url: string
  readonly init: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string }
}

/** A fetch that records calls and answers from a queue. */
function stubFetch(answers: (captured: Captured) => Record<string, unknown>[]): {
  fetch: PolicyFetch
  calls: Captured[]
} {
  const calls: Captured[] = []
  const fetch: PolicyFetch = async (url, init) => {
    const captured = { url, init: init as Captured['init'] }
    calls.push(captured)
    const answer = answers(captured).shift()
    if (answer === undefined) throw new Error('unexpected fetch')
    return answer as never
  }
  return { fetch, calls }
}

/** A response with a chunked SSE body and a `text()` for ordinary GETs. */
function sseResponse(chunks: string[], status = 200): Record<string, unknown> {
  let index = 0
  const encoder = new TextEncoder()
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => '',
    body: {
      getReader: () => ({
        read: async () => {
          if (index >= chunks.length) return { done: true }
          return { done: false, value: encoder.encode(chunks[index++]) }
        },
      }),
    },
  }
}

function jsonResponse(text: string, status = 200): Record<string, unknown> {
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

describe('HttpGatewayBundleClient', () => {
  it('fetches the active bundle with a bearer token and a bounded path', async () => {
    const candidate = bundle()
    const { fetch, calls } = stubFetch(() => [jsonResponse(JSON.stringify(candidate))])
    const client = new HttpGatewayBundleClient({ url: 'http://cp:9080/', token: 'tok', fetch })

    expect(await client.bundle()).toEqual(candidate)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(`http://cp:9080${GATEWAY_BUNDLE_PATH}`)
    expect(calls[0]?.init.headers?.authorization).toBe('Bearer tok')
  })

  it('normalizes a stream URL ending in the bundle stream path to the base', async () => {
    const { fetch, calls } = stubFetch(() => [jsonResponse('{}')])
    const client = new HttpGatewayBundleClient({
      url: `http://cp:9080${GATEWAY_BUNDLE_STREAM_PATH}`,
      token: 'tok',
      fetch,
    })
    await client.bundle()
    expect(calls[0]?.url).toBe(`http://cp:9080${GATEWAY_BUNDLE_PATH}`)
  })

  it('POSTs an ACK to the instances route', async () => {
    const { fetch, calls } = stubFetch(() => [jsonResponse('{}')])
    const client = new HttpGatewayBundleClient({ url: 'http://cp:9080', token: 'tok', fetch })
    const ack = {
      instanceId: 'gw-1', version: 3, generation: 'sha256:' + 'a'.repeat(64),
      appliedSections: ['accessPolicy'] as BundleSectionName[], degradations: [], at: '2026-11-23T00:00:00.000Z',
    }
    await client.ack(ack)
    expect(calls[0]?.url).toBe(`http://cp:9080${GATEWAY_BUNDLE_ACK_PATH}`)
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.body).toBe(JSON.stringify(ack))
    expect(calls[0]?.init.headers?.['content-type']).toBe('application/json')
  })

  it('parses bundle and gateway-bundle SSE frames across chunk boundaries', async () => {
    const first = JSON.stringify(bundle({ version: 1 }))
    const second = JSON.stringify(bundle({ version: 2 }))
    const wire = [
      'event: ping\ndata: {"ignored":true}',
      `event: bundle\ndata: ${first}`,
      'event: gateway-bundle\ndata: ' + second,
      ': heartbeat',
    ].join('\n\n') + '\n\n'
    const chunks = [wire.slice(0, 10), wire.slice(10, 80), wire.slice(80)]
    const { fetch, calls } = stubFetch(() => [sseResponse(chunks)])
    const client = new HttpGatewayBundleClient({ url: 'http://cp:9080', token: 'tok', fetch })

    const received: unknown[] = []
    const controller = new AbortController()
    for await (const value of client.stream(controller.signal)) received.push(value)

    expect(received).toEqual([JSON.parse(first), JSON.parse(second)])
    expect(calls[0]?.url).toBe(`http://cp:9080${GATEWAY_BUNDLE_STREAM_PATH}`)
    expect(calls[0]?.init.headers?.accept).toBe('text/event-stream')
  })

  it('fails loudly on a non-2xx stream or a missing body', async () => {
    const { fetch: failedFetch } = stubFetch(() => [sseResponse([], 503)])
    const failed = new HttpGatewayBundleClient({ url: 'http://cp:9080', token: 'tok', fetch: failedFetch })
    await expect((async () => {
      for await (const _ of failed.stream(new AbortController().signal)) void _
    })()).rejects.toThrow(/503/)

    const { fetch: noBodyFetch } = stubFetch(() => [{ ok: true, status: 200 }])
    const noBody = new HttpGatewayBundleClient({ url: 'http://cp:9080', token: 'tok', fetch: noBodyFetch })
    await expect((async () => {
      for await (const _ of noBody.stream(new AbortController().signal)) void _
    })()).rejects.toThrow(/no body/)
  })
})
