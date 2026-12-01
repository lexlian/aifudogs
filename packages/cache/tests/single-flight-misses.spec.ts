// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { SingleFlight } from '@aifudogs/gateway-cache'

/**
 * Single-flight when the leader does not simply succeed (D-C5).
 *
 * Two rules the main suite does not exercise: a failed leader releases the key
 * so the next caller leads, and a leader that has already been superseded
 * cannot release the record that replaced it.
 */

/** A hand-cranked clock for the injectable deadline. */
function fakeClock() {
  let nextHandle = 1
  const timers = new Map<number, () => void>()
  return {
    setTimeoutFn: (fn: () => void, _ms: number): unknown => {
      const handle = nextHandle++
      timers.set(handle, fn)
      return handle
    },
    clearTimeoutFn: (handle: unknown): void => {
      timers.delete(handle as number)
    },
    /** Fire every still-pending deadline, as if the timeout elapsed. */
    fireDeadlines: (): void => {
      const pending = [...timers.values()]
      timers.clear()
      for (const fn of pending) fn()
    },
    pending: (): number => timers.size,
  }
}

describe('single-flight when a leader fails or is superseded (D-C5)', () => {
  it('releases the key on a leader failure so the next caller leads', async () => {
    const flight = new SingleFlight<number>()
    const leader = flight.begin('k')
    if (leader.role !== 'leader') throw new Error('expected a leader')
    const follower = flight.begin('k')
    if (follower.role !== 'follower') throw new Error('expected a follower')
    leader.fail(new Error('the provider failed'))
    // The failure is published as absence, not propagated as a cached answer.
    expect(await follower.result).toBeUndefined()
    expect(flight.size()).toBe(0)
    expect(flight.begin('k').role).toBe('leader')
  })

  it('does not release a newer leader when a superseded one completes', async () => {
    const flight = new SingleFlight<number>()
    const stale = flight.begin('k')
    if (stale.role !== 'leader') throw new Error('expected a leader')
    stale.fail(new Error('superseded'))
    const current = flight.begin('k')
    if (current.role !== 'leader') throw new Error('expected a fresh leader')
    const follower = flight.begin('k')
    if (follower.role !== 'follower') throw new Error('expected a follower')
    // The stale leader's late completion must not drop the live record.
    stale.complete(1)
    expect(flight.size()).toBe(1)
    current.complete(2)
    expect(await follower.result).toBe(2)
    expect(flight.size()).toBe(0)
  })

  it('counts the keys in flight', () => {
    const flight = new SingleFlight<number>()
    expect(flight.size()).toBe(0)
    const first = flight.begin('a')
    flight.begin('b')
    expect(flight.size()).toBe(2)
    if (first.role !== 'leader') throw new Error('expected a leader')
    first.complete(1)
    expect(flight.size()).toBe(1)
  })
})

describe('single-flight deadline releases the key', () => {
  it('frees a stuck leader at the follower deadline so the next caller leads', async () => {
    const clock = fakeClock()
    const flight = new SingleFlight<number>({
      timeoutMs: 30_000,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    })
    const leader = flight.begin('k')
    if (leader.role !== 'leader') throw new Error('expected a leader')
    const follower = flight.begin('k')
    if (follower.role !== 'follower') throw new Error('expected a follower')
    expect(flight.size()).toBe(1)
    // The leader never completes: it is a hung upstream.
    expect(clock.pending()).toBe(1)

    // Fire the follower's injected deadline.
    clock.fireDeadlines()

    // The abandoned follower resolves with absence and must dispatch on its own.
    expect(await follower.result).toBeUndefined()
    // Handshake-style property: the key is released and the next caller leads.
    expect(flight.size()).toBe(0)
    expect(flight.begin('k').role).toBe('leader')
  })

  it('a stale deadline release cannot drop a record that replaced the joined one', async () => {
    const clock = fakeClock()
    const flight = new SingleFlight<number>({
      timeoutMs: 30_000,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    })
    const firstLeader = flight.begin('k')
    if (firstLeader.role !== 'leader') throw new Error('expected a leader')
    const follower = flight.begin('k')
    if (follower.role !== 'follower') throw new Error('expected a follower')

    // Supersede the joined record synchronously, before the follower's
    // promise-resolution microtask runs (so its timer is still armed).
    firstLeader.fail(new Error('superseded'))
    const secondLeader = flight.begin('k')
    if (secondLeader.role !== 'leader') throw new Error('expected a fresh leader')

    // The old follower's deadline fires late. Its release must be identity-
    // checked: it joined the FIRST record, so it may not delete the SECOND.
    clock.fireDeadlines()
    expect(await follower.result).toBeUndefined()
    expect(flight.size()).toBe(1)
    expect(flight.begin('k').role).toBe('follower')
    secondLeader.complete(2)
    expect(flight.size()).toBe(0)
  })
})
