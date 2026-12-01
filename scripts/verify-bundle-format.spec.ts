// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for `verify:bundle-format`. The gate reads two code homes and
 * two doc anchors, so every failure mode is exercised with in-memory sources:
 * a gate nobody has seen fail may be a no-op (a gate nobody has seen fail may be a no-op).
 */

import { describe, expect, it } from 'vitest'
import {
  checkBundleFormat,
  parseNumericConstant,
  type BundleFormatResult,
} from './verify-bundle-format.ts'

const AUDIT = 'packages/audit/src/gateway-bundle.ts'
const DISTRIBUTION = 'packages/distribution/src/gateway-bundle.ts'
const POLICY = 'packages/policy/src/compile.ts'
const DOC = 'docs/architecture.md'

/** The doc paragraph, with both anchors and the policy number. */
function docText(envelope: number, constant: number, policy = 1): string {
  return [
    'One signed `GatewayConfigBundle` (Ed25519, `formatVersion: ' + String(envelope) + '`).',
    'compiled policy is format ' + String(policy),
    'GATEWAY_BUNDLE_FORMAT = ' + String(constant),
    '',
  ].join('\n')
}

function files(overrides: Record<string, string> = {}): Map<string, string> {
  return new Map<string, string>([
    [AUDIT, 'export const GATEWAY_BUNDLE_FORMAT = 1\n'],
    [DISTRIBUTION, 'export const GATEWAY_BUNDLE_FORMAT = 1\n'],
    [POLICY, 'export const POLICY_FORMAT_VERSION = 1\n'],
    [DOC, docText(1, 1)],
    ...Object.entries(overrides),
  ])
}

function result(overrides: Record<string, string> = {}): BundleFormatResult {
  return checkBundleFormat(files(overrides))
}

describe('the constant reader', () => {
  it('reads a numeric declaration', () => {
    expect(parseNumericConstant('export const FOO = 3\n', 'FOO')).toBe(3)
  })

  it('reads a declaration with a type annotation', () => {
    expect(parseNumericConstant('export const FOO: number = 3\n', 'FOO')).toBe(3)
  })

  it('ignores a mention in a comment', () => {
    expect(parseNumericConstant('// export const FOO = 3\n', 'FOO')).toBeNull()
  })

  it('refuses a non-numeric declaration', () => {
    expect(parseNumericConstant("export const FOO = '1'\n", 'FOO')).toBeNull()
  })
})

describe('the bundle format gate', () => {
  it('passes when the two homes and the docs agree', () => {
    const outcome = result()
    expect(outcome.problems).toEqual([])
    expect(outcome.value).toBe(1)
  })

  it('fails when one code home bumps the format on its own', () => {
    const outcome = result({ [DISTRIBUTION]: 'export const GATEWAY_BUNDLE_FORMAT = 2\n' })
    expect(outcome.problems.some(problem => problem.includes('not equal across its homes'))).toBe(true)
  })

  it('fails when the documented prose number drifts from the code', () => {
    const outcome = result({ [DOC]: docText(2, 1) })
    expect(outcome.problems.some(problem => problem.includes('documented as 2'))).toBe(true)
  })

  it('fails when the doc names a different constant', () => {
    const outcome = result({ [DOC]: docText(1, 7) })
    expect(outcome.problems.some(problem => problem.includes('documented as 7'))).toBe(true)
  })

  it('fails when a doc anchor disappears', () => {
    const outcome = result({
      [DOC]: 'One signed `GatewayConfigBundle` (Ed25519, `formatVersion: 1`).\ncompiled policy is format 1\n',
    })
    expect(outcome.problems.some(problem => problem.includes('no anchor for'))).toBe(true)
  })

  it('fails when a code home disappears', () => {
    const outcome = result({ [AUDIT]: '// the constant was deleted\n' })
    expect(outcome.problems.some(problem => problem.includes('no numeric GATEWAY_BUNDLE_FORMAT'))).toBe(true)
  })

  it('checks the compiled-policy number against its own owner, not the envelope', () => {
    // The policy format moving must not be reported as an envelope drift…
    const moved = result({ [POLICY]: 'export const POLICY_FORMAT_VERSION = 2\n' })
    expect(moved.problems.some(problem => problem.includes('not equal across its homes'))).toBe(false)
    expect(moved.problems.some(problem => problem.includes('compiled-policy format version is documented as 1'))).toBe(true)

    // …and the envelope moving must not be reported as a policy drift.
    const envelope = result({
      [AUDIT]: 'export const GATEWAY_BUNDLE_FORMAT = 2\n',
      [DISTRIBUTION]: 'export const GATEWAY_BUNDLE_FORMAT = 2\n',
      [DOC]: docText(2, 2),
    })
    expect(envelope.problems).toEqual([])
  })
})
