// SPDX-License-Identifier: Apache-2.0
/**
 * The two startup refusals that keep the async closing path honest (D9, D10).
 *
 * D9 is a resolver gate: a full-payload record is ~2 MiB and `AuditChain`
 * retains every entry, so a deferred queue bound would not bound memory.
 * D10 belongs to the composition root, where the export timer is armed: a
 * zero interval would ship evidence only at drain and look healthy until then.
 * Both must be named `StartupError`s, never clamped or silently downgraded.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { auditDurabilityConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import { startGateway } from '../src/serve.ts'
import type { CliConfig } from '../src/config.ts'

const temporary: string[] = []
beforeAll(async () => {
  await initI18n('en')
})
afterEach(async () => {
  while (temporary.length > 0) await rm(temporary.pop()!, { recursive: true, force: true })
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-closing-gates-'))
  temporary.push(directory)
  return directory
}

describe('the async closing-path startup gates', () => {
  it('refuses async durability with full_payload (D9)', () => {
    const refusal = (): unknown => auditDurabilityConfig(
      { audit: { durability: 'async', mode: 'full_payload' } },
      '/config',
      'full_payload',
    )
    expect(refusal).toThrow(StartupError)
    try {
      refusal()
    } catch (error) {
      expect(error).toBeInstanceOf(StartupError)
      expect((error as StartupError).diagnostic.expected).toContain('metadata_only')
      expect((error as StartupError).diagnostic.received).toContain('full_payload')
    }
  })

  it('accepts the bounded async profile with metadata_only', () => {
    const resolved = auditDurabilityConfig(
      { audit: { durability: 'async', mode: 'metadata_only' } },
      '/config',
      'metadata_only',
    )
    expect(resolved).toMatchObject({ durability: 'async', backpressure: 'drop-tail' })
  })

  it('refuses an export without a timer when durability is async (D10)', async () => {
    const directory = await workspace()
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [{
        key: 'sk-gw-gates', tenant: 'dev', principalId: 'developer',
        virtualModels: ['grp_all'], operations: ['chat:complete'],
      }],
      audit: {
        durability: 'async',
        export: { driver: 'ndjson', url: 'http://127.0.0.1:1/audit', intervalMs: 0 },
      },
    }
    await expect(startGateway({ config, configPath: join(directory, 'gateway.config.yaml') }))
      .rejects.toMatchObject({
        name: 'StartupError',
        diagnostic: { stage: 'audit', expected: 'a positive number of milliseconds' },
      })
  }, 20_000)
})
