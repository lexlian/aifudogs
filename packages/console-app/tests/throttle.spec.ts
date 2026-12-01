// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createThrottle } from '../src/app/throttle.ts'

/** A deterministic clock: no real timers, no drift. */
function harness() {
  let now = 0
  let next = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  return {
    clock: {
      now: () => now,
      set: (fn: () => void, delay: number) => {
        const id = next++
        pending.set(id, { at: now + delay, fn })
        return id
      },
      clear: (handle: unknown) => { pending.delete(handle as number) },
    },
    advance(ms: number): void {
      now += ms
      for (const [id, task] of [...pending]) {
        if (task.at <= now) {
          pending.delete(id)
          task.fn()
        }
      }
    },
  }
}

describe('the live-refresh throttle', () => {
  it('runs the first event immediately and collapses a burst into one refresh', () => {
    const { clock, advance } = harness()
    const throttle = createThrottle(10_000, clock)
    let calls = 0
    for (let i = 0; i < 50; i++) throttle.trigger(() => { calls++ })
    expect(calls).toBe(1)

    advance(10_000)
    expect(calls).toBe(2)
    throttle.dispose()
  })

  it('never queues more than one trailing refresh per window', () => {
    const { clock, advance } = harness()
    const throttle = createThrottle(10_000, clock)
    let calls = 0
    throttle.trigger(() => { calls++ })
    // Stay inside the 10 s window (90 × 100 ms) so no leading call can fire.
    for (let i = 0; i < 90; i++) {
      advance(100)
      throttle.trigger(() => { calls++ })
    }
    advance(10_000)
    expect(calls).toBe(2)
    advance(10_000)
    expect(calls).toBe(2)
    throttle.dispose()
  })

  it('cancels a pending trailing refresh on dispose', () => {
    const { clock, advance } = harness()
    const throttle = createThrottle(10_000, clock)
    let calls = 0
    throttle.trigger(() => { calls++ })
    throttle.trigger(() => { calls++ })
    throttle.dispose()
    advance(60_000)
    expect(calls).toBe(1)
  })
})
