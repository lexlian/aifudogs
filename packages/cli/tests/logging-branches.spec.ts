// SPDX-License-Identifier: Apache-2.0
/**
 * Branch-gap campaign for the structured-logging facade and the config-bundle
 * runner. Every case reaches the production seam — `emit`, `redact`, the
 * formatters, `withProvenance`, `probeBundleChannel`, `runConfigBundle` — with
 * an injected writer, sink or fetch; no spies, sleeps, skips or mocks of the
 * subject. Each assertion pins an observable result, not a call count alone.
 */

import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  createConsoleSink,
  createFileSink,
  createLogger,
  formatHuman,
  formatNdjson,
  normalizeError,
  redact,
} from '../src/logging.ts'
import type { LogInput, LogRecord, LogSink } from '../src/logging.ts'
import {
  diffDocuments,
  getAtPath,
  parseScalarValue,
  probeBundleChannel,
  runConfigBundle,
  setAtPath,
  unsetAtPath,
  withProvenance,
} from '../src/config-bundle.ts'
import type { ConfigBundleCommand, RunConfigBundleOptions } from '../src/config-bundle.ts'
import type { ConfigBundleSub } from '../src/args.ts'
import type { CliConfig } from '../src/config.ts'

beforeAll(async () => { await initI18n('en') })

// ---------------------------------------------------------------------------
// Logging fixtures
// ---------------------------------------------------------------------------

const FIXED = '2026-11-29T12:34:56.789Z'
const NOW = (): Date => new Date(FIXED)

function capture(): { out: string[]; err: string[]; stdout: (line: string) => void; stderr: (line: string) => void } {
  const out: string[] = []
  const err: string[] = []
  return { out, err, stdout: line => { out.push(line) }, stderr: line => { err.push(line) } }
}

function base(overrides: Record<string, unknown> = {}): LogInput {
  return {
    level: 'info', type: 'diagnostic', component: 'gateway.runtime',
    event: 'test.event', ...overrides,
  } as LogInput
}

function made(overrides: Record<string, unknown> = {}): LogRecord {
  return {
    v: 1, ts: FIXED, level: 'info', type: 'diagnostic',
    component: 'gateway.runtime', event: 'test.event', ...overrides,
  } as LogRecord
}

/** Emit through the real bounded queue and return the single NDJSON line. */
async function emitRecord(
  fields: Record<string, unknown>,
  overrides: Partial<Parameters<typeof createLogger>[0]> = {},
): Promise<Record<string, any>> {
  const cap = capture()
  const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, ...overrides })
  logger.emit(base(fields))
  await logger.flush('test')
  expect(cap.out).toHaveLength(1)
  expect(cap.err).toHaveLength(0)
  return JSON.parse(cap.out[0]!) as Record<string, any>
}

