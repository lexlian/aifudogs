// SPDX-License-Identifier: Apache-2.0
/**
 * The SIGTERM deadline.
 *
 * `SIGTERM` used to await drain and dispose with no overall bound, so a large
 * audit backlog kept the process alive long past the grace window `/drain`
 * advertises. The helper is tested with an injected timer and `exit`, so the
 * deadline is deterministic and the runner is never killed.
 */

import { describe, expect, it } from 'vitest'
import { shutdownWithDeadline } from '../src/shutdown.ts'

/** A timer that fires synchronously, so the deadline is certain to win. */
const immediateTimer = (fn: () => void) => {
  fn()
  return { clear: () => undefined }
}

/** A timer that never fires, so the work path is the only one that can win. */
const idleTimer = () => ({ clear: () => undefined })

describe('shutdownWithDeadline', () => {
  it('lets a backlog finish inside the window and never calls exit', async () => {
    const reports: string[] = []
    const exits: number[] = []
    let disposed = false

    const outcome = await shutdownWithDeadline({
      graceMs: 30_000,
      drain: async () => undefined,
      dispose: async () => { disposed = true },
      remainder: () => ({ records: 0, bytes: 0, dropped: 0 }),
      report: text => reports.push(text),
      exit: code => exits.push(code),
      setTimer: idleTimer,
    })

    expect(outcome).toBe('clean')
    expect(disposed).toBe(true)
    expect(exits).toEqual([])
    expect(reports).toEqual([])
  })

  it('stops at the deadline, reports the remainder and exits non-zero', async () => {
    const reports: string[] = []
    const exits: number[] = []
    let disposed = false

    const outcome = await shutdownWithDeadline({
      graceMs: 30_000,
      // A 10k-record audit backlog: the drain never settles.
      drain: () => new Promise(() => undefined),
      dispose: async () => { disposed = true },
      remainder: () => ({ records: 10_000, bytes: 2_048, dropped: 12 }),
      report: text => reports.push(text),
      exit: code => exits.push(code),
      setTimer: immediateTimer,
    })

    expect(outcome).toBe('timed-out')
    // The deadline wins the race, so dispose never runs and the exit is forced.
    expect(disposed).toBe(false)
    expect(exits).toEqual([1])
    const text = reports.join('\n')
    expect(text).toContain('30000 ms grace window')
    expect(text).toContain('10000 audit record(s) / 2048 B remain unwritten')
    expect(text).toContain('12 dropped')
  })

  it('treats a rejected drain as a failure and still exits', async () => {
    const reports: string[] = []
    const exits: number[] = []

    const outcome = await shutdownWithDeadline({
      graceMs: 30_000,
      drain: async () => { throw new Error('the ledger flush failed') },
      dispose: async () => undefined,
      remainder: () => ({ records: 0, bytes: 0, dropped: 0 }),
      report: text => reports.push(text),
      exit: code => exits.push(code),
      setTimer: idleTimer,
    })

    expect(outcome).toBe('failed')
    expect(exits).toEqual([1])
    expect(reports.join('\n')).toContain('the ledger flush failed')
  })
})
