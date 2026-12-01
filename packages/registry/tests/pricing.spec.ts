// SPDX-License-Identifier: Apache-2.0
/**
 * The two authored pricing units and the one normalizer.
 *
 * The registry file may state a rate per 1K with the legacy `*Per1k` fields or
 * per 1K / 1M with `unit` + unit-free `rates`. Everything downstream reads
 * `ratesOf()`'s per-1K shape. These tests pin the one property that makes the
 * boundary pleasant: an edit round-trips without binary float dust and an
 * untouched authored block keeps its exact text.
 */

import { describe, expect, it } from 'vitest'
import {
  buildRegistryBundle,
  pricingFormProblem,
  ratesOf,
  toAuthored,
} from '@aifudogs/gateway-registry'
import type {
  ModelDescriptor,
  ModelProvider,
  Per1kRates,
  RegistryBundleSigner,
} from '@aifudogs/gateway-registry'

const PROVIDER: ModelProvider = { id: 'local', protocol: 'openai' }
const SIGNER: RegistryBundleSigner = { kid: 'pricing-test', sign: () => 'c2lnbmF0dXJl' }

function per1k(input: number, output: number): Per1kRates {
  return { inputPer1k: input, outputPer1k: output }
}

describe('the registry pricing normalizer (§6.1)', () => {
  it('reads the legacy form without changing its rates', () => {
    const authored = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      cacheReadPer1k: 0.00025,
      cacheWritePer1k: 0.0125,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }
    expect(ratesOf(authored)).toEqual(authored)
  })

  it('reads a per-1M block into the same per-1K shape', () => {
    const rates = ratesOf({
      unit: 'per1m',
      rates: {
        input: 2.5,
        output: 10,
        cacheRead: 1.25,
        cacheWrite: 10,
        reasoning: 10,
        tiers: [{ fromInputTokens: 200_000, input: 5, output: 15 }],
      },
    })
    expect(rates).toEqual({
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      cacheReadPer1k: 0.00125,
      cacheWritePer1k: 0.01,
      reasoningPer1k: 0.01,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    })
  })

  it('reads form B with unit: per1k without multiplying', () => {
    expect(ratesOf({ unit: 'per1k', rates: { input: 0.0025, output: 0.01 } })).toEqual(per1k(0.0025, 0.01))
  })

  it('refuses a block that mixes both forms, naming them', () => {
    const problem = pricingFormProblem({
      inputPer1k: 0.0025,
      unit: 'per1m',
      rates: { input: 2.5, output: 10 },
    }, 'the model "chat" pricing')
    expect(problem).toMatch(/mixes form A/)
    expect(problem).toMatch(/inputPer1k/)
    expect(problem).toMatch(/form B/)
    expect(problem).toMatch(/unit/)
  })

  it('refuses a half-declared form B and an unknown unit', () => {
    expect(pricingFormProblem({ rates: { input: 2.5, output: 10 } })).toMatch(/together or not at all/)
    expect(pricingFormProblem({ unit: 'per1m' })).toMatch(/together or not at all/)
    expect(pricingFormProblem({ unit: 'per1G', rates: { input: 2.5, output: 10 } })).toMatch(/unit must be/)
    expect(pricingFormProblem({ unit: 'per1m', rates: { input: -1, output: 10 } })).toMatch(/rates\.input/)
  })

  it('pins ratesOf(toAuthored(x)) === x for realistic rates in both units', () => {
    for (const value of [2.35, 2.5, 1.25, 0.1, 10, 0.0025 * 1000]) {
      const input = value / 1000
      const authored = toAuthored(per1k(input, 10), 'per1m')
      expect(ratesOf(authored).inputPer1k).toBe(input)
      expect(ratesOf(authored).outputPer1k).toBe(10)
    }
  })

  it('emits per-1K rates with no seven-decimal float dust', () => {
    const authored = toAuthored(per1k(0.00235, 0.01), 'per1k')
    expect(authored).toEqual({ inputPer1k: 0.00235, outputPer1k: 0.01 })
    expect(JSON.stringify(authored)).not.toContain('9999')
  })

  it('returns an untouched authored block by identity', () => {
    const legacy = { inputPer1k: 0.0025, outputPer1k: 0.01, cacheReadPer1k: 0.00025 }
    expect(toAuthored(ratesOf(legacy), 'per1k', legacy)).toBe(legacy)
    const formB = { unit: 'per1m' as const, rates: { input: 2.5, output: 10 } }
    expect(toAuthored(ratesOf(formB), 'per1m', formB)).toBe(formB)
  })

  it('accepts form B in a signed bundle and refuses a mixed block', () => {
    const model: ModelDescriptor = {
      id: 'chat',
      capabilities: ['chat'],
      targets: [{ provider: 'local', model: 'upstream' }],
      // The declared descriptor type is the legacy form; form B reaches the
      // validator through the same wire shape as registry.yaml.
      pricing: { unit: 'per1m', rates: { input: 2.5, output: 10 } } as unknown as ModelDescriptor['pricing'],
    }
    expect(buildRegistryBundle({ generation: 1, providers: [PROVIDER], models: [model] }, SIGNER)).toBeDefined()

    const mixed: ModelDescriptor = {
      ...model,
      pricing: { inputPer1k: 0.0025, unit: 'per1m', rates: { input: 2.5, output: 10 } } as unknown as ModelDescriptor['pricing'],
    }
    expect(() => buildRegistryBundle({ generation: 1, providers: [PROVIDER], models: [mixed] }, SIGNER))
      .toThrow(/mixes form A.*form B/)
  })
})