async function withTemp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'afd-branches-'))
  try { await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

describe('normalizeError alternate shapes', () => {
  it('uses the object branch with a falsy name, non-string message and numeric code', () => {
    const value = { name: '', message: 7, code: 0, stack: 12 }
    expect(normalizeError(value)).toEqual({
      name: 'Error',
      message: '{"name":"","message":7,"code":0,"stack":12}',
      code: '0',
    })
  })

  it('falls back to String(error) when an object cannot be serialized', () => {
    const circular: Record<string, unknown> = { tag: 'loop' }
    circular.self = circular
    expect(normalizeError(circular)).toEqual({ name: 'Error', message: '[object Object]' })
  })

  it('normalizes every primitive family including symbols and nullish values', () => {
    expect(normalizeError(undefined)).toEqual({ name: 'Error', message: '' })
    expect(normalizeError(null)).toEqual({ name: 'Error', message: '' })
    expect(normalizeError(42)).toEqual({ name: 'Error', message: '42' })
    expect(normalizeError('boom')).toEqual({ name: 'Error', message: 'boom' })
    expect(normalizeError(Symbol('s'))).toEqual({ name: 'Error', message: 'Symbol(s)' })
  })

  it('normalizes an Error with a coerced name, non-string message and numeric code', () => {
    const error = Object.assign(new Error('x'), { name: '', message: 7, code: 409, stack: 5 })
    expect(normalizeError(error)).toEqual({ name: 'Error', message: '', code: '409' })
  })
})

describe('bounded snapshots through emit', () => {
  it('preserves exotic scalars and dates as bounded plain values', async () => {
    const parsed = await emitRecord({
      data: {
        missing: undefined, big: 10n, fn: (): number => 1,
        sym: Symbol('s'), when: new Date(FIXED),
      },
    })
    expect(parsed.data.big).toBe('10')
    expect(parsed.data.fn).toBe('[function]')
    expect(parsed.data.sym).toBe('Symbol(s)')
    expect(parsed.data.when).toBe(FIXED)
    expect(parsed.data.missing).toBeUndefined()
  })

  it('clones an Error cause and marks a long stack as truncated', async () => {
    const cause = new Error('root cause')
    const error = Object.assign(new Error('outer'), { cause, stack: `boom\n${'x'.repeat(3000)}` })
    const parsed = await emitRecord({ data: { error } })
    expect(parsed.data.error).toMatchObject({ name: 'Error', message: 'outer' })
    expect(parsed.data.error.cause).toMatchObject([{ name: 'Error', message: 'root cause' }])
    expect(parsed.data._truncated).toContain('data.error.stack')
  })

  it('marks circular references and over-deep subtrees visibly', async () => {
    const circular: Record<string, unknown> = { tag: 'loop' }
    circular.self = circular
    const parsed = await emitRecord({ data: { circular, deep: { a: { b: { c: { d: 'deep' } } } } } })
    expect(parsed.data.circular).toEqual({ tag: 'loop', self: '[circular]' })
    expect(parsed.data.deep).toEqual({ a: { b: { c: '{…}' } } })
    expect(parsed.data._truncated).toContain('data.circular.self')
    expect(parsed.data._truncated).toContain('data.deep.a.b.c')
  })

  it('clones Map and Set values into bounded plain structures', async () => {
    const map = new Map<string | number, unknown>([['host', 'h'], [7, { nested: true }]])
    const parsed = await emitRecord({ data: { map, set: new Set([1, 2, 3]) } })
    expect(parsed.data.map).toEqual({ host: 'h', '7': { nested: true } })
    expect(parsed.data.set).toEqual([1, 2, 3])
  })

  it('marks oversized arrays, maps and sets once each', async () => {
    const bigMap = new Map(Array.from({ length: 33 }, (_, index) => [String(index), index]))
    const bigSet = new Set(Array.from({ length: 33 }, (_, index) => index))
    const parsed = await emitRecord({
      data: { bigMap, bigSet, bigArray: Array.from({ length: 33 }, (_, index) => index) },
    })
    expect(Object.keys(parsed.data.bigMap)).toHaveLength(32)
    expect(parsed.data.bigSet).toHaveLength(32)
    expect(parsed.data.bigArray).toHaveLength(32)
    expect(parsed.data._truncated).toEqual(expect.arrayContaining([
      'data.bigMap', 'data.bigSet', 'data.bigArray',
    ]))
  })

  it('redacts exotic scalars, errors and circular values at the public seam', () => {
    const circular: Record<string, unknown> = { tag: 'loop' }
    circular.self = circular
    const out = redact(base({
      data: {
        missing: undefined, big: 7n, fn: (): number => 1, sym: Symbol('s'),
        when: new Date(FIXED), error: new Error('bad'), circular,
        deep: { a: { b: { c: { d: 1 } } } },
      },
    })) as Record<string, any>
    expect(out.data).toMatchObject({
      big: '7', fn: '[function]', sym: 'Symbol(s)', when: FIXED,
      error: { name: 'Error', message: 'bad' },
      circular: { tag: 'loop', self: '[circular]' },
      deep: { a: { b: { c: '{…}' } } },
    })
  })
})

describe('human formatter branch coverage', () => {
  it('formats non-finite, sub-second and minute-scale durations', () => {
    expect(formatHuman(made({ durationMs: Number.NaN }))).toContain('durationMs=0ms')
    expect(formatHuman(made({ durationMs: 61_234 }))).toContain('durationMs=1m1s')
    const life = formatHuman(made({ event: 'lifecycle.ready', durationMs: 2000 }))
    expect(life).toContain('durationMs=2s')
  })

  it('renders phase.failed fields with the phase falling back to data', () => {
    const line = formatHuman(made({
      event: 'phase.failed', requestId: 'r1', durationMs: 1500, data: { phase: 'admit' },
    }))
    expect(line).toContain('requestId=r1 phase=admit 1.5s')
  })

  it('renders plugin.failed errors from data first, then from flat fields', () => {
    const fromData = formatHuman(made({
      event: 'plugin.failed', requestId: 'r2', plugin: 'auth', phase: 'admit',
      policy: 'deny', data: { error: new Error('nope') },
    }))
    expect(fromData).toContain('requestId=r2 plugin=auth phase=admit policy=deny error=Error: nope')
    const fromFlat = formatHuman(made({
      event: 'plugin.failed', error: { name: 'Boom', message: 'flat' }, data: { error: 1 },
    }))
    expect(fromFlat).toContain('error=Boom: flat')
  })

  it('renders alert and degradation events with data and flat fallbacks', () => {
    expect(formatHuman(made({ event: 'alert.fired', alert: 'quota', severity: 'warn', value: 9 })))
      .toContain('alert=quota severity=warn value=9')
    const fromData = formatHuman(made({
      event: 'logging.degraded', data: { sink: 'file', reason: 'enospc', dropped: 2 },
    }))
    expect(fromData).toContain('sink=file reason=enospc dropped=2')
    const fromFlat = formatHuman(made({
      event: 'logging.degraded', sink: 'console', reason: 'queue-full', dropped: 1,
    }))
    expect(fromFlat).toContain('sink=console reason=queue-full dropped=1')
  })

  it('renders default fields, multiline messages and visible truncation', () => {
    const line = formatHuman(made({
      msg: 'first\nsecond', durationMs: 1000, tenant: 't',
      data: { extra: 'x', _truncated: ['data.x'] }, custom: 5,
    }))
    expect(line).toContain('\n    │ second')
    expect(line).toContain('msg="first\\nsecond"')
    expect(line).toContain('extra=x')
    expect(line).toContain('custom=5')
    expect(line).toContain('durationMs=1s')
    expect(line).toContain('truncated=[data.x]')
    expect(line).not.toContain('_truncated')
  })

  it('injects an error field for error-level records outside the default case', () => {
    expect(formatHuman(made({
      level: 'error', event: 'request.completed', data: { error: new Error('late') },
    }))).toContain('error=Error: late')
    expect(formatHuman(made({
      level: 'error', event: 'alert.fired', error: new Error('flat'),
    }))).toContain('error=Error: flat')
    expect(formatHuman(made({ level: 'error', event: 'alert.fired' }))).not.toContain('error=')
  })

  it('colourizes level, requestId and every status severity band', () => {
    const sink = made({ event: 'request.completed', level: 'error', requestId: 'r', status: 503 })
    const line = formatHuman(sink, true)
    expect(line).toContain('\x1b[31mERROR\x1b[0m')
    expect(line).toContain('\x1b[2mrequestId=r\x1b[0m')
    expect(line).toContain('\x1b[31mstatus=503\x1b[0m')
    expect(formatHuman(made({ event: 'request.completed', status: 404 }), true)).toContain('\x1b[33mstatus=404\x1b[0m')
    expect(formatHuman(made({ event: 'request.completed', status: 200 }), true)).toContain('\x1b[32mstatus=200\x1b[0m')
    expect(formatHuman(made({ event: 'request.completed', status: 100 }), true)).not.toContain('status=\x1b[')
  })

  it('renders objects with error names and more than eight keys', () => {
    const many: Record<string, unknown> = {}
    for (let index = 0; index < 10; index++) many[`k${index}`] = index
    const line = formatHuman(made({ payload: many }))
    expect(line).toContain('payload={k0=0, k1=1, k2=2, k3=3, k4=4, k5=5, k6=6, k7=7, […]}')
    expect(line).not.toContain('k8=8')
    expect(formatHuman(made({ detail: { name: 'Typed', message: 'bad', code: 7 } })))
      .toContain('detail=Typed: bad (7)')
  })

  it('falls back to a sliced timestamp when the ISO milliseconds are absent', () => {
    const line = formatHuman({ ...made(), ts: '2026-11-29T12:34:56Z' })
    expect(line.startsWith('12:34:56Z INFO')).toBe(true)
  })

  it('emits a named format_failed record when JSON serialization throws', () => {
    const circular: Record<string, unknown> = { event: 'loop' }
    circular.self = circular
    expect(JSON.parse(formatNdjson(made({ data: circular })))).toMatchObject({
      v: 1, level: 'error', type: 'diagnostic', component: 'gateway.logging',
      event: 'logging.format_failed',
    })
  })
})

describe('queue and sink edge paths', () => {
  it('reports ENOSPC once and then a generic sink error', async () => {
    const health: string[] = []
    const sink: LogSink = {
      name: 'disk',
      write(): void { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) },
    }
    const cap = capture()
    const logger = createLogger({
      stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink],
      healthWriter: line => { health.push(line) }, healthThrottleMs: 0,
    })
    logger.emit(base({ event: 'one' }))
    await logger.flush('one')
    logger.emit(base({ event: 'two' }))
    await logger.flush('two')
    const reasons = health.map(line => (JSON.parse(line) as any).data.reason)
    expect(reasons[0]).toBe('enospc')
    expect(reasons.filter(reason => reason === 'enospc')).toHaveLength(1)
    expect(reasons).toContain('sink-error')
    expect([...new Set(health.map(line => (JSON.parse(line) as any).data.sink))]).toEqual(['disk'])
  })

  it('throttles repeated degradation reports inside one health window', async () => {
    const health: string[] = []
    const sink: LogSink = { name: 'slow', write: (): void => undefined }
    const cap = capture()
    const logger = createLogger({
      stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink],
      queue: { maxRecords: 1, maxBytes: 1_000_000 },
      healthWriter: line => { health.push(line) }, healthThrottleMs: 1000,
    })
    for (let index = 0; index < 4; index++) logger.emit(base({ event: `e${index}` }))
    await logger.flush('test')
    expect(health).toHaveLength(1)
    expect(logger.stats().droppedItems).toBeGreaterThanOrEqual(1)
  })

  it('delivers a full 128-record batch without an explicit per-record flush', async () => {
    const written: string[] = []
    const sink: LogSink = { name: 'fast', write: record => { written.push(record.event) } }
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink] })
    for (let index = 0; index < 128; index++) logger.emit(base({ event: `e${index}` }))
    await logger.flush('test')
    expect(written).toHaveLength(128)
    expect(written[0]).toBe('e0')
    expect(written.at(-1)).toBe('e127')
    expect(logger.stats().pendingRecords).toBe(0)
  })

  it('reports a throwing snapshot getter on the health path without throwing', async () => {
    const health: string[] = []
    const input = base()
    Object.defineProperty(input, 'boom', {
      enumerable: true,
      get(): unknown { throw new Error('bad getter') },
    })
    const cap = capture()
    const logger = createLogger({
      stdout: cap.stdout, stderr: cap.stderr, now: NOW,
      healthWriter: line => { health.push(line) }, healthThrottleMs: 0,
    })
    expect(() => logger.emit(input)).not.toThrow()
    await logger.flush('test')
    expect(cap.out).toHaveLength(0)
    expect(health).toHaveLength(1)
    expect(JSON.parse(health[0]!)).toMatchObject({
      event: 'logging.degraded', data: { reason: 'emit-error', sink: 'logger', dropped: 1 },
    })
  })

  it('resolves flush even when a sink flush rejects', async () => {
    const written: string[] = []
    const sink: LogSink = {
      name: 'rejecting',
      write: record => { written.push(record.event) },
      flush: (): Promise<void> => Promise.reject(new Error('flush failed')),
    }
    const cap = capture()
    const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink] })
    logger.emit(base({ event: 'flushing' }))
    await expect(logger.flush('test')).resolves.toBeUndefined()
    expect(written).toEqual(['flushing'])
  })

  it('honours an explicit stderr hint on an info line and stdout on a warn line', () => {
    const cap = capture()
    const sink = createConsoleSink({ ...cap, format: 'pretty' })
    sink.write(made({ level: 'info', event: 'stderr.info', stream: 'stderr' }))
    sink.write(made({ level: 'warn', event: 'stdout.warn', stream: 'stdout' }))
    expect(cap.err).toHaveLength(1)
    expect(cap.err[0]).toContain('stderr.info')
    expect(cap.out).toHaveLength(1)
    expect(cap.out[0]).toContain('stdout.warn')
  })
})

