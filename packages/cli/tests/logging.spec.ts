// SPDX-License-Identifier: Apache-2.0
/**
 * The structured-logging facade's contract, asserted through the production
 * path: real `emit` → bounded queue → drain → injected writers/sinks.
 *
 * Synchronization uses gates and explicit `flush()`/`close()`, never sleeps or
 * fake timers. The isolation register forbids spies, mocks and global stubs in
 * this lane, so every seam is injected through `LoggerOptions`.
 */

import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createConsoleSink,
  createFileSink,
  createLogger,
  emitLine,
  formatHuman,
  formatNdjson,
  normalizeError,
  redact,
} from '../src/logging.ts'
import type { LogInput, LogMetrics, LogRecord, LogSink } from '../src/logging.ts'

const FIXED = '2026-11-29T12:34:56.789Z'
const NOW = (): Date => new Date(FIXED)

function capture() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    stdout: (line: string): void => { out.push(line) },
    stderr: (line: string): void => { err.push(line) },
  }
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function base(overrides: Record<string, unknown> = {}): LogInput {
  return {
    level: 'info',
    type: 'diagnostic',
    component: 'gateway.runtime',
    event: 'test.event',
    ...overrides,
  } as LogInput
}

function made(overrides: Record<string, unknown> = {}): LogRecord {
  return {
    v: 1, ts: FIXED, level: 'info', type: 'diagnostic',
    component: 'gateway.runtime', event: 'test.event', ...overrides,
  } as LogRecord
}

function countingMetrics() {
  const dropped: Array<{ sink: string; reason: string }> = []
  const errors: string[] = []
  const gauge: Array<{ sink: string; bytes: number }> = []
  const flushes: Array<{ sink: string; ms: number }> = []
  const metrics: LogMetrics = {
    droppedTotal: labels => { dropped.push(labels) },
    queueBytes: (sink, bytes) => { gauge.push({ sink, bytes }) },
    sinkErrors: sink => { errors.push(sink) },
    flushMs: (sink, ms) => { flushes.push({ sink, ms }) },
  }
  return { metrics, dropped, errors, gauge, flushes }
}

