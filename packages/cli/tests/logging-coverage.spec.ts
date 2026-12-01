// SPDX-License-Identifier: Apache-2.0
/**
 * Full diagnostic coverage: every long-running CLI diagnostic
 * now flows through the facade. Command result output and operator narrative
 * stay on stdout and are deliberately out of scope.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { createDiagnostics } from '../src/logging-diagnostics.ts'
import { createRuntimeLogger } from '../src/logging-runtime.ts'
import { createLogger } from '../src/logging.ts'

function capture() {
  const out: string[] = []
  const err: string[] = []
  return {
    out, err,
    stdout: (line: string): void => { out.push(line) },
    stderr: (line: string): void => { err.push(line) },
  }
}

/**
 * `flush()` is deadline-bounded by design (AP8: a stuck sink never blocks
 * shutdown forever), so on a loaded runner it can return before the file
 * sink's serialized write has landed. Poll for the complete records instead
 * of reading the mirror at an arbitrary instant.
 */
async function readRecords(path: string, minimum = 1): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 10_000
  let last = 'no complete record'
  while (Date.now() < deadline) {
    try {
      const lines = (await readFile(path, 'utf8')).trim().split('\n').filter(line => line.length > 0)
      const records = lines.map(line => JSON.parse(line) as Record<string, unknown>)
      if (records.length >= minimum) return records
      last = `${String(records.length)} of ${String(minimum)} records`
    } catch (error) {
      // A half-written NDJSON line is a legitimate transient state.
      last = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`timed out reading ${String(minimum)} record(s) from ${path} (last: ${last})`)
}

async function withMirror(
  logging: Record<string, unknown>,
  run: (logger: ReturnType<typeof createRuntimeLogger>, path: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'afd-logging-runtime-'))
  try {
    const config: CliConfig = {
      ...defaultConfig(),
      dataDir: directory,
      logging: { format: 'json', ...logging, file: { enabled: true, path: 'gateway.ndjson' } },
    }
    const logger = createRuntimeLogger(config)
    await run(logger, join(directory, 'gateway.ndjson'))
    await logger.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe('diagnostic channel (design §15)', () => {
  it('emits a canonical record through its fallback before a logger is installed', () => {
    const cap = capture()
    const channel = createDiagnostics(cap)
    channel.diagnostic('error', { type: 'cache', event: 'write-dropped', dropped: 2 })
    expect(cap.err).toHaveLength(1)
    expect(JSON.parse(cap.err[0] ?? '')).toMatchObject({
      type: 'cache', event: 'write-dropped', dropped: 2,
      level: 'error', component: 'gateway.runtime', v: 1,
    })
  })

  it('routes diagnostics to an installed logger and back to fallback after retire', () => {
    const fallback = capture()
    const installed = capture()
    const channel = createDiagnostics(fallback)
    const logger = createLogger({ ...installed, format: 'json' })
    channel.install(logger)
    channel.diagnostic('error', { type: 'audit', event: 'backlog-high' })
    expect(installed.err).toHaveLength(1)
    expect(fallback.err).toHaveLength(0)
    channel.retire(logger)
    channel.diagnostic('error', { type: 'audit', event: 'backlog-high' })
    expect(fallback.err).toHaveLength(1)
  })

  it('does not clear a newer logger when an older one retires', () => {
    const first = capture()
    const second = capture()
    const channel = createDiagnostics({ stdout: () => undefined, stderr: () => undefined })
    const a = createLogger({ ...first, format: 'json' })
    const b = createLogger({ ...second, format: 'json' })
    channel.install(a)
    channel.install(b)
    channel.retire(a)
    channel.diagnostic('error', { type: 'telemetry', event: 'ship-failed' })
    expect(second.err).toHaveLength(1)
    expect(first.err).toHaveLength(0)
  })
})

describe('runtime logger factory (design §15)', () => {
  it('mirrors diagnostics to the configured file with the canonical envelope', async () => {
    await withMirror({ level: 'info' }, async (logger, path) => {
      const channel = createDiagnostics(capture())
      channel.install(logger)
      channel.diagnostic('error', { type: 'cache', event: 'write-dropped', dropped: 3 })
      await logger.flush('test')
      expect((await readRecords(path)).at(-1)).toMatchObject({
        type: 'cache', event: 'write-dropped', dropped: 3,
        level: 'error', component: 'gateway.runtime', v: 1,
      })
    })
  })

  it('applies the configured minimum level to diagnostics', async () => {
    await withMirror({ level: 'warn' }, async (logger, path) => {
      const channel = createDiagnostics(capture())
      channel.install(logger)
      channel.diagnostic('info', { type: 'usage-ship', event: 'replayed', rows: 5 })
      channel.diagnostic('error', { type: 'usage-ship', event: 'failed' })
      await logger.flush('test')
      const records = await readRecords(path)
      expect(records.map(record => record.event)).toEqual(['failed'])
    })
  })
})