describe('file sink archive collisions', () => {
  it('uses a numbered suffix when the first archive name is taken', async () => {
    await withTemp(async dir => {
      const logs = join(dir, 'logs')
      await mkdir(logs, { recursive: true })
      const filePath = join(logs, 'gateway.ndjson')
      await writeFile(filePath, '{"event":"old"}\n')
      await writeFile(join(logs, 'gateway.2026-11-29.ndjson'), '{}\n')
      await utimes(filePath, new Date(FIXED), new Date(FIXED))

      const cap = capture()
      const sink = createFileSink({
        path: filePath, maxBytes: 1, retentionDays: 7, maxDays: 5, now: NOW,
      })
      const logger = createLogger({ stdout: cap.stdout, stderr: cap.stderr, now: NOW, sinks: [sink] })
      logger.emit(base({ event: 'new' }))
      await logger.close()

      expect(await readdir(logs)).toContain('gateway.2026-11-29.2.ndjson')
      const lines = (await readFile(filePath, 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!).event).toBe('new')
    })
  })
})

// ---------------------------------------------------------------------------
// Config-bundle fixtures
// ---------------------------------------------------------------------------

interface Emission { readonly value: unknown }

function command(sub: ConfigBundleSub, extra: Partial<ConfigBundleCommand> = {}): ConfigBundleCommand {
  return { kind: 'configBundle', sub, json: true, yes: true, ...extra } as ConfigBundleCommand
}

