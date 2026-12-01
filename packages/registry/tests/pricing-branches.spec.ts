// SPDX-License-Identifier: Apache-2.0
/**
 * The uncovered outcomes of the pricing normalizer and its bundle boundary.
 *
 * `pricing.spec.ts` pins the happy-path round trip; this file supplies the
 * conditions that were never exercised: non-finite and whole-unit rounding,
 * every optional rate and currency label in each authored form, the decisions
 * that make an original block stale (including tier boundaries and tier
 * rates), the form-B validation diagnostics, and the `parseModelPricing` seam.
 * Each test asserts a resolved price, a rounded value, a returned block or a
 * named error — never merely that a call did not throw.
 */

import { describe, expect, it } from 'vitest'
import {
  buildRegistryBundle,
  checkRegistryDocument,
  isRegistryBundleDocument,
  parseModelPricing,
  pricingFormProblem,
  ratesOf,
  registryDocumentDigest,
  roundDecimal,
  toAuthored,
} from '@aifudogs/gateway-registry'
import type {
  ModelDescriptor,
  ModelProvider,
  Per1kRates,
  RegistryBundleSigner,
} from '@aifudogs/gateway-registry'

const NOW = '2026-11-12T00:00:00.000Z'
const PROVIDER: ModelProvider = { id: 'local', protocol: 'openai' }
const MODEL: ModelDescriptor = {
  id: 'chat',
  capabilities: ['chat'],
  targets: [{ provider: 'local', model: 'upstream' }],
}
const SIGNER: RegistryBundleSigner = { kid: 'test-key', sign: () => 'signature' }

function source(models: readonly ModelDescriptor[] = [MODEL]) {
  return { generation: 1, providers: [PROVIDER], models }
}

function per1k(input: number, output: number): Per1kRates {
  return { inputPer1k: input, outputPer1k: output }
}

/** One form-B block carrying every optional field at both levels. */
const FULL_RATES = {
  unit: 'per1m' as const,
  rates: {
    input: 2.5,
    output: 10,
    cacheRead: 1.25,
    cacheWrite: 10,
    cacheWrite5m: 11,
    cacheWrite30m: 12,
    cacheWrite1h: 13,
    cacheWrite12h: 14,
    reasoning: 10,
    tiers: [{
      fromInputTokens: 200_000,
      input: 5,
      output: 15,
      cacheRead: 2.5,
      cacheWrite: 20,
      cacheWrite5m: 21,
      cacheWrite30m: 22,
      cacheWrite1h: 23,
      cacheWrite12h: 24,
      reasoning: 15,
    }],
  },
  currency: 'USD',
  billingCurrency: 'CNY',
}

describe('roundDecimal keeps non-finite and whole-unit rates exact', () => {
  it('passes a non-finite rate through instead of coining a rounded price', () => {
    expect(roundDecimal(Number.POSITIVE_INFINITY, 7)).toBe(Number.POSITIVE_INFINITY)
    expect(roundDecimal(Number.NaN, 7)).toBe(Number.NaN)
  })

  it('rounds to whole units with no decimal tail, including a negative rate', () => {
    expect(roundDecimal(1.5, 0)).toBe(2)
    expect(roundDecimal(-1.5, 0)).toBe(-2)
  })

  it('rounds half-up through the magnitude of a negative sub-unit rate', () => {
    expect(roundDecimal(-1.25, 1)).toBe(-1.3)
    expect(roundDecimal(-0.5, 0)).toBe(-1)
  })

  it('keeps a whole-number rate and trims trailing zeros at a finer place', () => {
    expect(roundDecimal(10, 4)).toBe(10)
    expect(roundDecimal(2.3456, 3)).toBe(2.346)
  })

  it('rounds an exact half at the eighth decimal up [pricing-round-half]', () => {
    expect(roundDecimal(0.00000005, 7)).toBe(0.0000001)
    expect(roundDecimal(1.00000005, 7)).toBe(1.0000001)
    expect(roundDecimal(0.99999995, 7)).toBe(1)
  })

  it('rounds a decimal half up where the binary double sits below it [pricing-round-half]', () => {
    expect(roundDecimal(2.675, 2)).toBe(2.68)
  })

  it('mirrors an exact half away from zero for a negative rate [pricing-round-half]', () => {
    expect(roundDecimal(-0.00000005, 7)).toBe(-0.0000001)
  })

  it('still sends a value just below or above a half its own way [pricing-round-half]', () => {
    expect(roundDecimal(0.0000000499999999999, 7)).toBe(0)
    expect(roundDecimal(0.0000000499, 7)).toBe(0)
    expect(roundDecimal(0.0000000501, 7)).toBe(0.0000001)
    expect(roundDecimal(0.0000000599, 7)).toBe(0.0000001)
  })
})