async function withTemp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'afd-logging-'))
  try { await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

describe('NDJSON surface', () => {
  it('writes exactly one parseable line per emit and keeps flat access fields', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'auto' })
    logger.emit(base({
      type: 'access', component: 'gateway.http', event: 'request.completed',
      requestId: 'req-123', tenant: 'tenant-a', route: '/v1/chat/completions',
      status: 200, durationMs: 842.7, aborted: false, model: 'openai/gpt-4.1',
      phases: [{ plugin: 'auth', phase: 'admit', durationMs: 1.2, outcome: 'ok' }],
    }))
    await logger.flush('test')

    expect(cap.out).toHaveLength(1)
    expect(cap.err).toHaveLength(0)
    const parsed: Record<string, unknown> = JSON.parse(cap.out[0]!)
    expect(parsed).toMatchObject({
      v: 1, ts: FIXED, level: 'info', type: 'access', component: 'gateway.http',
      event: 'request.completed', requestId: 'req-123', tenant: 'tenant-a',
      route: '/v1/chat/completions', status: 200, durationMs: 842.7, aborted: false,
      model: 'openai/gpt-4.1',
    })
    expect(parsed.phases).toEqual([{ plugin: 'auth', phase: 'admit', durationMs: 1.2, outcome: 'ok' }])
    expect(cap.out[0]!.trim()).not.toMatch(/\u001b\[/)
  })

  it('selects pretty only for a TTY and never renders both formats', async () => {
    const pipe = capture()
    const pipeLogger = createLogger({ stdout: pipe.stdout, stderr: pipe.stderr, now: NOW, isTTY: false })
    pipeLogger.emit(base({ event: 'pipe.event' }))
    await pipeLogger.flush('test')
    expect(pipe.out).toHaveLength(1)
    expect(() => JSON.parse(pipe.out[0]!)).not.toThrow()

    const tty = capture()
    const ttyLogger = createLogger({ stdout: tty.stdout, stderr: tty.stderr, now: NOW, isTTY: true })
    ttyLogger.emit(base({ event: 'tty.event' }))
    await ttyLogger.flush('test')
    expect(tty.out).toHaveLength(1)
    expect(tty.out[0]).toMatch(/^12:34:56\.789 INFO   gateway\.runtime    tty\.event/)
    expect(() => JSON.parse(tty.out[0]!)).toThrow()
  })

  it('routes access/lifecycle/info/debug to stdout and problems to stderr', async () => {
    const cap = capture()
    const logger = createLogger({ level: 'debug', stdout: cap.stdout, stderr: cap.stderr, now: NOW })
    for (const [level, type, event] of [
      ['info', 'access', 'request.completed'],
      ['info', 'lifecycle', 'lifecycle.ready'],
      ['info', 'diagnostic', 'info.event'],
      ['debug', 'diagnostic', 'debug.event'],
      ['warn', 'diagnostic', 'warn.event'],
      ['error', 'diagnostic', 'error.event'],
      ['error', 'plugin_error', 'plugin.failed'],
      ['warn', 'alert', 'alert.fired'],
      ['warn', 'logging', 'logging.degraded'],
    ] as const) {
      logger.emit(base({ level, type, event }))
    }
    await logger.flush('test')

    expect(cap.out.map(line => JSON.parse(line).event)).toEqual([
      'request.completed', 'lifecycle.ready', 'info.event', 'debug.event',
    ])
    expect(cap.err.map(line => JSON.parse(line).event)).toEqual([
      'warn.event', 'error.event', 'plugin.failed', 'alert.fired', 'logging.degraded',
    ])
  })

  it('filters below the configured level before snapshotting', async () => {
    const cap = capture()
    const logger = createLogger({ level: 'warn', stdout: cap.stdout, stderr: cap.stderr, now: NOW })
    logger.emit(base({ level: 'debug', event: 'debug.event' }))
    logger.emit(base({ level: 'info', event: 'info.event' }))
    logger.emit(base({ level: 'warn', event: 'warn.event' }))
    logger.emit(base({ level: 'error', event: 'error.event' }))
    await logger.flush('test')
    expect(cap.out).toHaveLength(0)
    expect(cap.err.map(line => JSON.parse(line).event)).toEqual(['warn.event', 'error.event'])
  })
})

