// SPDX-License-Identifier: Apache-2.0
/**
 * The one "has the bundle changed?" rule.
 *
 * The dev restart path used to hand-roll a per-section digest in
 * `cli/src/control.ts` while a dead helper carried a second rule over the
 * managed document only. The rule now lives here; this spec proves it yields
 * the same digest as the old local rule and that only the three restart-only
 * stamps are ignored.
 */

import { describe, expect, it } from 'vitest'
import {
  Ed25519Signer,
  GATEWAY_BUNDLE_SECTION_KEYS,
  canonicalHash,
  generateEd25519KeyPair,
} from '@aifudogs/gateway-audit'
import type {
  BundleSection,
  BundleSectionKey,
  GatewayConfigBundle,
} from '@aifudogs/gateway-audit'
import { bundleContentUnchanged, compileGatewayConfigBundle, stableSectionDigest } from '../src/bundle.ts'
import type { BundleCompileContext } from '../src/bundle.ts'

const KEY = generateEd25519KeyPair()
const KID = 'gateway-config-changed-rule'
const signer = new Ed25519Signer({ privateKey: KEY.privateKeyPem, kid: KID })

/**
 * The shipped rule at `cli/src/control.ts` before the move, verbatim.
 *
 * It is the oracle: the control-owned predicate must hash the same content, or
 * every dev restart would mint a new version (or reuse a changed one).
 */
function oldStableDigest(key: BundleSectionKey, section: unknown): string {
  const record = section as { readonly status?: string; readonly document?: unknown; readonly digest?: string }
  if (record.status !== 'present' || record.document === undefined) return record.digest ?? ''
  const document = JSON.parse(JSON.stringify(record.document)) as Record<string, unknown>
  if (key === 'accessPolicy' && typeof document['revocations'] === 'object' && document['revocations'] !== null) {
    delete (document['revocations'] as Record<string, unknown>)['epoch']
  }
  if (key === 'budget') delete document['compiledAt']
  if (key === 'priceCatalog') delete document['fetchedAt']
  return `sha256:${canonicalHash(document)}`
}

/** Compile one envelope with every section present, overriding timing stamps. */
function compiled(overrides: {
  readonly version?: number
  readonly epoch?: number
  readonly budgetCompiledAt?: string
  readonly fetchedAt?: string
  readonly guardrailMode?: string
} = {}): GatewayConfigBundle {
  const context: BundleCompileContext = {
    version: overrides.version ?? 1,
    compiledAt: '2026-11-24T10:00:00.000Z',
    kid: KID,
    deploymentConfig: { guardrail: { mode: overrides.guardrailMode ?? 'monitor' } },
    accessPolicy: {
      version: 3,
      revocations: { epoch: overrides.epoch ?? 1, keys: ['sk-gw-revoked'] },
    },
    budget: {
      compiledAt: overrides.budgetCompiledAt ?? '2026-11-24T09:00:00.000Z',
      limits: { 'org:acme': 100 },
    },
    modelRegistry: { generation: 2, models: [{ id: 'mock-chat' }] },
    priceCatalog: {
      rateCard: { version: 'card-1', validFrom: '2026-11-01T00:00:00.000Z', skus: { 'mock-chat': { input: 1 } } },
      catalog: { source: 'feed', fetchedAt: overrides.fetchedAt ?? '2026-11-24T09:30:00.000Z' },
    },
  }
  return compileGatewayConfigBundle(context, signer)
}

describe('stableSectionDigest', () => {
  it('matches the old local rule for every section', () => {
    const bundle = compiled()
    for (const key of GATEWAY_BUNDLE_SECTION_KEYS) {
      expect(stableSectionDigest(key, bundle.sections[key])).toBe(oldStableDigest(key, bundle.sections[key]))
    }
  })

  it('uses the section digest when there is no document to hash', () => {
    const absent: BundleSection = {
      status: 'absent',
      applyClass: 'live',
      reason: 'registry-unavailable',
      digest: 'sha256:absent',
    }
    const unchanged: BundleSection = {
      status: 'unchanged',
      applyClass: 'live',
      digest: 'sha256:reused',
    }
    expect(stableSectionDigest('modelRegistry', absent)).toBe('sha256:absent')
    expect(stableSectionDigest('budget', unchanged)).toBe('sha256:reused')
    expect(stableSectionDigest('budget', undefined)).toBe('')
  })

  it('does not throw when the access policy carries no revocations map', () => {
    const withoutRevocations = compiled()
    const section = withoutRevocations.sections.accessPolicy
    expect(section.status).toBe('present')
    expect(() => stableSectionDigest('accessPolicy', { ...section, document: { version: 1 } })).not.toThrow()
  })
})

describe('bundleContentUnchanged', () => {
  it('ignores the revocation epoch, budget compiledAt and catalog fetchedAt', () => {
    const active = compiled({ version: 1, epoch: 1, budgetCompiledAt: '2026-11-24T09:00:00.000Z', fetchedAt: '2026-11-24T09:30:00.000Z' })
    const candidate = compiled({ version: 2, epoch: 7, budgetCompiledAt: '2026-11-24T11:00:00.000Z', fetchedAt: '2026-11-24T11:30:00.000Z' })
    // Non-vacuous: the raw section digests moved, the stable ones did not.
    for (const key of ['accessPolicy', 'budget', 'priceCatalog'] as const) {
      expect(candidate.sections[key].digest).not.toBe(active.sections[key].digest)
      expect(stableSectionDigest(key, candidate.sections[key])).toBe(stableSectionDigest(key, active.sections[key]))
    }
    expect(bundleContentUnchanged(active, candidate)).toBe(true)
  })

  it('reports a real content change', () => {
    const active = compiled({ version: 1 })
    const candidate = compiled({ version: 2, guardrailMode: 'enforce' })
    expect(bundleContentUnchanged(active, candidate)).toBe(false)
  })

  it('always reports changed when nothing is active', () => {
    expect(bundleContentUnchanged(undefined, compiled())).toBe(false)
  })

  it('agrees with the old every-section comparison on both inputs', () => {
    const active = compiled({ version: 1, epoch: 1 })
    const same = compiled({ version: 2, epoch: 2 })
    const moved = compiled({ version: 3, guardrailMode: 'block' })
    const oracle = (candidate: GatewayConfigBundle): boolean => active !== undefined
      && GATEWAY_BUNDLE_SECTION_KEYS.every(key => oldStableDigest(key, active.sections[key]) === oldStableDigest(key, candidate.sections[key]))
    expect(bundleContentUnchanged(active, same)).toBe(oracle(same))
    expect(bundleContentUnchanged(active, moved)).toBe(oracle(moved))
  })
})
