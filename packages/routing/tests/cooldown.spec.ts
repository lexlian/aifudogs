// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_COOLDOWN_MAX_MS,
  DEFAULT_COOLDOWN_WINDOW_MS,
  MemoryCooldownStore,
  TargetCooldown,
  cooldownTargetId,
} from '../src/index.ts'

/**
 * The per-target cooldown (D72).
 *
 * A 429 cools the target for its `Retry-After`; the next request avoids it and
 * the one after that sees it return once the window expires. The rule that
 * matters most is the negative one: a lone candidate is never cooled, because
 * benching the only target turns a provider's rate limit into an outage.
 */

/** A deterministic clock starting at a realistic epoch. */
function fakeClock(start = 1_700_000_000_000): { now: () => number; advance: (ms: number) => void } {
  let time = start
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms
    },
  }
}

const candidates = [{ id: 'openai:gpt-4o' }, { id: 'local:mlx-8b' }, { id: 'anthropic:claude' }]

describe('per-target cooldown (D72)', () => {
  it('cools a 429 for the provider Retry-After', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    const expiresAt = await cooldown.cool('openai:gpt-4o', { retryAfterMs: 5_000 })

    expect(expiresAt).toBe(clock.now() + 5_000)
    expect(await cooldown.isCooling('openai:gpt-4o')).toBe(true)
    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(5_000)
    expect(await cooldown.isCooling('local:mlx-8b')).toBe(false)
  })

  it('prefers the provider Retry-After over a configured window', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now, windowMs: 60_000 })

    await cooldown.cool('openai:gpt-4o', { retryAfterMs: 2_000, windowMs: 30_000 })

    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(2_000)
  })

  it('uses the default window when the provider sends no Retry-After', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    await cooldown.cool('openai:gpt-4o')

    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(DEFAULT_COOLDOWN_WINDOW_MS)
  })

  it('never shortens a cooldown that is already running', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    await cooldown.cool('openai:gpt-4o', { retryAfterMs: 120_000 })
    clock.advance(1_000)
    await cooldown.cool('openai:gpt-4o', { retryAfterMs: 1_000 })

    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(119_000)
  })

  it('drops a cooling target among several candidates', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    await cooldown.cool('local:mlx-8b', { retryAfterMs: 30_000 })

    const selectable = await cooldown.selectable(candidates)

    expect(selectable.map(candidate => candidate.id)).toEqual(['openai:gpt-4o', 'anthropic:claude'])
  })

  it('keeps a lone cooling candidate instead of benching the only target', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })
    const only = [candidates[1]!]

    await cooldown.cool(only[0]!.id, { retryAfterMs: 30_000 })

    expect(await cooldown.isCooling(only[0]!.id)).toBe(true)
    expect(await cooldown.selectable(only)).toBe(only)
  })

  it('keeps the original list when every candidate is cooling', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    await cooldown.cool(candidates[0]!.id, { retryAfterMs: 30_000 })
    await cooldown.cool(candidates[1]!.id, { retryAfterMs: 30_000 })

    const pair = [candidates[0]!, candidates[1]!]
    expect(await cooldown.selectable(pair)).toBe(pair)
  })

  it('restores an expired target with no probe request', async () => {
    const clock = fakeClock()
    const store = new MemoryCooldownStore({ now: clock.now })
    const cooldown = new TargetCooldown({ store, now: clock.now })

    await cooldown.cool('local:mlx-8b', { retryAfterMs: 30_000 })
    clock.advance(29_999)
    expect(await cooldown.selectable(candidates)).toHaveLength(2)

    clock.advance(1)
    expect(await cooldown.isCooling('local:mlx-8b')).toBe(false)
    expect(await cooldown.remainingMs('local:mlx-8b')).toBe(0)
    expect(await cooldown.selectable(candidates)).toHaveLength(3)
    expect(store.get('local:mlx-8b')).toBeNull()
  })

  it('releases a target early', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    await cooldown.cool('openai:gpt-4o', { retryAfterMs: 60_000 })
    await cooldown.release('openai:gpt-4o')

    expect(await cooldown.isCooling('openai:gpt-4o')).toBe(false)
    expect(await cooldown.selectable(candidates)).toHaveLength(3)
  })

  it('shares one store across two cooldown instances', async () => {
    const clock = fakeClock()
    const store = new MemoryCooldownStore({ now: clock.now })
    const nodeA = new TargetCooldown({ store, now: clock.now })
    const nodeB = new TargetCooldown({ store, now: clock.now })

    await nodeA.cool('openai:gpt-4o', { retryAfterMs: 10_000 })

    expect(await nodeB.isCooling('openai:gpt-4o')).toBe(true)
    expect(await nodeB.remainingMs('openai:gpt-4o')).toBe(10_000)

    await nodeB.release('openai:gpt-4o')
    expect(await nodeA.isCooling('openai:gpt-4o')).toBe(false)
  })

  it('caps a hostile Retry-After at the maximum window', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now })

    await cooldown.cool('openai:gpt-4o', { retryAfterMs: 24 * 60 * 60 * 1_000 })

    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(DEFAULT_COOLDOWN_MAX_MS)
  })

  it('honours a configured maximum below the shipped one', async () => {
    const clock = fakeClock()
    const cooldown = new TargetCooldown({ now: clock.now, maxWindowMs: 5_000 })

    await cooldown.cool('openai:gpt-4o', { windowMs: 60_000 })

    expect(await cooldown.remainingMs('openai:gpt-4o')).toBe(5_000)
  })

  it('clears every target this instance cooled', async () => {
    const clock = fakeClock()
    const store = new MemoryCooldownStore({ now: clock.now })
    const cooldown = new TargetCooldown({ store, now: clock.now })

    await cooldown.cool('openai:gpt-4o', { retryAfterMs: 30_000 })
    await cooldown.cool('local:mlx-8b', { retryAfterMs: 30_000 })
    await cooldown.clear()

    expect(store.size).toBe(0)
    expect(await cooldown.selectable(candidates)).toHaveLength(3)
  })

  it('builds the canonical provider:model target id', () => {
    expect(cooldownTargetId('openai', 'gpt-4o')).toBe('openai:gpt-4o')
  })
})
