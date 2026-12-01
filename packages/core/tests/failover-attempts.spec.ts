// SPDX-License-Identifier: Apache-2.0
/**
 * The failover attempt record has one home in core: its metadata key,
 * its typed reader and the one hop rule. The ledger consumes the same rule.
 */

import { describe, expect, it } from 'vitest'
import {
  FAILOVER_ATTEMPTS,
  UsageAccumulator,
  attemptsOf,
  hopsOf,
} from '../src/usage.ts'
import type { UsageAttempt } from '../src/usage.ts'

const ok: UsageAttempt = { model: 'm', provider: 'p', outcome: 'ok' }
const error: UsageAttempt = { model: 'm', provider: 'p', outcome: 'error', errorCode: 'server' }

describe('the failover attempt seam', () => {
  it('owns one stable metadata key', () => {
    expect(FAILOVER_ATTEMPTS).toBe('gateway.failover.attempts')
  })

  it('reads typed attempts without inventing facts', () => {
    const attempts: readonly UsageAttempt[] = [error, ok]
    expect(attemptsOf(new Map([[FAILOVER_ATTEMPTS, attempts]]))).toBe(attempts)
    expect(attemptsOf(undefined)).toEqual([])
    expect(attemptsOf(new Map())).toEqual([])
    expect(attemptsOf(new Map([[FAILOVER_ATTEMPTS, 'not an array']]))).toEqual([])
  })

  it('defines hops as transitions made, clamped at zero (§9 Q1)', () => {
    expect(hopsOf([])).toBe(0)
    expect(hopsOf(undefined)).toBe(0)
    expect(hopsOf([ok])).toBe(0)
    expect(hopsOf([error, ok])).toBe(1)
    expect(hopsOf([error, error])).toBe(1)
    expect(hopsOf([error, error, ok])).toBe(2)
    expect(hopsOf([error, error, error])).toBe(2)
  })

  it('settles the ledger through the same hop rule, including zero attempts', () => {
    const identity = { requestId: 'req-1', tenant: 'acme', model: 'm' }
    expect(new UsageAccumulator().settle(identity).failoverCount).toBe(0)

    const allFail = new UsageAccumulator()
    allFail.recordAttempt(error)
    allFail.recordAttempt(error)
    expect(allFail.settle(identity).failoverCount).toBe(hopsOf([error, error]))

    // An explicit count remains authoritative (an older producer may supply
    // one); the derived rule is only the fallback.
    expect(new UsageAccumulator().settle({ ...identity, failoverCount: 7 }).failoverCount).toBe(7)
  })
})
