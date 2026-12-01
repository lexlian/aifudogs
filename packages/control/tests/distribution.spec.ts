// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import type { ConfigBundle } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import { LiveAdminPolicy, PolicyDistributor } from '../src/distribution.ts'

/**
 * Policy distribution, control side (D37).
 *
 * One version counter, single-flight refresh, a subscriber per data plane, and
 * an atomic swap that a tampered bundle cannot perform.
 */

const signer = createHmacSigner('control-distribution')

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

const request = {
  subject: { principalId: 'admin', principalType: 'user' as const, scope: { orgId: 'acme' }, roles: [], attributes: {} },
  action: 'policy:read' as const,
  resource: { kind: 'policy' as const, id: 'acme', scope: { orgId: 'acme' }, attributes: {} },
  context: { at: new Date('2026-11-11T00:00:00Z') },
}

describe('the control-side distributor', () => {
  it('increments the version and notifies subscribers on every refresh', async () => {
    const distributor = new PolicyDistributor(async version => compilePolicyBundle(version, document(), signer))
    const seen: number[] = []
    const unsubscribe = distributor.subscribe(bundle => seen.push(bundle.version))
    const first = await distributor.refresh()
    const second = await distributor.refresh()
    expect(first.version).toBe(1)
    expect(second.version).toBe(2)
    expect(distributor.currentVersion()).toBe(2)
    expect(seen).toEqual([1, 2])
    unsubscribe()
    await distributor.refresh()
    expect(seen).toEqual([1, 2])
  })

  it('continues from a seeded revision and records each published one', async () => {
    // The revision outlives the process. A data plane caches the
    // last verified bundle and refuses one that is not newer, so a control
    // plane that restarted at 1 would leave every key edit unapplied.
    const published: number[] = []
    const distributor = new PolicyDistributor(
      async version => compilePolicyBundle(version, document(), signer),
      { initialVersion: 9, onPublished: (version) => { published.push(version) } },
    )
    expect((await distributor.refresh()).version).toBe(10)
    expect((await distributor.refresh()).version).toBe(11)
    expect(published).toEqual([10, 11])
    expect(distributor.currentVersion()).toBe(11)
  })

  it('joins a refresh already in flight', async () => {
    let compiles = 0
    const distributor = new PolicyDistributor(async (version) => {
      compiles++
      await new Promise(resolve => setTimeout(resolve, 5))
      return compilePolicyBundle(version, document(), signer)
    })
    const [left, right] = await Promise.all([distributor.refresh(), distributor.refresh()])
    expect(left.version).toBe(1)
    expect(right.version).toBe(1)
    expect(compiles).toBe(1)
  })

  it('swaps atomically and refuses a tampered bundle', async () => {
    const initial = compilePolicyBundle(1, document(), signer)
    const live = new LiveAdminPolicy(await PolicyEvaluator.create(initial, { signer }))
    expect(live.authorize(request).allowed).toBe(true)

    const next = compilePolicyBundle(2, document(), signer)
    await live.swap(next, signer)
    expect(live.authorize(request).allowed).toBe(true)

    const tampered: ConfigBundle = { ...compilePolicyBundle(3, document(), signer), config: {} }
    await expect(live.swap(tampered, signer)).rejects.toThrow()
    // The previous evaluator is still the one deciding.
    expect(live.authorize(request).allowed).toBe(true)
  })
})
