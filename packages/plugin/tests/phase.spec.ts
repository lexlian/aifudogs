import { describe, expect, it } from 'vitest'
import {
  assertPhaseDeclaration,
  isPhase,
  PHASE_INVARIANTS,
  PHASE_ORDER,
  PHASES,
  PhaseOrderError,
  phaseOrder,
  requiresBefore,
  resolvePhaseOrder,
} from '@aifudogs/gateway-plugin'
import type { Phase } from '@aifudogs/gateway-plugin'

describe('the phase table', () => {
  it('publishes the documented slots and order numbers', () => {
    expect(PHASES).toEqual({
      request: 10,
      auth: 20,
      authorize: 25,
      egressGuard: 28,
      budget: 30,
      compress: 35,
      cacheLookup: 40,
      route: 70,
      upstream: 90,
      streamChunk: 100,
      complete: 110,
      audit: 120,
    })
  })

  it('orders the phases ascending', () => {
    const numbers = PHASE_ORDER.map(phase => phaseOrder(phase))
    expect(numbers).toEqual([...numbers].sort((left, right) => left - right))
  })

  it('derives an execution order that agrees with the published numbers', () => {
    expect(resolvePhaseOrder()).toEqual(PHASE_ORDER)
  })

  it('places egressGuard between authorize and budget', () => {
    // A blocked request must not reserve budget or spend CPU on compression
    // or cache keying.
    const order = resolvePhaseOrder()
    expect(order.indexOf('authorize')).toBeLessThan(order.indexOf('egressGuard'))
    expect(order.indexOf('egressGuard')).toBeLessThan(order.indexOf('budget'))
    expect(order.indexOf('egressGuard')).toBeLessThan(order.indexOf('compress'))
    expect(order.indexOf('egressGuard')).toBeLessThan(order.indexOf('cacheLookup'))
    expect(order.indexOf('egressGuard')).toBeLessThan(order.indexOf('route'))
  })

  it('records the documented invariants', () => {
    expect(requiresBefore('auth', 'authorize')).toBe(true)
    expect(requiresBefore('authorize', 'budget')).toBe(true)
    expect(requiresBefore('authorize', 'egressGuard')).toBe(true)
    expect(requiresBefore('egressGuard', 'budget')).toBe(true)
    expect(requiresBefore('egressGuard', 'upstream')).toBe(true)
    expect(requiresBefore('auth', 'budget')).toBe(true)
    expect(requiresBefore('auth', 'route')).toBe(true)
    expect(requiresBefore('auth', 'upstream')).toBe(true)
    expect(requiresBefore('budget', 'route')).toBe(true)
    expect(requiresBefore('budget', 'compress')).toBe(true)
    expect(requiresBefore('compress', 'cacheLookup')).toBe(true)
    expect(requiresBefore('cacheLookup', 'route')).toBe(true)
    expect(requiresBefore('request', 'auth')).toBe(true)
    expect(requiresBefore('route', 'budget')).toBe(false)
    expect(requiresBefore('cacheLookup', 'compress')).toBe(false)
    expect(requiresBefore('budget', 'egressGuard')).toBe(false)
  })

  it('names every phase in the invariants', () => {
    for (const invariant of PHASE_INVARIANTS) {
      expect(isPhase(invariant.before)).toBe(true)
      for (const after of invariant.after) {
        expect(isPhase(after)).toBe(true)
      }
    }
  })
})

describe('phase declarations', () => {
  it('accepts an ascending declaration', () => {
    expect(() => assertPhaseDeclaration('ok', ['auth', 'budget', 'route'])).not.toThrow()
  })

  it('rejects an empty declaration', () => {
    expect(() => assertPhaseDeclaration('empty', [])).toThrow(PhaseOrderError)
  })

  it('rejects an unknown phase', () => {
    expect(() => assertPhaseDeclaration('unknown', ['nope' as Phase])).toThrow(PhaseOrderError)
  })

  it('rejects a repeated phase', () => {
    expect(() => assertPhaseDeclaration('twice', ['auth', 'auth'])).toThrow(PhaseOrderError)
  })

  it('rejects a descending declaration', () => {
    expect(() => assertPhaseDeclaration('descending', ['budget', 'auth'])).toThrow(PhaseOrderError)
  })

  it('rejects a declaration that contradicts an invariant', () => {
    expect(() => assertPhaseDeclaration('inverted', ['upstream', 'route'])).toThrow(PhaseOrderError)
  })

  it('explains why the declaration was refused', () => {
    expect(() => assertPhaseDeclaration('inverted', ['upstream', 'route']))
      .toThrow(/must not follow/)
  })
})
