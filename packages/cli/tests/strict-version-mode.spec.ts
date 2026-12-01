// SPDX-License-Identifier: Apache-2.0
/** Strict-version mode resolution. */

import { describe, expect, it } from 'vitest'
import { StartupError } from '../src/diagnostics.ts'
import { resolveStrictVersionMode } from '../src/strict-version-mode.ts'

const override = { strict: false, updatedAt: '2026-11-25T10:00:00.000Z', updatedBy: 'alice' }

describe('strict-version mode resolution', () => {
  it('defaults dev off and test/prod on', () => {
    expect(resolveStrictVersionMode({ deployEnv: 'dev' })).toMatchObject({
      strictVersionMode: false, source: 'default', locked: false,
    })
    expect(resolveStrictVersionMode({ deployEnv: 'test' })).toMatchObject({
      strictVersionMode: true, source: 'default', locked: false,
    })
    expect(resolveStrictVersionMode({ deployEnv: 'prod' })).toMatchObject({
      strictVersionMode: true, source: 'prod-locked', locked: true,
    })
  })

  it('prefers a persisted override over the bootstrap value', () => {
    expect(resolveStrictVersionMode({ deployEnv: 'test', bootstrap: true, override })).toMatchObject({
      strictVersionMode: false, source: 'override', updatedBy: 'alice',
    })
  })

  it('uses the bootstrap value when no override exists', () => {
    expect(resolveStrictVersionMode({ deployEnv: 'dev', bootstrap: true })).toMatchObject({
      strictVersionMode: true, source: 'bootstrap',
    })
  })

  it('locks prod on and ignores a persisted off override', () => {
    const state = resolveStrictVersionMode({ deployEnv: 'prod', override })
    expect(state).toMatchObject({ strictVersionMode: true, source: 'prod-locked', locked: true })
    expect(state.updatedBy).toBeUndefined()
  })

  it('refuses prod with an explicit false', () => {
    expect(() => resolveStrictVersionMode({ deployEnv: 'prod', bootstrap: false })).toThrow(StartupError)
    expect(() => resolveStrictVersionMode({ deployEnv: 'prod', bootstrap: false })).toThrow(/cannot be off in prod/)
  })

  it('refuses off with two approvals', () => {
    expect(() => resolveStrictVersionMode({ deployEnv: 'test', bootstrap: false, approvals: 'two' }))
      .toThrow(/cannot be combined with approvals: two/)
  })
})