describe('human rendering', () => {
  it('renders the exact documented line with colour off', () => {
    const cap = capture()
    const sink = createConsoleSink({ ...cap, format: 'pretty', color: false })
    sink.write(made({
      type: 'access', component: 'gateway.http', event: 'request.completed',
      requestId: 'req-123', status: 200, durationMs: 842,
      model: 'openai/gpt-4.1', tenant: 'tenant-a',
    }))
    expect(cap.out).toEqual([
      '12:34:56.789 INFO   gateway.http       request.completed  requestId=req-123 status=200 842ms model=openai/gpt-4.1 tenant=tenant-a\n',
    ])
    expect(cap.err).toEqual([])
  })

  it('renders durations, errors, arrays, whitespace strings and requestId', () => {
    const line = formatHuman(made({
      level: 'error', requestId: 'req-9', status: 503, durationMs: 1234,
      data: {
        msg: 'two words',
        items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        error: normalizeError(Object.assign(new Error('budget unavailable'), { code: 'BUDGET_UNAVAILABLE' })),
      },
    }), false)
    expect(line).toContain('12:34:56.789 ERROR  gateway.runtime    test.event')
    expect(line).toContain('requestId=req-9')
    expect(line).toContain('1.23s')
    expect(line).toContain('[1, 2, 3, 4, 5, 6, 7, 8] [… +2]')
    expect(line).toContain('Error: budget unavailable (BUDGET_UNAVAILABLE)')
    expect(line).not.toMatch(/\u001b\[/)
  })

  it('never colourizes NDJSON even when colour is enabled', () => {
    const cap = capture()
    const sink = createConsoleSink({ ...cap, format: 'json', color: true })
    sink.write(made({ level: 'error', event: 'error.event' }))
    expect(cap.err).toHaveLength(1)
    expect(cap.err[0]!.trim()).not.toMatch(/\u001b\[/)
    expect(JSON.parse(cap.err[0]!).event).toBe('error.event')
    expect(formatNdjson(made())).toBe(JSON.stringify(made()))
  })
})

describe('redaction (§9)', () => {
  it('scrubs auth headers, sk-gw keys, tokens, URLs and nested payload canaries', async () => {
    const canaries = [
      'sk-gw-CANARY123456789',
      'ghp_CANARY123456789012345678901234567890',
      'canary-secret-value-9876543210',
      'canary-password-9876543210',
    ]
    const cap = capture()
    const health: string[] = []
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, healthWriter: line => health.push(line), now: NOW })
    logger.emit(base({
      msg: `provider call with sk-gw-CANARY123456789`,
      data: {
        headers: { authorization: `Bearer sk-gw-CANARY123456789`, cookie: `session=canary-secret-value-9876543210` },
        body: { prompt: 'canary-secret-value-9876543210' },
        nested: {
          apiKey: 'sk-gw-CANARY123456789',
          url: 'https://user:canary-password-9876543210@provider.example/v1?token=canary-secret-value-9876543210',
          token: canaries[2],
          password: canaries[3],
          github: canaries[1],
        },
      },
    }))
    await logger.flush('test')

    const all = [...cap.out, ...cap.err, ...health].join('\n')
    for (const canary of canaries) expect(all).not.toContain(canary)
    expect(all).toContain('[redacted]')

    const direct = JSON.stringify(redact(base({
      data: { deep: { token: 'canary-secret-value-9876543210', route: '/v1/chat' } },
    })))
    expect(direct).not.toContain('canary-secret-value-9876543210')
    expect(direct).toContain('/v1/chat')
  })

  it('normalizes errors and marks bounded truncation visibly', async () => {
    const err = Object.assign(new Error('budget unavailable'), {
      code: 'BUDGET_UNAVAILABLE',
      stack: `boom\n${'x'.repeat(3000)}`,
    })
    const normalized = normalizeError(err)
    expect(normalized.name).toBe('Error')
    expect(normalized.message).toBe('budget unavailable')
    expect(normalized.code).toBe('BUDGET_UNAVAILABLE')
    expect(normalized.stack).toHaveLength(2048)

    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW })
    logger.emit(base({ data: { error: err } }))
    await logger.flush('test')
    const parsed = JSON.parse(cap.out[0]!)
    expect(parsed.data.error.name).toBe('Error')
    expect(parsed.data.error.code).toBe('BUDGET_UNAVAILABLE')
    expect(parsed.data.error.stack).toHaveLength(2048)
    expect(parsed.data._truncated).toContain('data.error.stack')
  })
})