describe('ratesOf reads every optional field of both authored forms', () => {
  it('carries all optional rates, a tier and both currency labels out of form B', () => {
    expect(ratesOf(FULL_RATES)).toEqual({
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      cacheReadPer1k: 0.00125,
      cacheWritePer1k: 0.01,
      cacheWrite5mPer1k: 0.011,
      cacheWrite30mPer1k: 0.012,
      cacheWrite1hPer1k: 0.013,
      cacheWrite12hPer1k: 0.014,
      reasoningPer1k: 0.01,
      tiers: [{
        fromInputTokens: 200_000,
        inputPer1k: 0.005,
        outputPer1k: 0.015,
        cacheReadPer1k: 0.0025,
        cacheWritePer1k: 0.02,
        cacheWrite5mPer1k: 0.021,
        cacheWrite30mPer1k: 0.022,
        cacheWrite1hPer1k: 0.023,
        cacheWrite12hPer1k: 0.024,
        reasoningPer1k: 0.015,
      }],
      currency: 'USD',
      billingCurrency: 'CNY',
    })
  })
})

describe('toAuthored writes both forms and decides when an original still applies', () => {
  it('writes the legacy form with all optional rates, tier fields and currencies', () => {
    const canonical: Per1kRates = {
      inputPer1k: 0.00015,
      outputPer1k: 0.0006,
      cacheReadPer1k: 0.000015,
      cacheWritePer1k: 0.0003,
      cacheWrite5mPer1k: 0.0004,
      cacheWrite30mPer1k: 0.0005,
      cacheWrite1hPer1k: 0.0006,
      cacheWrite12hPer1k: 0.0007,
      reasoningPer1k: 0.0008,
      tiers: [{
        fromInputTokens: 32_000,
        inputPer1k: 0.0003,
        outputPer1k: 0.0012,
        cacheReadPer1k: 0.00003,
        cacheWritePer1k: 0.0006,
        cacheWrite5mPer1k: 0.0007,
        cacheWrite30mPer1k: 0.0008,
        cacheWrite1hPer1k: 0.0009,
        cacheWrite12hPer1k: 0.001,
        reasoningPer1k: 0.0011,
      }],
      currency: 'USD',
      billingCurrency: 'CNY',
    }

    expect(toAuthored(canonical, 'per1k')).toEqual(canonical)
  })

  it('writes a currency-only label without inventing a zero rate in either form', () => {
    expect(toAuthored({ currency: 'USD' }, 'per1k')).toEqual({ currency: 'USD' })
    expect(toAuthored({ currency: 'USD' }, 'per1m'))
      .toEqual({ unit: 'per1m', rates: {}, currency: 'USD' })
  })

  it('writes form B with unit per1k without scaling its rates', () => {
    expect(toAuthored(per1k(0.0025, 0.01), 'rates-per1k'))
      .toEqual({ unit: 'per1k', rates: { input: 0.0025, output: 0.01 } })
  })

  it('writes the per-1M form with all optional rates and tier fields', () => {
    expect(toAuthored(ratesOf(FULL_RATES), 'per1m')).toEqual(FULL_RATES)
  })

  it('rewrites a changed rate instead of returning the original block', () => {
    const original = { inputPer1k: 0.0025, outputPer1k: 0.01 }
    const authored = toAuthored(per1k(0.003, 0.01), 'per1k', original)

    expect(authored).toEqual({ inputPer1k: 0.003, outputPer1k: 0.01 })
    expect(authored).not.toBe(original)
  })

  it('rewrites when the original omits a rate the next block declares', () => {
    const authored = toAuthored(per1k(0.1, 0.2), 'per1k', { inputPer1k: 0.1 })

    expect(authored).toEqual({ inputPer1k: 0.1, outputPer1k: 0.2 })
  })

  it('returns the original by identity when it still expresses the tiered price', () => {
    const original = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }
    expect(toAuthored(ratesOf(original), 'per1k', original)).toBe(original)
  })

  it('rewrites when the original sets a different tier boundary', () => {
    const original = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      tiers: [{ fromInputTokens: 100_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }
    const next = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }

    expect(toAuthored(next, 'per1k', original)).toEqual(next)
  })

  it('rewrites when the original sets a different tier rate at the same boundary', () => {
    const original = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }
    const next = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.006, outputPer1k: 0.015 }],
    }

    expect(toAuthored(next, 'per1k', original)).toEqual(next)
  })

  it('rewrites when the original declares a different number of tiers', () => {
    const original = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }
    expect(toAuthored(per1k(0.0025, 0.01), 'per1k', original))
      .toEqual({ inputPer1k: 0.0025, outputPer1k: 0.01 })
  })

  it('carries the original currency labels into the rewritten form', () => {
    const original = { inputPer1k: 0.003, outputPer1k: 0.01, currency: 'CNY', billingCurrency: 'USD' }
    const authored = toAuthored(per1k(0.004, 0.01), 'per1m', original)

    expect(authored).toMatchObject({ currency: 'CNY', billingCurrency: 'USD' })
  })
})

