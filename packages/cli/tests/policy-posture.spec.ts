// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { policyPosture } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import { startGateway } from '../src/serve.ts'

/**
 * The policy posture (D66).
 *
 * A deployment that forgets to configure policy must not silently become an
 * unprotected gateway on a network listener. The posture is resolved before
 * anything binds; a loopback or an explicit `mode: "off"` is the recorded
 * exception, and both are visible.
 */

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-posture-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A config with the smallest credential family that can serve. */
function config(overrides: Partial<CliConfig> = {}): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    apiKeys: [{ key: 'sk-gw-posture-test', tenant: 'dev', principalId: 'developer', roles: ['admin'] }],
    ...overrides,
  }
}

describe('the policy posture resolver (D66)', () => {
  it('allows an unpoliced loopback listener', () => {
    expect(policyPosture(config(), '127.0.0.1')).toBe('unpoliced')
    expect(policyPosture(config(), 'localhost')).toBe('unpoliced')
  })

  it('refuses an unpoliced network listener', () => {
    expect(() => policyPosture(config(), '0.0.0.0')).toThrow(StartupError)
    try {
      policyPosture(config(), '0.0.0.0')
    } catch (error) {
      expect((error as StartupError).diagnostic.stage).toBe('policy')
    }
  })

  it('accepts an explicit opt-out on a network listener', () => {
    expect(policyPosture(config({ policy: { mode: 'off' } }), '0.0.0.0')).toBe('unpoliced')
  })

})

describe('the startup path honours the posture (D66)', () => {
  it('refuses to start unpoliced on a network listener', async () => {
    const directory = await workspace()
    // A valid identity family, so the posture is the first defect: plaintext
    // `apiKeys` are themselves refused on a non-loopback listener (D31), and
    // that identity refusal should win.
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({ version: 1, org: { orgId: 'dev' }, keys: [] }))
    await expect(startGateway({
      config: {
        host: '0.0.0.0',
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        identityFile,
      },
      configPath: join(directory, 'gateway.config.yaml'),
    })).rejects.toMatchObject({ diagnostic: { stage: 'policy' } })
  })

  it('starts unpoliced on loopback and reports the posture', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: config({ dataDir: directory, ledger: join(directory, 'usage.jsonl') }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())
    const response = await globalThis.fetch(`${gateway.base}/admin/api/status`)
    expect(response.status).toBe(200)
    const snapshot = await response.json() as { policy: { posture: string } }
    expect(snapshot.policy.posture).toBe('unpoliced')
  })
})