describe('bounded queues and sink isolation (G1)', () => {
  it('drops oldest under a full queue and reports metrics plus a health event', async () => {
    const written: string[] = []
    const sink: LogSink = { name: 'slow', write: record => { written.push(record.event) } }
    const counts = countingMetrics()
    const health: string[] = []
    const cap = capture()
    const logger = createLogger({
      level: 'debug', stdout: cap.stdout, stderr: cap.stderr, now: NOW,
      queue: { maxRecords: 1, maxBytes: 1_000_000 },
      sinks: [sink], metrics: counts.metrics,
      healthWriter: line => health.push(line), healthThrottleMs: 0,
    })

    logger.emit(base({ event: 'one' }))
    logger.emit(base({ event: 'two' }))
    logger.emit(base({ event: 'three' }))
    expect(logger.stats().droppedItems).toBeGreaterThanOrEqual(2)
    await logger.flush('test')

    expect(written).toEqual(['three'])
    expect(counts.dropped).toContainEqual({ sink: 'slow', reason: 'queue-full' })
    expect(counts.gauge.some(sample => sample.sink === 'slow')).toBe(true)
    expect(counts.flushes.some(sample => sample.sink === 'slow')).toBe(true)
    expect(health.join('\n')).toContain('logging.degraded')
    expect(health.join('\n')).toContain('queue-full')
  })

  it('does not delay emit for a blocked sink (handshake, not a timeout)', async () => {
    const started = gate()
    const release = gate()
    const sink: LogSink = {
      name: 'blocked',
      write(): void { started.resolve(); return release.promise as unknown as void },
    }
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink] })

    logger.emit(base({ event: 'blocked.event' }))
    expect(cap.out).toHaveLength(0) // emit returned before any I/O happened

    const flushing = logger.flush('test')
    await started.promise
    // The blocked sink has not finished; the independent console drain may
    // already have written its own line. Neither path waited on the other.
    release.resolve()
    await flushing
    expect(cap.out).toHaveLength(1)
  })

  it('isolates a throwing sink from the console and the other sinks', async () => {
    const good: string[] = []
    const counts = countingMetrics()
    const health: string[] = []
    const cap = capture()
    const logger = createLogger({
      stdout: cap.stdout, stderr: cap.stderr, now: NOW,
      sinks: [
        { name: 'bad', write(): void { throw new Error('kaboom') } },
        { name: 'good', write: record => { good.push(record.event) } },
      ],
      metrics: counts.metrics, healthWriter: line => health.push(line), healthThrottleMs: 0,
    })

    logger.emit(base({ event: 'isolated.event' }))
    await logger.flush('test')

    expect(good).toEqual(['isolated.event'])
    expect(cap.out.map(line => JSON.parse(line).event)).toEqual(['isolated.event'])
    expect(counts.errors).toContain('bad')
    expect(health.join('\n')).toContain('sink-error')
  })

  it('drains on close and always resolves even when a sink hangs', async () => {
    const started = gate()
    const release = gate()
    const delivered: string[] = []
    const first: LogSink = {
      name: 'first',
      write(record): void { delivered.push(record.event); started.resolve() },
    }
    const hanging: LogSink = {
      name: 'hanging',
      write(): void { return new Promise<void>(() => undefined) as unknown as void },
      flush: (): Promise<void> => new Promise<void>(() => undefined),
      close: (): Promise<void> => new Promise<void>(() => undefined),
    }
    const cap = capture()
    const logger = createLogger({
      stdout: cap.stdout, stderr: cap.stderr, now: NOW,
      flushTimeoutMs: 40, sinks: [first, hanging],
      healthWriter: () => undefined,
    })

    logger.emit(base({ event: 'drain-me' }))
    const closing = logger.close()
    await started.promise
    expect(delivered).toEqual(['drain-me'])
    release.resolve()
    await expect(closing).resolves.toBeUndefined()

    logger.emit(base({ event: 'after-close' }))
    await logger.flush('after')
    expect(delivered).toEqual(['drain-me'])
    expect(cap.out).toHaveLength(1)
  })
})