describe('pricingFormProblem refuses malformed form-B blocks', () => {
  it('accepts an absent pricing block', () => {
    expect(pricingFormProblem(undefined)).toBeUndefined()
  })

  it('refuses a pricing label that is not an object', () => {
    expect(pricingFormProblem('per1k', 'the model "chat" pricing'))
      .toBe('the model "chat" pricing must be an object')
    expect(pricingFormProblem(null)).toMatch(/must be an object/)
    expect(pricingFormProblem([])).toMatch(/must be an object/)
  })

  it('refuses a rates label that is not an object', () => {
    expect(pricingFormProblem({ unit: 'per1m', rates: 42 })).toMatch(/\.rates must be an object/)
    expect(pricingFormProblem({ unit: 'per1m', rates: null })).toMatch(/\.rates must be an object/)
    expect(pricingFormProblem({ unit: 'per1m', rates: [] })).toMatch(/\.rates must be an object/)
  })

  it('refuses a block with neither input nor output rate', () => {
    expect(pricingFormProblem({ unit: 'per1m', rates: {} }))
      .toBe('pricing.rates.input must be a non-negative finite number')
  })

  it('refuses a negative optional rate in the rates block', () => {
    expect(pricingFormProblem({ unit: 'per1m', rates: { input: 2.5, output: 10, cacheWrite12h: -1 } }))
      .toBe('pricing.rates.cacheWrite12h must be a non-negative finite number')
  })

  it('refuses tiers that are not a list', () => {
    expect(pricingFormProblem({ unit: 'per1m', rates: { input: 1, output: 2, tiers: 7 } }))
      .toBe('pricing.rates.tiers must be a list')
  })

  it('refuses a non-object tier and names its position', () => {
    const block = { unit: 'per1m', rates: { input: 1, output: 2 } }
    const withTiers = (tiers: unknown) => ({ ...block, rates: { ...block.rates, tiers } })

    expect(pricingFormProblem(withTiers(['nope']))).toBe('pricing.rates.tiers[0] must be an object')
    expect(pricingFormProblem(withTiers([null]))).toBe('pricing.rates.tiers[0] must be an object')
    expect(pricingFormProblem(withTiers([{ fromInputTokens: 0, input: 1, output: 2 }, []])))
      .toBe('pricing.rates.tiers[1] must be an object')
  })

  it('refuses a tier missing or mis-typing a required rate', () => {
    const withTier = (tier: unknown) => ({
      unit: 'per1m',
      rates: { input: 1, output: 2, tiers: [tier] },
    })

    expect(pricingFormProblem(withTier({ input: 1, output: 2 })))
      .toBe('pricing.rates.tiers[0] needs fromInputTokens, input and output rates')
    expect(pricingFormProblem(withTier({ fromInputTokens: -1, input: 1, output: 2 })))
      .toBe('pricing.rates.tiers[0] needs fromInputTokens, input and output rates')
    expect(pricingFormProblem(withTier({ fromInputTokens: 0, input: 1, output: 'free' })))
      .toBe('pricing.rates.tiers[0] needs fromInputTokens, input and output rates')
  })

  it('refuses a negative optional tier rate', () => {
    expect(pricingFormProblem({
      unit: 'per1m',
      rates: {
        input: 1,
        output: 2,
        tiers: [{ fromInputTokens: 0, input: 1, output: 2, cacheWrite12h: -1 }],
      },
    })).toBe('pricing.rates.tiers[0].cacheWrite12h must be a non-negative finite number')
  })

  it('accepts a well-formed tier with unit-free rates', () => {
    expect(pricingFormProblem({
      unit: 'per1m',
      rates: {
        input: 2.5,
        output: 10,
        tiers: [{ fromInputTokens: 200_000, input: 5, output: 15, cacheRead: 2.5 }],
      },
    })).toBeUndefined()
  })
})