function options(emitted: Emission[], overrides: Partial<RunConfigBundleOptions> = {}): RunConfigBundleOptions {
  return {
    url: 'http://127.0.0.1:9080', org: 'default', config: {} as CliConfig,
    configPath: '/tmp/gateway.config.yaml', found: true,
    writeJson: value => { emitted.push({ value }) },
    ...overrides,
  }
}

function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body),
  } as unknown as Response
}

function errorOf(emitted: Emission[]): Record<string, any> {
  const value = emitted.at(-1)?.value as { ok: boolean; error: Record<string, any> }
  expect(value.ok).toBe(false)
  return value.error
}

describe('call() and runner transport edges', () => {
  it('returns undefined on 204 and sends no authorization or content-type when absent', async () => {
    const emitted: Emission[] = []
    let init: RequestInit | undefined
    const code = await runConfigBundle(command('history'), options(emitted, {
      fetch: (async (_input: unknown, request: RequestInit) => {
        init = request
        return response(204, undefined)
      }) as typeof fetch,
    }))
    expect(code).toBe(0)
    expect(emitted.at(-1)?.value).toBeUndefined()
    expect((init!.headers as Record<string, string>).authorization).toBeUndefined()
    expect((init!.headers as Record<string, string>)['content-type']).toBeUndefined()
  })

  it('trims a trailing slash and posts a body with a content-type', async () => {
    const emitted: Emission[] = []
    let url = ''
    let init: RequestInit | undefined
    const code = await runConfigBundle(command('import', { from: 3 }), options(emitted, {
      url: 'http://127.0.0.1:9080/',
      fetch: (async (input: unknown, request: RequestInit) => {
        url = String(input)
        init = request
        return response(200, { draft: 3 })
      }) as typeof fetch,
    }))
    expect(code).toBe(0)
    expect(url).toBe('http://127.0.0.1:9080/admin/api/admin/bundle/drafts')
    expect((init!.headers as Record<string, string>)['content-type']).toBe('application/json')
    expect(JSON.parse(String(init!.body))).toEqual({ from: 3 })
    expect(emitted.at(-1)?.value).toEqual({ draft: 3 })
  })

  it('keeps a coded refusal from a non-2xx body without a message', async () => {
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('history'), options(emitted, {
      fetch: (async () => response(500, { code: 'backend_down' })) as typeof fetch,
    }))
    expect(code).toBe(1)
    expect(errorOf(emitted).received).toBe('HTTP 500 backend_down')
    expect(errorOf(emitted).cause).toContain('history:')
  })

  it('renders a non-Error rejection as a staged diagnostic', async () => {
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('history'), options(emitted, {
      fetch: (async () => { throw 'transport down' }) as unknown as typeof fetch,
    }))
    expect(code).toBe(1)
    expect(errorOf(emitted).cause).toBe('transport down')
    expect(errorOf(emitted).resolvedConfig).toBe('/tmp/gateway.config.yaml')
  })

  it('renders a human diagnostic instead of JSON when --json is absent', async () => {
    const emitted: Emission[] = []
    const lines: string[] = []
    const code = await runConfigBundle(command('history', { json: false }), options(emitted, {
      fetch: (async () => response(403, { error: { code: 'forbidden', message: 'denied' } })) as typeof fetch,
      write: line => { lines.push(line) },
    }))
    expect(code).toBe(1)
    expect(emitted).toHaveLength(0)
    expect(lines.join('\n')).toContain('config')
    expect(lines.join('\n')).toContain('denied')
    expect(lines.join('\n')).toContain('aifudogs config history --json')
  })
})

