// SPDX-License-Identifier: Apache-2.0
/**
 * Behavioural tests for the Cordis → structured-logging bridge
 * (structured-logging-design.md §4, §11 Wave 2, Appendix C).
 *
 * No spies, no sleeps: every observation is a writer injected into a real
 * Appendix C `Logger`, or a message recorded by a sibling Cordis exporter.
 * `logger.flush()` is a drain handshake, not a timing threshold.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createLogger } from '../src/logging.ts'
import { createLoggingExporter } from '../src/logging-bridge.ts'
import type { Exporter, Message } from '@aifudogs/cordis'
import type { LogInput, LogRecord, Logger } from '../src/logging.ts'

interface Harness {
  readonly stdout: string[]
  readonly stderr: string[]
  readonly logger: Logger
}

/** A real Appendix C logger with both streams and the health path injected. */
function harness(): Harness {
  const stdout: string[] = []
  const stderr: string[] = []
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    isTTY: false,
    stdout: (line: string) => { stdout.push(line) },
    stderr: (line: string) => { stderr.push(line) },
    healthWriter: (line: string) => { stderr.push(line) },
  })
  return { stdout, stderr, logger }
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    sn: 42,
    ts: 1_764_444_896_789,
    name: 'gateway.runtime',
    type: 'info',
    level: 2,
    args: ['hello %s', 'world'],
    ...overrides,
  }
}

function records(h: Harness): LogRecord[] {
  return [...h.stdout, ...h.stderr].map(line => JSON.parse(line) as LogRecord)
}

function findRecord(h: Harness, event: string): LogRecord {
  const record = records(h).find(candidate => candidate.event === event)
  if (record === undefined) {
    throw new Error(`no ${event} record in ${JSON.stringify([h.stdout, h.stderr])}`)
  }
  return record
}

/** A facade double used only where the *input* handed to `emit()` is the subject. */
function captureLogger(emit: (input: LogInput) => void): Logger {
  return {
    emit,
    flush: async () => {},
    close: async () => {},
    stats: () => ({ pendingRecords: 0, pendingBytes: 0, droppedItems: 0 }),
  }
}

interface CordisLoggerService {
  readonly exporters: Map<number, Exporter>
  exporter(exporter: Exporter): () => void
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
}

function serviceOf(ctx: Context): CordisLoggerService {
  return ctx.logger as unknown as CordisLoggerService
}

