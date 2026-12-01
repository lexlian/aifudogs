// SPDX-License-Identifier: Apache-2.0
/**
 * A local deployment has one operator credential. The console sign-in pair is
 * also a loopback bearer on the control-plane API and the gateway bundle
 * stream, which is what lets the data plane omit `gatewayBundle.token`.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { GATEWAY_BUNDLE_STREAM_PATH } from '@aifudogs/gateway-distribution'
import { startControlPlane } from '../src/control.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

describe('the loopback console credential on the bundle stream', () => {
  it('accepts the login credential as a bearer token', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-login-bearer-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const running = await startControlPlane({
      config: {
        host: '127.0.0.1',
        deployEnv: 'dev',
        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'example-dev' },
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          database: join(directory, 'control.sqlite'),
          adminToken: 'admin-secret',
          login: { principal: 'bootstrap', credential: 'console-secret' },
        },
      },
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => running.dispose())

    const url = `${running.base}${GATEWAY_BUNDLE_STREAM_PATH}`
    const withLogin = await fetch(url, { headers: { authorization: 'Bearer console-secret' } })
    expect(withLogin.status).not.toBe(401)
    expect(withLogin.status).toBeLessThan(400)

    const withAdmin = await fetch(url, { headers: { authorization: 'Bearer admin-secret' } })
    expect(withAdmin.status).toBeLessThan(400)
    const anonymous = await fetch(url)
    expect(anonymous.status).toBe(401)
  }, 20_000)
})
