// SPDX-License-Identifier: Apache-2.0
/**
 * Sampled drop logging.
 *
 * The deferred writer reports every refused record. The seam must keep the
 * counters while bounding the log: one line per interval with the accumulated
 * count, no per-record stack, and a flush so the tail is not silent. A write
 * failure that lost nothing is not overload and stays immediate.
 */

import { describe, expect, it } from 'vitest'
import { createAuditDropLog } from '../src/audit-rate-log.ts'
import type { AuditDropLine } from '../src/audit-rate-log.ts'

/** One reporter with a controllable clock and a recording sink. */
function harness(): {
  readonly lines: AuditDropLine[]
  readonly log: ReturnType<typeof createAuditDropLog>
  advance(ms: number): void
} {
  let now = 1_000
  const lines: AuditDropLine[] = []
  const log = createAuditDropLog({
    emit: line => lines.push(line),
    buffered: () => 9,
    intervalMs: 5_000,
    now: () => now,
  })
  return {
    lines,
    log,
    advance: (ms: number) => { now += ms },
  }
}

describe('createAuditDropLog', () => {
  it('emits the first drop immediately and then at most one line per interval', () => {
    const { lines, log, advance } = harness()

    log.record(new Error('buffer full'), 1)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ type: 'audit', event: 'records-dropped', dropped: 1, buffered: 9 })

    // Ten thousand more drops inside the window add no lines.
    for (let index = 0; index < 10_000; index++) log.record(new Error('buffer full'), 1)
    expect(lines).toHaveLength(1)
    expect(log.pending()).toBe(10_000)

    advance(5_000)
    log.record(new Error('buffer full'), 2)
    expect(lines).toHaveLength(2)
    // One line carries the whole window, including the drop that opened it.
    expect(lines[1]).toMatchObject({ dropped: 10_002, windowMs: 5_000 })
    expect(log.pending()).toBe(0)
  })

  it('keeps a write failure with nothing lost immediate', () => {
    const { lines, log } = harness()

    log.record(new Error('disk is read-only'), 0)
    log.record(new Error('disk is read-only'), 0)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ event: 'write-failed', dropped: 0, message: 'disk is read-only' })
  })

  it('flushes an accumulated tail on drain', () => {
    const { lines, log, advance } = harness()

    log.record(new Error('buffer full'), 1)
    advance(100)
    log.record(new Error('buffer full'), 4)
    expect(lines).toHaveLength(1)

    log.flush()
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatchObject({ dropped: 4, message: expect.stringContaining('reported at drain') })

    // Flushing with nothing pending is silent.
    log.flush()
    expect(lines).toHaveLength(2)
  })

  it('carries the writer message, never a stack', () => {
    const { lines, log } = harness()
    const error = new Error('the buffer is full')
    log.record(error, 3)

    const serialised = JSON.stringify(lines[0])
    expect(serialised).toContain('the buffer is full')
    expect(serialised).not.toContain('at ')
    expect(serialised).not.toContain('.ts:')
  })
})