describe('file sink (G3)', () => {
  it('lazily opens, appends across a simulated restart and never throws', async () => {
    await withTemp(async dir => {
      const filePath = join(dir, 'logs', 'gateway.ndjson')
      const make = () => createFileSink({ path: filePath, maxBytes: 1_000_000, retentionDays: 7, maxDays: 3, now: NOW })
      const cap = capture()

      const first = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [make()] })
      first.emit(base({ event: 'first' }))
      await expect(first.flush('test')).resolves.toBeUndefined()
      await first.close()

      // The sink recovers the active day from the file's mtime on restart. Pin
      // it to the fixture day so a real wall-clock rollover does not silently
      // turn this append test into a rotation test (the sibling test below
      // deliberately pins a different day to prove rotation).
      await utimes(filePath, new Date(FIXED), new Date(FIXED))

      const second = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [make()] })
      second.emit(base({ event: 'second' }))
      await second.close()

      const lines = (await readFile(filePath, 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(2)
      expect(JSON.parse(lines[0]!).event).toBe('first')
      expect(JSON.parse(lines[1]!).event).toBe('second')
    })
  })

  it('rotates by size and rotates an old active file by UTC day', async () => {
    await withTemp(async dir => {
      const filePath = join(dir, 'logs', 'gateway.ndjson')
      const cap = capture()
      const logger = createLogger({
        stdout: cap.stdout, stderr: cap.stderr, now: NOW,
        sinks: [createFileSink({ path: filePath, maxBytes: 40, retentionDays: 7, maxDays: 5, now: NOW })],
      })

      for (const event of ['a', 'b', 'c']) {
        logger.emit(base({ event }))
        await logger.flush('test')
      }
      await logger.close()

      const names = await readdir(join(dir, 'logs'))
      expect(names).toContain('gateway.ndjson')
      expect(names.filter(name => /^gateway\.\d{4}-\d{2}-\d{2}/.test(name)).length).toBeGreaterThanOrEqual(2)
      for (const name of names) {
        const text = (await readFile(join(dir, 'logs', name), 'utf8')).trim()
        expect(text).not.toBe('')
        for (const line of text.split('\n')) expect(() => JSON.parse(line)).not.toThrow()
      }

      // A restart whose active file's mtime is a different UTC day archives it
      // under that day instead of appending a cross-day segment.
      const oldDay = '2026-11-28T10:00:00.000Z'
      await utimes(filePath, new Date(oldDay), new Date(oldDay))
      const restart = createLogger({
        stdout: cap.stdout, stderr: cap.stderr, now: NOW,
        sinks: [createFileSink({ path: filePath, maxBytes: 1_000_000, retentionDays: 7, maxDays: 5, now: NOW })],
      })
      restart.emit(base({ event: 'after-restart' }))
      await restart.close()
      expect(await readdir(join(dir, 'logs'))).toContain('gateway.2026-11-28.ndjson')
      expect((await readFile(filePath, 'utf8')).trim().split('\n')).toHaveLength(1)
    })
  })

  it('prunes whole segments beyond retentionDays and maxDays', async () => {
    await withTemp(async dir => {
      const logs = join(dir, 'logs')
      const filePath = join(logs, 'gateway.ndjson')
      await mkdir(logs, { recursive: true })
      // Anchor the ancient segment to the sink's fixed clock, never wall time:
      // a wall-clock date drifts past retentionDays while the fixed NOW does
      // not, silently skipping the retention branch (and dropping cli coverage).
      const ancient = new Date(NOW().getTime() - 30 * 86_400_000).toISOString().slice(0, 10)
      await writeFile(join(logs, `gateway.${ancient}.ndjson`), '{}\n')
      await writeFile(join(logs, 'gateway.2026-11-26.ndjson'), '{}\n')
      await writeFile(join(logs, 'gateway.2026-11-27.ndjson'), '{}\n')
      await writeFile(join(logs, 'gateway.2026-11-28.ndjson'), '{}\n')

      const cap = capture()
      const logger = createLogger({
        stdout: cap.stdout, stderr: cap.stderr, now: NOW,
        sinks: [createFileSink({ path: filePath, maxBytes: 1_000_000, retentionDays: 7, maxDays: 2, now: NOW })],
      })
      logger.emit(base({ event: 'kept' }))
      await logger.close()

      const names = await readdir(logs)
      expect(names).not.toContain(`gateway.${ancient}.ndjson`)
      expect(names).not.toContain('gateway.2026-11-26.ndjson')
      expect(names).toContain('gateway.2026-11-27.ndjson')
      expect(names).toContain('gateway.2026-11-28.ndjson')
      expect((await readFile(filePath, 'utf8')).trim().split('\n')).toHaveLength(1)
    })
  })

  it('swallows filesystem errors from write, flush and close, reporting them once', async () => {
    await withTemp(async dir => {
      const blockedPath = join(dir, 'logs')
      // A directory at the log path makes every append fail with EISDIR — a
      // deterministic filesystem fault without a platform-specific device.
      await mkdir(blockedPath)
      const cap = capture()
      const failures: unknown[] = []
      let report: () => void = () => undefined
      const reported = new Promise<void>(resolve => { report = resolve })
      const sink = createFileSink({
        path: blockedPath, maxBytes: 1_000_000, retentionDays: 7, maxDays: 2, now: NOW,
        onError: error => { failures.push(error); report() },
      })
      const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink] })
      logger.emit(base({ event: 'unwritable-1' }))
      logger.emit(base({ event: 'unwritable-2' }))
      await expect(logger.flush('test')).resolves.toBeUndefined()
      // The OS error arrives after `stream.write()` returns, so wait for the
      // one-shot report by handshake, not by a fixed sleep.
      await Promise.race([
        reported,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no degradation report')), 1_000)),
      ])
      await expect(sink.close()).resolves.toBeUndefined()
      expect((await stat(dir)).isDirectory()).toBe(true)
      // Visible once, never a silent loss and never a storm.
      expect(failures.length).toBe(1)
    })
  })
})

