// SPDX-License-Identifier: Apache-2.0
/**
 * `deploymentConfig.logging` — the §10 contract of structured-logging-design.md.
 *
 * Logging is deployment policy, never a node-local fact: the section lives in
 * the strict six-key document, is validated before the listener binds, and is
 * copied onto the flat runtime `CliConfig` by the same `DEPLOYMENT_KEYS` loop
 * that carries `observability` and `pricing`. A bad bound is a named startup
 * failure, never a silent clamp. There are no secrets
 * in the section, so `config dump` must not redact any of it.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  defaultConfig,
  defaultConfigDocument,
  documentOfConfig,
  dumpConfigYaml,
  loadConfig,
  redactConfig,
  validateGatewayConfigDocument,
} from '../src/config.ts'
import type { GatewayConfigDocument } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

beforeAll(async () => {
  await initI18n('en')
})

const CONFIG_PATH = '/tmp/gateway.config.yaml'
const DEFAULT_LOGGING = defaultConfigDocument().deploymentConfig.logging as Record<string, unknown>

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-logging-config-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A six-key document whose logging section is replaced, everything else defaulted. */
function documentWith(logging: unknown): GatewayConfigDocument {
  const document = defaultConfigDocument()
  return { ...document, deploymentConfig: { ...document.deploymentConfig, logging } }
}

/** A §10 section with one dotted field replaced. */
function loggingWith(field: string, value: unknown): Record<string, unknown> {
  const section = structuredClone(DEFAULT_LOGGING) as Record<string, unknown>
  const parts = field.split('.')
  let cursor = section
  for (const part of parts.slice(0, -1)) cursor = cursor[part] as Record<string, unknown>
  cursor[parts.at(-1)!] = value
  return section
}

/** Capture the startup error a synchronous call raised. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

/** Validate the document with one logging field changed, and return its error. */
function rejected(field: string, value: unknown): StartupError {
  return startupError(() => validateGatewayConfigDocument(
    documentWith(loggingWith(field, value)), CONFIG_PATH,
  ))
}

describe('the logging section in the six-key document', () => {
  it('exposes the full §10 section through defaultConfig()', () => {
    expect(defaultConfig().logging).toEqual({
      level: 'info',
      format: 'auto',
      file: {
        enabled: false,
        path: 'logs/gateway.ndjson',
        rotation: { maxBytes: 104_857_600, maxDays: 1, retentionDays: 14 },
        queue: { maxBufferedRecords: 10_000, maxBufferedBytes: 16_777_216, dropPolicy: 'drop-oldest' },
      },
      shutdown: { flushTimeoutMs: 3_000 },
      budgets: {
        maxStringChars: 512,
        maxDepth: 4,
        maxArrayItems: 32,
        maxStackChars: 2_048,
        maxRecordBytes: 65_536,
      },
    })
    expect(defaultConfigDocument().deploymentConfig.logging).toBeDefined()
  })

  it('flattens a valid custom section onto the runtime config', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, [
      'bootstrap:',
      '  instanceId: logging-instance',
      'deploymentConfig:',
      '  logging:',
      '    level: debug',
      '    format: json',
      '    file:',
      '      enabled: true',
      '      path: logs/custom.ndjson',
      '      rotation:',
      '        maxBytes: 2048',
      '        maxDays: 2',
      '        retentionDays: 7',
      '      queue:',
      '        maxBufferedRecords: 100',
      '        maxBufferedBytes: 4096',
      '        dropPolicy: drop-oldest',
      '    shutdown:',
      '      flushTimeoutMs: 5000',
      '    budgets:',
      '      maxStringChars: 256',
      '      maxDepth: 3',
      '      maxArrayItems: 16',
      '      maxStackChars: 1024',
      '      maxRecordBytes: 8192',
      '',
    ].join('\n'))

    const loaded = loadConfig(path)
    expect(loaded.found).toBe(true)
    expect(loaded.config.logging).toEqual({
      level: 'debug',
      format: 'json',
      file: {
        enabled: true,
        path: 'logs/custom.ndjson',
        rotation: { maxBytes: 2_048, maxDays: 2, retentionDays: 7 },
        queue: { maxBufferedRecords: 100, maxBufferedBytes: 4_096, dropPolicy: 'drop-oldest' },
      },
      shutdown: { flushTimeoutMs: 5_000 },
      budgets: {
        maxStringChars: 256,
        maxDepth: 3,
        maxArrayItems: 16,
        maxStackChars: 1_024,
        maxRecordBytes: 8_192,
      },
    })
    // The same DEPLOYMENT_KEYS loop rebuilds the section for `config dump`.
    expect(documentOfConfig(loaded.config).deploymentConfig.logging).toEqual(loaded.config.logging)
  })
})