describe('managed-path and scalar edges', () => {
  it('reports missing traversal targets and creates intermediate objects on set', () => {
    expect(() => getAtPath({ a: {} }, 'a.missing')).toThrow(/no value at/)
    expect(unsetAtPath({ a: {} }, 'a.missing.b')).toEqual({ a: {} })
    expect(setAtPath({}, 'a.b.c', 1)).toEqual({ a: { b: { c: 1 } } })
  })

  it('keeps non-finite numbers and malformed JSON containers as text', () => {
    const huge = '9'.repeat(400)
    expect(parseScalarValue(huge)).toBe(huge)
    expect(parseScalarValue('[1,')).toBe('[1,')
    expect(parseScalarValue('{oops')).toBe('{oops')
    expect(parseScalarValue('-3.5')).toBe(-3.5)
  })

  it('diffs arrays that grow and shrink and scalars with one undefined side', () => {
    expect(diffDocuments([1], [1, 2])).toEqual([{ path: '1', kind: 'added', after: 2 }])
    expect(diffDocuments([1, 2], [1])).toEqual([{ path: '1', kind: 'removed', before: 2 }])
    expect(diffDocuments({ a: undefined }, { a: 1 })).toEqual([{ path: 'a', kind: 'changed', after: 1 }])
    expect(diffDocuments({ a: 1 }, { a: undefined })).toEqual([{ path: 'a', kind: 'changed', before: 1 }])
  })

  it('reads a bare managed document through a section-prefixed path', async () => {
    await withTemp(async dir => {
      const file = join(dir, 'managed.yaml')
      await writeFile(file, 'host: 127.0.0.1\nport: 8080\n')
      const emitted: Emission[] = []
      expect(await runConfigBundle(command('get', { path: 'deploymentConfig.host', file }), options(emitted))).toBe(0)
      expect(emitted.at(-1)?.value).toEqual({ path: 'deploymentConfig.host', value: '127.0.0.1' })

      const rejected: Emission[] = []
      expect(await runConfigBundle(command('get', { path: 'bootstrap.host', file }), options(rejected))).toBe(1)
      expect(errorOf(rejected).cause).toContain('only deploymentConfig paths')
    })
  })

  it('reports invalid YAML with the file path and an expected shape', async () => {
    await withTemp(async dir => {
      const file = join(dir, 'invalid.yaml')
      await writeFile(file, 'host: [1\n')
      const emitted: Emission[] = []
      expect(await runConfigBundle(command('get', { path: 'deploymentConfig.host', file }), options(emitted))).toBe(1)
      const error = errorOf(emitted)
      expect(error.cause).toContain('not valid YAML')
      expect(error.path).toBe(file)
      expect(error.expected).toBe('a YAML mapping')
    })
  })

  it('writes a mutated managed document to --out', async () => {
    await withTemp(async dir => {
      const file = join(dir, 'managed.yaml')
      await writeFile(file, 'host: old\n')
      const out = join(dir, 'next.json')
      const emitted: Emission[] = []
      const code = await runConfigBundle(command('set', {
        path: 'deploymentConfig.host', value: 'new', file, out,
      }), options(emitted))
      expect(code).toBe(0)
      expect(emitted.at(-1)?.value).toEqual({ written: out, path: 'deploymentConfig.host' })
      expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({ host: 'new' })
    })
  })
})

