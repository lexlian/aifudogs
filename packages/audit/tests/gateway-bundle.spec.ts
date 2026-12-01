// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  BUNDLE_SIGNATURE_PREFIX,
  CheckpointKeyring,
  Ed25519Signer,
  Ed25519Verifier,
  GATEWAY_BUNDLE_FORMAT,
  compileGatewayBundle,
  gatewayBundleGeneration,
  gatewayBundleUnsignedPayload,
  generateEd25519KeyPair,
  sectionDigest,
  verifyGatewayBundle,
} from '@aifudogs/gateway-audit'
import type {
  ApplyClass,
  BundleSection,
  BundleSectionKey,
  GatewayConfigBundle,
  UnsignedGatewayConfigBundle,
} from '@aifudogs/gateway-audit'

// The suite imports the public surface only; this local helper stands in for
// the control-plane compilers that build the five sections in production.
function present(applyClass: ApplyClass, document: unknown, legacyVersion?: number): BundleSection {
  const rest = {
    status: 'present' as const,
    applyClass,
    ...(legacyVersion === undefined ? {} : { legacyVersion }),
    document,
  }
  return { ...rest, digest: sectionDigest(rest) }
}

function absent(reason: string, applyClass: ApplyClass = 'refresh'): BundleSection {
  const rest = { status: 'absent' as const, applyClass, reason }
  return { ...rest, digest: sectionDigest(rest) }
}

function sections(): Record<BundleSectionKey, BundleSection> {
  return {
    deploymentConfig: present('restart', { guardrail: { mode: 'enforce' } }),
    accessPolicy: present('live', { 'policy.v3': { rbac: { roles: {} } } }, 7),
    budget: present('live', { generation: 19, limits: [] }, 19),
    modelRegistry: present('live', { generation: 128, providers: [] }, 128),
    priceCatalog: absent('no-catalog-report'),
  }
}

const KEY = generateEd25519KeyPair()

function unsigned(overrides: Partial<UnsignedGatewayConfigBundle> = {}): UnsignedGatewayConfigBundle {
  return {
    formatVersion: GATEWAY_BUNDLE_FORMAT,
    version: 42,
    compiledAt: '2026-11-23T10:00:00Z',
    sections: sections(),
    artifactDependencies: [{ kind: 'guardrail-pack', id: 'pii-v2', digest: 'sha256:abc' }],
    kid: 'gateway-config-2026-11',
    ...overrides,
  }
}

function compile(overrides: Partial<UnsignedGatewayConfigBundle> = {}): GatewayConfigBundle {
  const signer = new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: 'gateway-config-2026-11' })
  return compileGatewayBundle(unsigned(overrides), signer)
}

function keyring(): CheckpointKeyring {
  return new CheckpointKeyring({
    keys: [{ kid: 'gateway-config-2026-11', publicKey: KEY.publicKeyPem }],
  })
}

