// SPDX-License-Identifier: Apache-2.0
/**
 * The declared target-health contract.
 *
 * A target that declares `health.state=unhealthy` is not an ordering hint: it
 * is ineligible while any usable target exists, and a ring whose every target
 * is unhealthy is refused as a named `503 provider_unavailable` rather than
 * dialled. Degraded and unknown targets remain usable — a missing probe is not
 * an outage.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import { ModelRegistry, eligibleByHealth, isUnhealthy } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'

const providers: ModelProvider[] = [
  { id: 'sick', protocol: 'openai', baseUrl: 'http://sick.test/v1' },
  { id: 'well', protocol: 'openai', baseUrl: 'http://well.test/v1' },
  { id: 'wobbly', protocol: 'openai', baseUrl: 'http://wobbly.test/v1' },
]

const context = { tenant: 'acme' }

function registryOf(
  targets: ModelDescriptor['targets'],
  id = 'chat',
  virtualModels?: readonly { readonly id: string; readonly models: readonly { readonly model: string }[] }[],
): ModelRegistry {
  const models = [{ id, capabilities: ['chat'] as const, targets }]
  const registry = new ModelRegistry(models, { providers })
  if (virtualModels !== undefined) registry.applyBundle(models, { providers, virtualModels })
  return registry
}

describe('declared health is eligibility, not advice', () => {
  it('skips an unhealthy target when a healthy one exists, even at higher weight', () => {
    const registry = registryOf([
      { provider: 'sick', weight: 100, health: { state: 'unhealthy' } },
      { provider: 'well', weight: 1, health: { state: 'healthy' } },
    ])

    expect(registry.resolveCandidates('chat', context).map(candidate => candidate.provider)).toEqual(['well'])
    expect(registry.resolve('chat', context).provider).toBe('well')
  })

  it('refuses a single unhealthy target with a named 503', () => {
    const registry = registryOf([{ provider: 'sick', health: { state: 'unhealthy' } }])

    let error: unknown
    try {
      registry.resolve('chat', context)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(GatewayError)
    expect(error).toMatchObject({
      status: 503,
      code: 'unavailable',
      message: expect.stringContaining('provider_unavailable'),
      details: { code: 'provider_unavailable', model: 'chat', health: ['unhealthy'] },
    })
  })

  it('refuses every address form when all of its candidates are unhealthy', () => {
    const models = [
      { id: 'chat', capabilities: ['chat'] as const, targets: [{ provider: 'sick', health: { state: 'unhealthy' as const } }] },
      { id: 'other', capabilities: ['chat'] as const, targets: [{ provider: 'wobbly', health: { state: 'unhealthy' as const } }] },
    ]
    const registry = new ModelRegistry(models, { providers })
    registry.applyBundle(models, {
      providers,
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat' }, { model: 'other' }] }],
    })

    for (const address of ['grp_chat', 'sick/chat', 'wobbly/other']) {
      let error: unknown
      try {
        registry.resolveAddress(address, context)
      } catch (caught) {
        error = caught
      }
      expect(error, address).toMatchObject({
        status: 503,
        details: { code: 'provider_unavailable' },
      })
    }
  })

  it('keeps degraded and unknown targets eligible', () => {
    const registry = registryOf([
      { provider: 'sick', health: { state: 'unhealthy' } },
      { provider: 'wobbly', health: { state: 'degraded' } },
      { provider: 'well' },
    ])
    expect(registry.resolveCandidates('chat', context).map(candidate => candidate.provider))
      .toEqual(['wobbly', 'well'])
  })
})

describe('the shared health predicate', () => {
  it('names only the declared unhealthy state', () => {
    expect(isUnhealthy(undefined)).toBe(false)
    expect(isUnhealthy('healthy')).toBe(false)
    expect(isUnhealthy('degraded')).toBe(false)
    expect(isUnhealthy('unknown')).toBe(false)
    expect(isUnhealthy('unhealthy')).toBe(true)
  })

  it('drops every unhealthy candidate and preserves the input order', () => {
    const items = ['sick', 'well', 'wobbly', 'sick-again'] as const
    const states: Record<string, 'healthy' | 'unhealthy' | 'degraded'> = {
      sick: 'unhealthy', well: 'healthy', wobbly: 'degraded', 'sick-again': 'unhealthy',
    }
    expect(eligibleByHealth(items, item => states[item])).toEqual(['well', 'wobbly'])
    expect(eligibleByHealth(items, () => undefined)).toBe(items)
    expect(eligibleByHealth(items, () => 'unhealthy')).toEqual([])
  })
})