describe('bundle handler and diagnostic branches', () => {
  it('refuses malformed invocations before touching the network', async () => {
    const cases: Array<[ConfigBundleSub, Partial<ConfigBundleCommand>, RegExp]> = [
      ['set', {}, /requires --file/],
      ['unset', {}, /requires --file/],
      ['set', { file: 'managed.yaml' }, /requires a dotted path/],
      ['set', { file: 'managed.yaml', path: 'deploymentConfig.a' }, /requires a value/],
      ['unset', { file: 'managed.yaml' }, /requires a dotted path/],
      ['import', {}, /requires --file/],
      ['validate', {}, /requires --version/],
      ['activate', {}, /requires --version/],
      ['rollback', {}, /requires --to/],
      ['get', {}, /requires a dotted path/],
    ]
    for (const [sub, extra, pattern] of cases) {
      const emitted: Emission[] = []
      let calls = 0
      const code = await runConfigBundle(command(sub, extra), options(emitted, {
        fetch: (async () => { calls++; return response(200, {}) }) as typeof fetch,
      }))
      expect(code).toBe(1)
      expect(errorOf(emitted).cause).toMatch(pattern)
      expect(calls).toBe(0)
    }
  })

  it('refuses an unknown subcommand with the list of known ones', async () => {
    const emitted: Emission[] = []
    const code = await runConfigBundle(command('promote' as ConfigBundleSub), options(emitted))
    expect(code).toBe(1)
    expect(errorOf(emitted).cause).toContain('not a known subcommand')
    expect(errorOf(emitted).expected).toContain('history')
  })

  it('writes export output and reads a diff against an explicit version', async () => {
    await withTemp(async dir => {
      const out = join(dir, 'export.json')
      const emitted: Emission[] = []
      const code = await runConfigBundle(command('export', { out }), options(emitted, {
        fetch: (async () => response(200, { host: 'h' })) as typeof fetch,
      }))
      expect(code).toBe(0)
      expect(emitted.at(-1)?.value).toEqual({ written: out })
      expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({ host: 'h' })

      const urls: string[] = []
      const diffEmitted: Emission[] = []
      const diffCode = await runConfigBundle(command('diff', { against: 4 }), options(diffEmitted, {
        fetch: (async (input: unknown) => {
          urls.push(String(input))
          return response(200, { host: 'h' })
        }) as typeof fetch,
      }))
      expect(diffCode).toBe(0)
      expect(urls).toEqual([
        'http://127.0.0.1:9080/admin/api/admin/bundle',
        'http://127.0.0.1:9080/admin/api/admin/bundle/versions/4',
      ])
      expect(diffEmitted.at(-1)?.value).toEqual({
        from: 'active', to: 'v4', changes: [],
      })
    })
  })

  it('rolls back to --to with a reason and no extra body fields', async () => {
    const emitted: Emission[] = []
    let url = ''
    let body: unknown
    const code = await runConfigBundle(command('rollback', { to: 5, reason: 'undo' }), options(emitted, {
      fetch: (async (input: unknown, init: RequestInit) => {
        url = String(input)
        body = JSON.parse(String(init.body))
        return response(200, { ok: true })
      }) as typeof fetch,
    }))
    expect(code).toBe(0)
    expect(url).toBe('http://127.0.0.1:9080/admin/api/admin/bundle/versions/5/rollback')
    expect(body).toEqual({ reason: 'undo' })
    expect(emitted.at(-1)?.value).toEqual({ ok: true })
  })

  it('diagnoses an unknown envelope and names the requested version route', async () => {
    const emitted: Emission[] = []
    const urls: string[] = []
    const code = await runConfigBundle(command('get', { path: 'deploymentConfig.host', version: 3 }), options(emitted, {
      fetch: (async (input: unknown) => {
        urls.push(String(input))
        return response(200, { payload: { document: {} } })
      }) as typeof fetch,
    }))
    expect(code).toBe(1)
    expect(urls).toEqual(['http://127.0.0.1:9080/admin/api/admin/bundle/versions/3'])
    const error = errorOf(emitted)
    expect(error.cause).toContain('no managed document')
    expect(error.received).toBe('payload')
  })
})

