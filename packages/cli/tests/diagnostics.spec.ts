// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { StartupError, renderDiagnostic } from '../src/diagnostics.ts'
import type { StartupDiagnostic } from '../src/diagnostics.ts'

/** Structured startup diagnostics: one fixture per failure class. */

beforeAll(async () => {
  await initI18n('en')
})

const fixtures: StartupDiagnostic[] = [
  {
    stage: 'config',
    cause: 'the configuration file is not valid JSON',
    path: '/etc/aifudogs/gateway.config.yaml',
    expected: 'a JSON object',
    received: 'Unexpected token',
    resolvedConfig: '/etc/aifudogs/gateway.config.yaml',
    next: 'aifudogs config check',
  },
  {
    stage: 'identity',
    cause: 'the identity file could not be loaded',
    expected: 'a version-1 local identity document',
    received: 'ENOENT',
    resolvedConfig: 'gateway.config.yaml',
    next: 'aifudogs keys list',
  },
  {
    stage: 'listen',
    cause: 'the gateway could not bind its listening socket',
    expected: '127.0.0.1:8080',
    received: 'EADDRINUSE',
    next: 'aifudogs serve --port 8081',
  },
  {
    stage: 'upstream',
    cause: 'the upstream did not answer',
    expected: 'an OpenAI-compatible /v1/models',
    received: 'ECONNREFUSED',
    next: 'aifudogs doctor',
  },
  {
    stage: 'ledger',
    cause: 'the ledger directory is not writable',
    path: '/var/lib/aifudogs',
    next: 'aifudogs doctor',
  },
  {
    stage: 'usage',
    cause: 'keys rotate/revoke needs --id',
    next: 'aifudogs keys list',
  },
]

describe('structured startup diagnostics', () => {
  for (const fixture of fixtures) {
    it(`carries the stage, cause, and next step for ${fixture.stage}`, () => {
      const error = new StartupError(fixture)
      expect(error.diagnostic).toBe(fixture)
      const rendered = renderDiagnostic(fixture)
      expect(rendered).toContain(`aifudogs: ${fixture.stage} failed`)
      expect(rendered).toContain(fixture.cause)
      expect(rendered).toContain(`next:       ${fixture.next}`)
      if (fixture.expected !== undefined) expect(rendered).toContain(`expected:   ${fixture.expected}`)
      if (fixture.received !== undefined) expect(rendered).toContain(`received:   ${fixture.received}`)
      if (fixture.resolvedConfig !== undefined) expect(rendered).toContain(`config:     ${fixture.resolvedConfig}`)
    })
  }
})