describe('logging validation', () => {
  it('rejects an invalid level with the accepted values and a next step', () => {
    const error = rejected('level', 'trace')
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toContain('deploymentConfig.logging.level')
    expect(error.diagnostic.expected).toBe('debug, info, warn, error')
    expect(error.diagnostic.received).toBe('"trace"')
    expect(error.diagnostic.next).toContain('deploymentConfig.logging.level')
  })

  it('rejects an invalid format', () => {
    const error = rejected('format', 'terminal')
    expect(error.diagnostic.cause).toContain('deploymentConfig.logging.format')
    expect(error.diagnostic.expected).toBe('auto, pretty, json')
    expect(error.diagnostic.next).toContain('deploymentConfig.logging.format')
  })

  it('rejects a non-string file path', () => {
    const error = rejected('file.path', 7)
    expect(error.diagnostic.cause).toContain('deploymentConfig.logging.file.path')
    expect(error.diagnostic.expected).toContain('logs/gateway.ndjson')
    expect(error.diagnostic.received).toBe('7')
    expect(error.diagnostic.next).toContain('deploymentConfig.logging.file.path')
  })

  it('rejects a non-boolean file switch', () => {
    const error = rejected('file.enabled', 'yes')
    expect(error.diagnostic.cause).toContain('deploymentConfig.logging.file.enabled')
    expect(error.diagnostic.expected).toBe('true or false')
  })

  it('rejects non-positive and non-integer rotation, queue and budget values', () => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['file.rotation.maxBytes', 0],
      ['file.rotation.maxDays', 1.5],
      ['file.rotation.retentionDays', -1],
      ['file.queue.maxBufferedRecords', 0],
      ['file.queue.maxBufferedBytes', 0.5],
      ['budgets.maxStringChars', 0],
      ['budgets.maxDepth', 1.5],
      ['budgets.maxArrayItems', -3],
      ['budgets.maxStackChars', Number.NaN],
      ['budgets.maxRecordBytes', 0],
    ]
    for (const [field, value] of cases) {
      const error = rejected(field, value)
      expect(error.diagnostic.cause).toContain(`deploymentConfig.logging.${field}`)
      expect(error.diagnostic.expected).toBe('a positive integer')
      expect(error.diagnostic.next).toContain(`deploymentConfig.logging.${field}`)
    }
  })

  it('rejects the block drop policy instead of clamping it to drop-oldest', () => {
    const error = rejected('file.queue.dropPolicy', 'block')
    expect(error.diagnostic.cause).toContain('deploymentConfig.logging.file.queue.dropPolicy')
    expect(error.diagnostic.expected).toBe('drop-oldest')
    expect(error.diagnostic.received).toBe('"block"')
    expect(error.diagnostic.next).toContain('drop-oldest')
  })

  it('rejects a record-byte budget below a field budget', () => {
    const stringError = rejected('budgets.maxRecordBytes', 100)
    expect(stringError.diagnostic.cause).toContain('deploymentConfig.logging.budgets.maxRecordBytes')
    expect(stringError.diagnostic.expected).toContain('maxStringChars')
    expect(stringError.diagnostic.next).toContain('maxRecordBytes')

    const section = loggingWith('budgets.maxStringChars', 64)
    const budgets = section.budgets as Record<string, unknown>
    budgets.maxRecordBytes = 2_000
    budgets.maxStackChars = 2_048
    const stackError = startupError(() => validateGatewayConfigDocument(documentWith(section), CONFIG_PATH))
    expect(stackError.diagnostic.expected).toContain('maxStackChars')
  })

  it('rejects a flush timeout above the 10000 ms cap and accepts the cap', () => {
    const over = rejected('shutdown.flushTimeoutMs', 10_001)
    expect(over.diagnostic.cause).toContain('deploymentConfig.logging.shutdown.flushTimeoutMs')
    expect(over.diagnostic.expected).toContain('10000')
    expect(over.diagnostic.next).toContain('10000')

    const zero = rejected('shutdown.flushTimeoutMs', 0)
    expect(zero.diagnostic.expected).toBe('a positive integer')

    expect(() => validateGatewayConfigDocument(
      documentWith(loggingWith('shutdown.flushTimeoutMs', 10_000)), CONFIG_PATH,
    )).not.toThrow()
  })

  it('rejects unknown nested keys at every level of the section', () => {
    for (const field of [
      'unknown', 'file.unknown', 'file.rotation.unknown', 'file.queue.unknown',
      'shutdown.unknown', 'budgets.unknown',
    ]) {
      const error = rejected(field, true)
      expect(error.diagnostic.cause).toContain(`deploymentConfig.logging.${field}`)
      expect(error.diagnostic.received).toContain(`deploymentConfig.logging.${field}`)
      expect(error.diagnostic.next).toContain('remove the unknown key')
    }
  })
})

describe('the in-process alert interval (design §10)', () => {
  it('rejects zero, negative and non-integer intervals instead of clamping them', () => {
    for (const intervalSec of [0, -1, 1.5]) {
      let error: StartupError | undefined
      try {
        validateGatewayConfigDocument({
          ...defaultConfigDocument(),
          deploymentConfig: {
            ...defaultConfigDocument().deploymentConfig,
            observability: { alerts: { intervalSec } },
          },
        } as GatewayConfigDocument, CONFIG_PATH)
      } catch (caught) {
        error = caught as StartupError
      }
      expect(error).toBeInstanceOf(StartupError)
      expect(error?.diagnostic.cause).toContain('deploymentConfig.observability.alerts.intervalSec')
    }
  })

  it('accepts a positive integer interval', () => {
    expect(() => validateGatewayConfigDocument({
      ...defaultConfigDocument(),
      deploymentConfig: {
        ...defaultConfigDocument().deploymentConfig,
        observability: { alerts: { intervalSec: 5 } },
      },
    } as GatewayConfigDocument, CONFIG_PATH)).not.toThrow()
  })
})

describe('config dump and logging', () => {
  it('redacts nothing in the section — it holds no secrets', () => {
    const config = defaultConfig()
    const redacted = redactConfig(config)
    expect(redacted.logging).toEqual(config.logging)
    expect(JSON.stringify(redacted.logging)).not.toContain('[redacted]')
    expect(documentOfConfig(redacted).deploymentConfig.logging).toEqual(config.logging)
    expect(dumpConfigYaml(redacted)).toContain('path: logs/gateway.ndjson')
  })
})