describe('provenance and probing branches', () => {
  it('wraps arrays as feed leaves and keeps auditCheckpoint managed', () => {
    const wrapped = withProvenance(
      {
        deploymentConfig: { auditCheckpoint: 7 },
        priceCatalog: { tiers: [1, 2] },
      } as CliConfig,
      {},
      { channelActive: false, reachable: false, activeVersion: 2 },
    ) as Record<string, any>
    expect(wrapped.deploymentConfig.auditCheckpoint).toEqual({ value: 7, source: 'database@v2' })
    expect(wrapped.priceCatalog.tiers).toEqual([
      { value: 1, source: 'feed' }, { value: 2, source: 'feed' },
    ])
    expect(wrapped.notes).toBeUndefined()
  })

  it('treats an ok probe with an unusable version as reachable without a version', async () => {
    const seen: string[] = []
    const probe = async (input: unknown): Promise<Response> => {
      seen.push(String(input))
      return response(200, { version: 0 })
    }
    const status = await probeBundleChannel(
      { controlPlane: { config: { signingKey: 'dev-key' } } } as CliConfig,
      { url: 'http://127.0.0.1:9080/' },
      probe as typeof fetch,
    )
    expect(seen).toEqual(['http://127.0.0.1:9080/admin/api/admin/bundle'])
    expect(status).toEqual({ channelActive: true, reachable: true })

    const noVersion = await probeBundleChannel(
      {} as CliConfig,
      { url: 'http://127.0.0.1:9080' },
      (async () => response(200, {})) as typeof fetch,
    )
    expect(noVersion).toEqual({ channelActive: false, reachable: true })
  })
})