describe('parseModelPricing throws the diagnostics it validates', () => {
  it('throws the form diagnostic with the caller label', () => {
    expect(() => parseModelPricing({ unit: 'per1G', rates: { input: 2.5, output: 10 } }, 'the model "chat" pricing'))
      .toThrow('the model "chat" pricing.unit must be "per1k" or "per1m"')
  })

  it('throws the structural diagnostic for a non-object block', () => {
    expect(() => parseModelPricing([], 'the model "chat" pricing'))
      .toThrow('the model "chat" pricing must be an object')
  })

  it('returns an accepted rates block by identity', () => {
    const block = { unit: 'per1m' as const, rates: { input: 2.5, output: 10 } }
    expect(parseModelPricing(block)).toBe(block)
  })

  it('refuses a negative legacy rate and names the field', () => {
    expect(() => parseModelPricing({ inputPer1k: -1, outputPer1k: 0 }, 'the model "chat" pricing'))
      .toThrow('the model "chat" pricing.inputPer1k must be a non-negative finite number')
  })

  it('refuses a legacy tier with an invalid required rate', () => {
    expect(() => parseModelPricing({
      inputPer1k: 0,
      outputPer1k: 0,
      tiers: [{ fromInputTokens: 0, inputPer1k: 0, outputPer1k: -1 }],
    }, 'the model "chat" pricing'))
      .toThrow('the model "chat" pricing.tiers[0] needs fromInputTokens, inputPer1k and outputPer1k rates')
  })

  it('returns an accepted legacy block by identity', () => {
    const block = {
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      cacheReadPer1k: 0.00025,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
    }
    expect(parseModelPricing(block)).toBe(block)
  })
})

describe('the bundle refuses a partial or non-object pricing block', () => {
  it('refuses a cache block that is not a mapping', () => {
    expect(() => buildRegistryBundle(source([{ ...MODEL, cache: 42 as never }]), SIGNER))
      .toThrow(/needs a "cache" mapping/)
  })

  it('refuses a pricing block that declares only one of input and output', () => {
    expect(() => buildRegistryBundle(source([{ ...MODEL, pricing: { inputPer1k: 0.0025 } }]), SIGNER))
      .toThrow(/needs pricing.inputPer1k and pricing.outputPer1k together/)
  })

  it('accepts a form-B tiered pricing block through the producer', () => {
    const bundle = buildRegistryBundle(source([{
      ...MODEL,
      pricing: { unit: 'per1m', rates: { input: 2.5, output: 10, tiers: [{ fromInputTokens: 200_000, input: 5, output: 15 }] } } as never,
    }]), SIGNER, { issuedAt: NOW })

    expect(bundle.models[0]?.pricing).toEqual({
      unit: 'per1m',
      rates: { input: 2.5, output: 10, tiers: [{ fromInputTokens: 200_000, input: 5, output: 15 }] },
    })
  })
})

describe('a persisted document refuses a malformed envelope', () => {
  const document = buildRegistryBundle(source(), SIGNER, { issuedAt: NOW })

  it.each([
    ['format', { format: 2 }],
    ['algorithm', { alg: 'RSA' }],
    ['issuedAt', { issuedAt: 'soon' }],
    ['expiresAt', { expiresAt: 'later' }],
    ['kid', { kid: '' }],
    ['signature', { signature: 42 }],
  ] as const)('refuses a document with an invalid %s', (_name, override) => {
    expect(isRegistryBundleDocument({ ...document, ...override })).toBe(false)
  })

  it('migrates a legacy signed row whose content digest matches', () => {
    const legacy = { ...document, contentDigest: registryDocumentDigest(document) }
    const checked = checkRegistryDocument(legacy)

    expect(checked).toMatchObject({ ok: true, migrated: true })
    expect(checked.document?.signature).toBe('')
    expect(checked.document?.contentDigest).toBe(legacy.contentDigest)
  })
})