describe('createLoggingExporter', () => {
  it('hands the facade a fresh bounded snapshot, not the Cordis message', () => {
    const inputs: LogInput[] = []
    const exporter = createLoggingExporter(captureLogger(input => { inputs.push(input) }))
    const source = message()

    expect(() => exporter.export(source)).not.toThrow()
    expect(inputs).toHaveLength(1)
    const input = inputs[0]!
    expect(input).toEqual({
      level: 'info',
      type: 'diagnostic',
      component: 'gateway.runtime',
      event: 'cordis.info',
      msg: 'hello world',
      cordisSn: 42,
    })
    expect(input).not.toBe(source)
    expect(Object.hasOwn(input, 'v')).toBe(false)
    expect(Object.hasOwn(input, 'ts')).toBe(false)
  })

  it('maps all four Cordis levels to LogLevel with a stable per-level event', async () => {
    const h = harness()
    const exporter = createLoggingExporter(h.logger)
    const pairs = [
      ['error', 'error'], ['warn', 'warn'], ['info', 'info'], ['debug', 'debug'],
    ] as const

    for (const [type] of pairs) exporter.export(message({ type, args: [`from-${type}`] }))
    await h.logger.flush('test')

    expect(records(h)).toHaveLength(4)
    for (const [, level] of pairs) {
      const record = findRecord(h, `cordis.${level}`)
      expect(record.level).toBe(level)
      expect(record.cordisSn).toBe(42)
    }
    expect(findRecord(h, 'cordis.error').msg).toBe('from-error')
    expect(findRecord(h, 'cordis.warn').msg).toBe('from-warn')
    expect(findRecord(h, 'cordis.info').msg).toBe('from-info')
    expect(findRecord(h, 'cordis.debug').msg).toBe('from-debug')
  })

  it('validates name against the closed LogComponent union and falls back', async () => {
    const h = harness()
    const exporter = createLoggingExporter(h.logger)
    const names = [
      'gateway.http', 'gateway.plugin', 'gateway.lifecycle', 'gateway.alert',
      'gateway.logging', 'gateway.runtime', 'not-a-component', 'constructor',
    ]
    for (const name of names) exporter.export(message({ name, args: [name] }))
    await h.logger.flush('test')

    const seen = records(h).filter(record => record.event === 'cordis.info')
    expect(seen.map(record => record.msg)).toEqual(names)
    expect(seen.map(record => record.component)).toEqual([
      'gateway.http', 'gateway.plugin', 'gateway.lifecycle', 'gateway.alert',
      'gateway.logging', 'gateway.runtime', 'gateway.runtime', 'gateway.runtime',
    ])
  })

  it('bounds printf args with a visible truncation marker', async () => {
    const h = harness()
    const exporter = createLoggingExporter(h.logger)
    const huge = 'x'.repeat(20_000)

    exporter.export(message({
      args: ['%s', huge, ...Array.from({ length: 40 }, (_, index) => `tail-${index}`)],
    }))
    await h.logger.flush('test')

    expect(h.stderr).toEqual([])
    const record = findRecord(h, 'cordis.info')
    const msg = record.msg as string
    expect(msg.length).toBeLessThanOrEqual(512)
    expect(msg).not.toContain('x'.repeat(513))
    expect(msg).toContain('…')
    expect((record.data as Record<string, unknown> | undefined)?._truncated).toEqual(['msg'])
  })

  it('never stringifies hostile or cyclic objects on the caller stack', async () => {
    const h = harness()
    const exporter = createLoggingExporter(h.logger)
    const hostile = {
      get toJSON(): unknown { throw new Error('toJSON must not run') },
      get secret(): unknown { throw new Error('property must not run') },
    }
    const circular: Record<string, unknown> = {}
    circular.self = circular

    expect(() => exporter.export(message({ args: ['%o %O', hostile, circular] }))).not.toThrow()
    await h.logger.flush('test')

    expect(h.stderr).toEqual([])
    expect(findRecord(h, 'cordis.info').msg).toBe('[Object] [Object]')
  })

  it('isolates a throwing logger with a bounded line on the dedicated writer', () => {
    const stderr: string[] = []
    const clock = { value: 1_000 }
    const throwing = captureLogger(() => { throw new Error('logger exploded') })
    const exporter = createLoggingExporter(throwing, {
      stderr: (line: string) => { stderr.push(line) },
      now: () => clock.value,
    })

    expect(() => exporter.export(message())).not.toThrow()
    expect(stderr).toHaveLength(1)
    expect(stderr[0]!.length).toBeLessThan(1_024)
    expect(JSON.parse(stderr[0]!)).toMatchObject({
      v: 1,
      level: 'warn',
      type: 'logging',
      component: 'gateway.logging',
      event: 'cordis_bridge.degraded',
      data: { reason: 'emit-failed' },
    })
    expect(String(JSON.parse(stderr[0]!).data.error)).toContain('logger exploded')

    expect(() => exporter.export(message())).not.toThrow()
    expect(stderr).toHaveLength(1) // throttled inside the window, still no throw
    clock.value += 1_001
    expect(() => exporter.export(message())).not.toThrow()
    expect(stderr).toHaveLength(2)
  })

  it('swallows hostile messages, including throwing getters and null', () => {
    const stderr: string[] = []
    const h = harness()
    const exporter = createLoggingExporter(h.logger, {
      stderr: (line: string) => { stderr.push(line) },
    })
    const hostile = new Proxy({}, {
      get(): never { throw new Error('hostile message') },
    }) as unknown as Message
    const hostileArgs = new Proxy([], {
      get(): never { throw new Error('hostile args') },
    }) as unknown as Message['args']

    expect(() => exporter.export(hostile)).not.toThrow()
    expect(() => exporter.export(null as unknown as Message)).not.toThrow()
    expect(() => exporter.export(message({ args: hostileArgs }))).not.toThrow()
    expect(stderr.length).toBeGreaterThan(0)
    for (const line of stderr) expect(line.length).toBeLessThan(1_024)
  })

  it('does not stop a sibling Cordis exporter when its logger throws', () => {
    const ctx = new Context()
    const service = serviceOf(ctx)
    const stderr: string[] = []
    const throwing = captureLogger(() => { throw new Error('bridge facade down') })
    const bridge = createLoggingExporter(throwing, {
      stderr: (line: string) => { stderr.push(line) },
    })
    const received: Message[] = []
    const sibling: Exporter = { export: (record: Message) => { received.push(record) } }

    const disposeBridge = service.exporter(bridge)
    const disposeSibling = service.exporter(sibling)
    try {
      expect(() => service.info('sibling must still see this')).not.toThrow()
      expect(received).toHaveLength(1)
      expect(received[0]?.type).toBe('info')
      expect(received[0]?.args[0]).toBe('sibling must still see this')
      expect(stderr).toHaveLength(1)
    } finally {
      disposeSibling()
      disposeBridge()
    }
  })

  it('registers no console exporter by itself', async () => {
    const ctx = new Context()
    const service = serviceOf(ctx)
    const h = harness()
    const exporter = createLoggingExporter(h.logger)
    const before = service.exporters.size

    expect(service.exporters.size).toBe(before) // construction is side-effect free
    const dispose = service.exporter(exporter)
    try {
      expect(service.exporters.size).toBe(before + 1) // exactly ours, no logger-console
      expect([...service.exporters.values()]).toContain(exporter)
      expect(() => service.warn('diagnostic')).not.toThrow()
      expect(service.exporters.size).toBe(before + 1)
    } finally {
      dispose()
      await h.logger.flush('test')
    }
  })
})
