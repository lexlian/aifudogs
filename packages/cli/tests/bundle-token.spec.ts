// SPDX-License-Identifier: Apache-2.0
/**
 * The bundle client's bearer token has one home per deployment: an explicit
 * transport setting when present, otherwise the console login credential the
 * control plane already accepts. A local deployment must not repeat its secret
 * just to open the signed bundle stream.
 */

import { afterEach, describe, expect, it } from 'vitest'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import { bundleTokenOf } from '../src/serve.ts'

const NAME = 'AIFUDOGS_TEST_BUNDLE_TOKEN'
const CONFIG_PATH = '/tmp/gateway.config.yaml'

const saved = process.env[NAME]
const savedAdmin = process.env.AIFUDOGS_CONTROL_ADMIN_KEY

afterEach(() => {
  if (saved === undefined) delete process.env[NAME]
  else process.env[NAME] = saved
  if (savedAdmin === undefined) delete process.env.AIFUDOGS_CONTROL_ADMIN_KEY
  else process.env.AIFUDOGS_CONTROL_ADMIN_KEY = savedAdmin
})

function config(bundle: Record<string, unknown>, control: Record<string, unknown> = {}): CliConfig {
  return { gatewayBundle: { url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream', ...bundle }, controlPlane: control } as CliConfig
}

describe('the bundle client credential', () => {
  it('uses an explicit inline token ahead of every fallback', () => {
    process.env[NAME] = 'from-env'
    const result = bundleTokenOf(config({
      token: 'inline', tokenEnv: NAME,
    }, { login: { principal: 'bootstrap', credential: 'from-login' } }), CONFIG_PATH)
    expect(result).toBe('inline')
  })

  it('resolves tokenEnv both as a variable name and as a ${NAME} reference', () => {
    process.env[NAME] = 'from-env'
    expect(bundleTokenOf(config({ tokenEnv: NAME }), CONFIG_PATH)).toBe('from-env')
    expect(bundleTokenOf(config({ tokenEnv: `\${${NAME}}` }), CONFIG_PATH)).toBe('from-env')
  })

  it('reuses the console login credential when no transport token is set', () => {
    process.env[NAME] = 'from-env'
    const result = bundleTokenOf(config({}, {
      login: { principal: 'bootstrap', credential: `\${${NAME}}` },
    }), CONFIG_PATH)
    expect(result).toBe('from-env')
  })

  it('accepts the control-plane admin key as the last resolved source', () => {
    process.env.AIFUDOGS_CONTROL_ADMIN_KEY = 'from-admin'
    expect(bundleTokenOf(config({}), CONFIG_PATH)).toBe('from-admin')
  })

  it('names every accepted source when none resolves', () => {
    delete process.env.AIFUDOGS_CONTROL_ADMIN_KEY
    let error: unknown
    try {
      bundleTokenOf(config({ tokenEnv: 'AIFUDOGS_TEST_UNSET_TOKEN' }), CONFIG_PATH)
    } catch (cause) {
      error = cause
    }
    expect(error).toBeInstanceOf(StartupError)
    const diagnostic = (error as StartupError).diagnostic
    expect(diagnostic.cause).toBe('the gatewayBundle token is not configured')
    expect(diagnostic.expected).toContain('controlPlane.login.credential')
    expect(diagnostic.received).toBe('AIFUDOGS_TEST_UNSET_TOKEN')
    expect(diagnostic.next).toContain('reuse the console login credential')
  })
})
