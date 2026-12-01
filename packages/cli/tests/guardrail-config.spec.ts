// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { defaultConfig, guardrailConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * D-C06-2 / D-C06-3 / D-C06-8: a guardrail mode the product cannot honour is a
 * startup failure, never a silent downgrade.
 *
 * `redact` was renamed `revise`; `block-and-review` waits for the review queue;
 * a category the detector set cannot produce is a typo, not a new policy.
 */

beforeAll(async () => {
  await initI18n('en')
})

/** Capture the startup error a call raised. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('expected a StartupError')
}

describe('the guardrail configuration', () => {
  it('accepts the shipped modes and defaults to monitor', () => {
    const resolved = guardrailConfig({ ...defaultConfig(), guardrail: {} }, '/tmp/gateway.config.yaml')
    expect(resolved?.mode).toBe('monitor')
    expect(resolved?.reasoning).toBe('monitor')
  })

  it('refuses the retired redact mode and names revise', () => {
    const error = startupError(() => guardrailConfig({
      ...defaultConfig(),
      guardrail: { mode: 'redact' },
    }, '/tmp/gateway.config.yaml'))
    expect(error.diagnostic.cause).toContain('revise')
    expect(error.diagnostic.next).toContain('revise')
  })

  it('refuses block-and-review until the review queue exists', () => {
    const error = startupError(() => guardrailConfig({
      ...defaultConfig(),
      guardrail: { mode: 'block-and-review' },
    }, '/tmp/gateway.config.yaml'))
    expect(error.diagnostic.cause).toContain('D-C06-4')
  })

  it('refuses the retired `redact` spelling in every config position', () => {
    for (const guardrail of [
      { mode: 'redact' },
      { categories: { pii: 'redact' } },
      { tenants: { acme: { mode: 'redact' } } },
      { tenants: { acme: { categories: { pii: 'redact' } } } },
    ]) {
      const error = startupError(() => guardrailConfig({ ...defaultConfig(), guardrail }, '/tmp/gateway.config.yaml'))
      expect(error.diagnostic.cause).toContain('renamed to "revise"')
    }
  })

  it('refuses a category name outside the family grammar', () => {
    const error = startupError(() => guardrailConfig({
      ...defaultConfig(),
      guardrail: { categories: { 'Not A Family': 'block' } },
    }, '/tmp/gateway.config.yaml'))
    expect(error.diagnostic.cause).toContain('Not A Family')
    expect(error.diagnostic.expected).toContain('lowercase letters')
  })

  it('accepts a family the rule pack may add, because the pack owns the set', () => {
    const resolved = guardrailConfig({
      ...defaultConfig(),
      guardrail: { categories: { credentials: 'block' } },
    }, '/tmp/gateway.config.yaml')
    expect(resolved?.categories).toEqual({ credentials: 'block' })
  })

  it('resolves a tenant override over the category default', () => {
    const resolved = guardrailConfig({
      ...defaultConfig(),
      guardrail: {
        mode: 'monitor',
        categories: { pii: 'revise' },
        tenants: { acme: { categories: { secret: 'block' } } },
      },
    }, '/tmp/gateway.config.yaml')
    expect(resolved?.mode).toBe('monitor')
    expect(resolved?.categories).toEqual({ pii: 'revise' })
    expect(resolved?.tenants.acme?.categories).toEqual({ secret: 'block' })
  })

  it('refuses a mode inside a tenant policy that the build does not support', () => {
    const error = startupError(() => guardrailConfig({
      ...defaultConfig(),
      guardrail: { tenants: { acme: { mode: 'enforce' } } },
    }, '/tmp/gateway.config.yaml'))
    expect(error.diagnostic.cause).toContain('enforce')
  })

  it('refuses a negative window', () => {
    const error = startupError(() => guardrailConfig({
      ...defaultConfig(),
      guardrail: { windowSize: -1 },
    }, '/tmp/gateway.config.yaml'))
    expect(error.diagnostic.cause).toContain('window')
  })
})