describe('GatewayConfigBundle envelope (design §10.2)', () => {
  it('compiles a self-consistent signed envelope', () => {
    const bundle = compile()
    expect(bundle.formatVersion).toBe(1)
    expect(bundle.version).toBe(42)
    expect(bundle.generation).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(bundle.signature.startsWith(BUNDLE_SIGNATURE_PREFIX)).toBe(true)
    expect(gatewayBundleGeneration(bundle)).toBe(bundle.generation)
    expect(verifyGatewayBundle(bundle, keyring())).toEqual({ ok: true, bundle })
  })

  it('excludes signature and generation from the signed payload, and a section\'s own digest from its digest', () => {
    const bundle = compile()
    const payload = JSON.parse(gatewayBundleUnsignedPayload(bundle)) as Record<string, unknown>
    expect(payload['signature']).toBeUndefined()
    expect(payload['generation']).toBeUndefined()
    expect(payload['formatVersion']).toBe(1)
    expect(payload['kid']).toBe('gateway-config-2026-11')

    const section = bundle.sections['budget']
    if (section === undefined) throw new Error('missing budget section')
    const withoutDigest = { ...section, digest: 'sha256:stale' }
    expect(sectionDigest(withoutDigest)).toBe(section.digest)
  })

  it('verifies through a two-key keyring during rotation', () => {
    const signer = new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: 'old-kid' })
    const bundle = compileGatewayBundle(unsigned({ kid: 'old-kid' }), signer)
    const ring = new CheckpointKeyring({
      keys: [
        { kid: 'old-kid', publicKey: KEY.publicKeyPem },
        { kid: 'new-kid', publicKey: generateEd25519KeyPair().publicKeyPem },
      ],
    })
    expect(verifyGatewayBundle(bundle, ring)).toEqual({ ok: true, bundle })
  })

  it('accepts a single-key verifier structurally', () => {
    const verifier = new Ed25519Verifier({ publicKey: KEY.publicKeyPem, kid: 'gateway-config-2026-11' })
    expect(verifyGatewayBundle(compile(), verifier)).toMatchObject({ ok: true })
  })

  // ── Refusal matrix, in the contractual order ───────────────────────────────

  it('refuses a malformed shape before consulting the verifier', () => {
    const calls: string[] = []
    const verifier = {
      verify(canonical: string, _signature: string, _kid?: string): boolean {
        calls.push(canonical)
        return true
      },
    }
    expect(verifyGatewayBundle({ version: 1 }, verifier)).toMatchObject({
      ok: false, code: 'invalid_shape',
    })
    expect(verifyGatewayBundle(null, verifier)).toMatchObject({ ok: false, code: 'invalid_shape' })
    const bundle = compile()
    expect(verifyGatewayBundle({ ...bundle, sections: { ...bundle.sections, budget: { status: 'bogus' } } }, verifier))
      .toMatchObject({ ok: false, code: 'invalid_shape' })
    expect(calls).toEqual([])
  })

  it('refuses an unknown format before the signature', () => {
    const bundle = compile()
    const candidate = { ...bundle, formatVersion: 99, signature: 'ed25519:garbage' }
    const result = verifyGatewayBundle(candidate, keyring())
    expect(result).toMatchObject({ ok: false, code: 'unsupported_format' })
    expect(result.ok || result.reason).toContain('format 99')
  })

  it('refuses an unknown kid distinctly from a bad signature', () => {
    const bundle = compile({ kid: 'rotated-out' })
    expect(verifyGatewayBundle(bundle, keyring())).toMatchObject({ ok: false, code: 'unknown_kid' })
    const single = new Ed25519Verifier({ publicKey: KEY.publicKeyPem, kid: 'gateway-config-2026-11' })
    expect(verifyGatewayBundle(bundle, single)).toMatchObject({ ok: false, code: 'unknown_kid' })
  })

  it('refuses a tampered signature, a missing prefix and a verifier that throws', () => {
    const bundle = compile()
    expect(verifyGatewayBundle({ ...bundle, signature: `${BUNDLE_SIGNATURE_PREFIX}AAAA` }, keyring()))
      .toMatchObject({ ok: false, code: 'bad_signature' })
    expect(verifyGatewayBundle({ ...bundle, signature: 'hmac:deadbeef' }, keyring()))
      .toMatchObject({ ok: false, code: 'bad_signature' })
    expect(verifyGatewayBundle({ ...bundle, signature: `${BUNDLE_SIGNATURE_PREFIX}` }, keyring()))
      .toMatchObject({ ok: false, code: 'bad_signature' })
    const throwing = { verify(): boolean { throw new Error('key unavailable') } }
    expect(verifyGatewayBundle(bundle, throwing)).toMatchObject({ ok: false, code: 'bad_signature' })
  })

  it('refuses a payload tampered after signing (generation then signature)', () => {
    const bundle = compile()
    const tampered = {
      ...bundle,
      sections: { ...bundle.sections, budget: { ...sections()['budget'], document: { generation: 999 } } },
    }
    const result = verifyGatewayBundle(tampered, keyring())
    expect(result).toMatchObject({ ok: false, code: 'bad_signature' })
  })

  it('refuses a generation that does not match the payload, once the signature holds', () => {
    // Re-sign a bundle whose generation field was replaced, so the signature
    // step passes and the generation check is the one that refuses it.
    const input = unsigned()
    const signer = new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: input.kid })
    const payload = gatewayBundleUnsignedPayload(input)
    const forged = compileGatewayBundle(input, signer)
    const candidate = { ...forged, generation: 'sha256:wrong', signature: `${BUNDLE_SIGNATURE_PREFIX}${signer.sign(payload)}` }
    expect(verifyGatewayBundle(candidate, keyring())).toMatchObject({ ok: false, code: 'generation_mismatch' })
  })

  it('refuses a stale section digest, with the section named in the reason', () => {
    // Compile with an internally inconsistent section so the signature still
    // holds; the section-digest check is then the one that refuses it.
    const candidate = compile({
      sections: { ...sections(), budget: { ...sections()['budget'], digest: 'sha256:stale' } },
    })
    const result = verifyGatewayBundle(candidate, keyring())
    expect(result).toMatchObject({ ok: false, code: 'section_digest_mismatch' })
    if (result.ok) throw new Error('expected a refusal')
    expect(result.reason).toContain('budget')
  })

  it('accepts an absent priceCatalog by default but refuses a missing required section', () => {
    const bundle = compile()
    expect(bundle.sections['priceCatalog']?.status).toBe('absent')
    expect(verifyGatewayBundle(bundle, keyring())).toMatchObject({ ok: true })

    const candidate = compile({
      sections: { ...sections(), modelRegistry: absent('registry unavailable', 'live') },
    })
    const result = verifyGatewayBundle(candidate, keyring())
    expect(result).toMatchObject({ ok: false, code: 'missing_required_section' })
    if (result.ok) throw new Error('expected a refusal')
    expect(result.reason).toContain('modelRegistry')
  })

  it('honours a requiredSections override', () => {
    const bundle = compile()
    expect(verifyGatewayBundle(bundle, keyring(), { requiredSections: ['priceCatalog'] }))
      .toMatchObject({ ok: false, code: 'missing_required_section' })
  })

  it('passes the canonical string and the raw (unprefixed) signature to the verifier', () => {
    const seen: { canonical?: string; signature?: string; kid?: string } = {}
    const recorder = {
      verify(canonical: string, signature: string, kid?: string): boolean {
        seen.canonical = canonical
        seen.signature = signature
        seen.kid = kid
        return true
      },
    }
    const bundle = compile()
    expect(verifyGatewayBundle(bundle, recorder)).toMatchObject({ ok: true })
    expect(seen.canonical).toBe(gatewayBundleUnsignedPayload(bundle))
    expect(seen.signature).toBe(bundle.signature.slice(BUNDLE_SIGNATURE_PREFIX.length))
    expect(seen.kid).toBe(bundle.kid)
  })
})
