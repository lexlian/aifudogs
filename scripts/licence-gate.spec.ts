// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for the licence allowlist.
 *
 * AP6 ownership: the licence gate owns the Apache-2.0 boundary for the whole
 * production closure — including the plugin runtime, which is reached only
 * through its adapter boundary. This spec owns the gate's proofs; it feeds the
 * pure allowlist logic synthetic packages and never imports the plugin runtime
 * directly.
 *
 * In the shape of `verify-rules.spec.ts`: the shipped closure must pass, and a
 * synthetic AGPL dependency reached transitively must fail — a gate nobody has
 * seen fail may be a no-op (a gate nobody has seen fail may be a no-op).
 */

import { describe, expect, it } from 'vitest'
import {
  checkLicenceBoundary,
  productionClosure,
  type LicenceSubject,
} from './verify-gateway-licence-allowlist.ts'

function subject(name: string, version: string, licence: string): LicenceSubject {
  return { name, version, licence }
}

describe('the shipped closure', () => {
  it('has no licence boundary violations', () => {
    expect(checkLicenceBoundary(productionClosure())).toEqual([])
  })
})

describe('the allowlist decision', () => {
  it('accepts an Apache-2.0 / MIT closure', () => {
    const closure = [
      subject('@example/root', '1.0.0', 'Apache-2.0'),
      subject('@example/middleware', '2.0.0', 'MIT'),
      subject('@example/leaf', '3.0.0', 'BSD-3-Clause'),
    ]
    expect(checkLicenceBoundary(closure)).toEqual([])
  })

  it('fails on a transitively reached AGPL package, naming the offender', () => {
    // The root and the intermediate are clean; only the leaf, reached through
    // their dependency edges, is AGPL. The gate must report the leaf itself.
    const closure = [
      subject('@example/root', '1.0.0', 'Apache-2.0'),
      subject('@example/middleware', '2.0.0', 'MIT'),
      subject('@example/agpl-leaf', '4.1.0', 'AGPL-3.0'),
    ]
    const violations = checkLicenceBoundary(closure)
    expect(violations).toHaveLength(2)
    for (const violation of violations) {
      expect(violation).toContain('@example/agpl-leaf@4.1.0')
      expect(violation).toContain('AGPL')
    }
  })

  it('fails on AGPL even when an allowed licence is also offered', () => {
    const violations = checkLicenceBoundary([
      subject('@example/dual', '1.0.0', 'MIT OR AGPL-3.0'),
    ])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('AGPL')
  })

  it('fails on SSPL and on a package with no declared licence', () => {
    const violations = checkLicenceBoundary([
      subject('@example/sspl', '1.0.0', 'SSPL-1.0'),
      subject('@example/unknown', '1.0.0', 'UNKNOWN'),
    ])
    expect(violations.some(violation => violation.includes('SSPL'))).toBe(true)
    expect(violations.some(violation => violation.includes('no declared licence'))).toBe(true)
  })
})