describe('legacy line adapter (design §15)', () => {
  it('preserves every flat wire key and adds only the canonical envelope', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'json' })
    emitLine(logger, 'error', {
      type: 'audit', event: 'backlog-high', buffered: 12, bufferedBytes: 4096,
      at: '2026-11-29T12:34:56.000Z',
    })
    await logger.flush('test')
    expect(cap.out).toHaveLength(0)
    expect(cap.err).toHaveLength(1)
    expect(JSON.parse(cap.err[0] ?? '')).toEqual({
      v: 1, ts: FIXED, level: 'error', type: 'audit',
      component: 'gateway.runtime', event: 'backlog-high',
      buffered: 12, bufferedBytes: 4096, at: '2026-11-29T12:34:56.000Z',
    })
  })

  it('routes info-level legacy lines to stdout and warns to stderr', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'json' })
    emitLine(logger, 'info', { type: 'usage-ship', event: 'replayed', rows: 500 })
    emitLine(logger, 'warn', { type: 'cache', event: 'backlog-high', buffered: 3 })
    await logger.flush('test')
    expect(JSON.parse(cap.out[0] ?? '')).toMatchObject({ type: 'usage-ship', event: 'replayed', rows: 500 })
    expect(JSON.parse(cap.err[0] ?? '')).toMatchObject({ level: 'warn', type: 'cache', buffered: 3 })
  })

  it('maps the facade-owned types to their canonical components', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'json' })
    emitLine(logger, 'info', { type: 'access', event: 'legacy' })
    emitLine(logger, 'warn', { type: 'alert', event: 'legacy' })
    emitLine(logger, 'error', { type: 'logging', event: 'legacy' })
    await logger.flush('test')
    expect(JSON.parse(cap.out[0] ?? '').component).toBe('gateway.http')
    expect(JSON.parse(cap.err[0] ?? '').component).toBe('gateway.alert')
    expect(JSON.parse(cap.err[1] ?? '').component).toBe('gateway.logging')
  })

  it('keeps an informational legacy line on stderr without mislabelling it', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'json' })
    emitLine(logger, 'info', {
      type: 'audit', event: 'trusted-prefix', stream: 'stderr', seq: 251,
    })
    await logger.flush('test')
    expect(cap.out).toHaveLength(0)
    expect(cap.err).toHaveLength(1)
    expect(JSON.parse(cap.err[0] ?? '')).toMatchObject({
      level: 'info', type: 'audit', event: 'trusted-prefix', stream: 'stderr', seq: 251,
    })
  })

  it('honours an explicit stdout hint on a warn line', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'json' })
    emitLine(logger, 'warn', { type: 'cache', event: 'notice', stream: 'stdout' })
    await logger.flush('test')
    expect(cap.out).toHaveLength(1)
    expect(cap.err).toHaveLength(0)
    expect(JSON.parse(cap.out[0] ?? '')).toMatchObject({ level: 'warn', event: 'notice', stream: 'stdout' })
  })

  it('ignores an unknown stream hint and falls back to severity routing', async () => {
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, format: 'json' })
    // Simulate an untyped caller passing a value outside the union.
    emitLine(logger, 'error', { type: 'cache', event: 'bad-hint', stream: 'nowhere' as 'stdout' })
    await logger.flush('test')
    expect(cap.out).toHaveLength(0)
    expect(cap.err).toHaveLength(1)
    expect(JSON.parse(cap.err[0] ?? '')).not.toHaveProperty('stream')
  })

  it('hides the routing hint from the human line', () => {
    const record = {
      v: 1 as const, ts: FIXED, level: 'info' as const, type: 'audit' as const,
      component: 'gateway.runtime' as const, event: 'window-boundary', stream: 'stderr',
      queryWindowDays: 7,
    } satisfies LogRecord
    const line = formatHuman(record, false)
    expect(line).toContain('INFO')
    expect(line).toContain('window-boundary')
    expect(line).not.toContain('stream=')
    expect(line).toContain('queryWindowDays=7')
  })
})
