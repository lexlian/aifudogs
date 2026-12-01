import { describe, expect, it } from 'vitest'
import {
  canonicalJson,
  compileBundle,
  createHmacSigner,
  verifyBundle,
} from '@aifudogs/gateway-plugin'

const signer = createHmacSigner('shared-secret')

describe('config bundles (A6)', () => {
  it('compiles and verifies a bundle', () => {
    const bundle = compileBundle(1, { auth: { failClosed: true } }, signer)
    expect(verifyBundle(bundle, signer)).toEqual({ ok: true })
  })

  it('rejects a bundle signed with another key', () => {
    const bundle = compileBundle(1, { auth: {} }, signer)
    const forged = { ...bundle, signature: createHmacSigner('other').sign('x') }
    expect(verifyBundle(forged, signer)).toEqual({ ok: false, reason: expect.stringContaining('signature mismatch') })
  })

  it('rejects a bundle whose payload was edited after signing', () => {
    const bundle = compileBundle(1, { auth: { allowAll: false } }, signer)
    const tampered = { ...bundle, config: { auth: { allowAll: true } } }
    expect(verifyBundle(tampered, signer)).toEqual({ ok: false, reason: expect.stringContaining('signature mismatch') })
  })

  it('canonicalizes object keys deterministically', () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":1}')
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }))
  })

  it('compiles an unsigned bundle when no signer is supplied', () => {
    const bundle = compileBundle(1, { auth: {} })
    expect(bundle.signature).toBe('')
    expect(verifyBundle(bundle, signer)).toEqual({ ok: false, reason: expect.stringContaining('signature mismatch') })
  })

  it('refuses a bundle whose format this data plane cannot read', () => {
    const bundle = compileBundle(1, { auth: {} }, signer)
    const fromTheFuture = { ...bundle, formatVersion: 99 }
    expect(verifyBundle(fromTheFuture, signer)).toEqual({
      ok: false,
      reason: expect.stringContaining('the bundle is format 99'),
    })
  })

  it('treats a missing format version as the original format', () => {
    const bundle = compileBundle(1, { auth: {} }, signer)
    const legacy = { ...bundle, formatVersion: undefined }
    expect(verifyBundle(legacy, signer)).toEqual({
      ok: false,
      reason: expect.stringContaining('the bundle is format 1'),
    })
  })
})
