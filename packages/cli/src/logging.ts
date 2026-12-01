// SPDX-License-Identifier: Apache-2.0
/**
 * Structured-logging facade — the one seam every request-path event crosses.
 *
 * `emit()` is synchronous and I/O-free: it filters, snapshots, bounds,
 * redacts and offers the record to each sink's bounded queue. Every sink owns
 * one drain loop, so a blocked or throwing sink cannot reach the caller or a
 * sibling sink. The file sink is a best-effort verbose mirror, not evidence.
 */

import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { isRecord } from './record.ts'

// ---------------------------------------------------------------------------
// Appendix C — public types
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
/**
 * The facade's own types plus the flat `type` values the pre-facade diagnostic
 * lines already shipped. Those values are kept verbatim on the wire: widening
 * the union is how a legacy line migrates without breaking its consumers
 * No field is removed or re-typed.
 */
export type LogType =
  | 'access' | 'lifecycle' | 'plugin_error' | 'alert' | 'diagnostic' | 'logging'
  | 'gateway-bundle' | 'config' | 'telemetry' | 'startup' | 'catalog'
  | 'policy' | 'budget' | 'cache' | 'audit' | 'ledger'
  | 'usage-ship' | 'guardrail' | 'registry' | 'bundle'
export type LogComponent =
  | 'gateway.http' | 'gateway.runtime' | 'gateway.plugin'
  | 'gateway.lifecycle' | 'gateway.alert' | 'gateway.logging'

/** What a caller supplies. Extra keys are first-class flat fields. */
export interface LogInput {
  level: LogLevel
  type: LogType
  component: LogComponent
  event: string
  msg?: string
  requestId?: string
  tenant?: string
  /**
   * Console routing hint, not severity. A migrated diagnostic can need stderr
   * for its existing consumers while being informational (`level: 'info'`);
   * without this hint the console sink would have to infer stream from level
   * and label every such line `ERROR`.
   */
  readonly stream?: 'stdout' | 'stderr'
  data?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

/** What sinks receive: `LogInput` plus the envelope the facade owns. */
export interface LogRecord extends LogInput {
  readonly v: 1
  readonly ts: string
}

export interface LogSink {
  readonly name: string
  write(record: LogRecord): void
  flush?(reason: string): Promise<void>
  close?(): Promise<void>
}

export interface LogQueueLimits {
  readonly maxRecords: number
  readonly maxBytes: number
}

export interface LogMetrics {
  droppedTotal(labels: { sink: string; reason: string }): void
  queueBytes(sink: string, bytes: number): void
  sinkErrors(sink: string): void
  flushMs(sink: string, elapsedMs: number): void
}

export interface LoggerOptions {
  readonly level?: LogLevel
  readonly format?: 'auto' | 'pretty' | 'json'
  readonly isTTY?: boolean
  readonly stdout?: (line: string) => void
  readonly stderr?: (line: string) => void
  readonly now?: () => Date
  readonly queue?: Partial<LogQueueLimits>
  readonly metrics?: LogMetrics
  readonly healthWriter?: (line: string) => void
  readonly healthThrottleMs?: number
  readonly flushTimeoutMs?: number
  /** Additional sinks; the console sink is always present. */
  readonly sinks?: readonly LogSink[]
}

/**
 * Per-emit override for lines that used to be direct `console.error(...)`
 * calls. Only the console queue is drained in the emitting turn; the file sink
 * stays asynchronously queued. Startup and off-request diagnostics may use it;
 * request-path emissions (plugin errors, access) must not.
 */
export interface EmitOptions {
  readonly syncConsole?: boolean
}

export interface Logger {
  emit(input: LogInput, options?: EmitOptions): void
  flush(reason: string): Promise<void>
  close(): Promise<void>
  stats(): { pendingRecords: number; pendingBytes: number; droppedItems: number }
}

// ---------------------------------------------------------------------------
// Budgets. Appendix C exposes no budget option, so these are fixed
// initialization-time constants rather than request-derived values.
// ---------------------------------------------------------------------------

interface Budgets {
  readonly maxStringChars: number
  readonly maxDepth: number
  readonly maxArrayItems: number
  readonly maxStackChars: number
  readonly maxRecordBytes: number
}

const BUDGETS: Budgets = {
  maxStringChars: 512,
  maxDepth: 4,
  maxArrayItems: 32,
  maxStackChars: 2048,
  maxRecordBytes: 65_536,
}

const LEVELS: Readonly<Record<LogLevel, number>> = {
  debug: 0, info: 1, warn: 2, error: 3,
}

const DRAIN_RECORDS = 128
const DRAIN_BYTES = 1024 * 1024
const DRAIN_MS = 1000
const DEFAULT_QUEUE: LogQueueLimits = { maxRecords: 10_000, maxBytes: 16 * 1024 * 1024 }

type MutableRecord = Record<string, unknown> & { v: 1; ts: string }

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const SENSITIVE_KEY = /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passphrase|credential(?:s)?|private[-_]?key|cookie|set-cookie|x-admin-token|admin[-_]?key|bearer|auth|body|request[-_]?body|raw[-_]?body|prompt|response|messages|tool[-_]?arguments|tool[-_]?args|payload)$/i
const SECRET_VALUE = /\b(?:sk-gw-[A-Za-z0-9._-]+|sk-[A-Za-z0-9._-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{12,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})/g
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+[^\s,;"']+/gi
const KV_SECRET = /\b(token|api[-_]?key|apikey|secret|password|authorization|cookie)\s*[:=]\s*[^\s,;&]+/gi
const URL_USERINFO = /(https?:\/\/)[^/@\s]+@/gi
const URL_QUERY = /([?&](?:token|api[-_]?key|apikey|key|access[-_]?token|refresh[-_]?token|secret|password|sig|signature|code)=)[^&#\s]*/gi

/** Scrub secret-shaped substrings from a bounded string. */
function scrubSecrets(text: string): string {
  return text
    .replace(URL_USERINFO, '$1[redacted]@')
    .replace(URL_QUERY, '$1[redacted]')
    .replace(AUTH_SCHEME, '$1 [redacted]')
    .replace(KV_SECRET, '$1=[redacted]')
    .replace(SECRET_VALUE, '[redacted]')
}

function truncateRaw(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/** Normalize any thrown value to the bounded `{name,message,code?,stack?}` shape. */
export function normalizeError(error: unknown): {
  name: string; message: string; code?: string; stack?: string
} {
  let name = 'Error'
  let message = ''
  let code: string | undefined
  let stack: string | undefined

  if (error instanceof Error) {
    name = error.name || 'Error'
    message = typeof error.message === 'string' ? error.message : ''
    const rawCode = (error as Error & { code?: unknown }).code
    if (typeof rawCode === 'string' || typeof rawCode === 'number') code = String(rawCode)
    if (typeof error.stack === 'string') stack = error.stack
  } else if (error !== null && typeof error === 'object') {
    const obj = error as Record<string, unknown>
    if (typeof obj.name === 'string' && obj.name) name = obj.name
    if (typeof obj.message === 'string') message = obj.message
    else {
      try { message = JSON.stringify(obj) ?? String(error) } catch { message = String(error) }
    }
    const rawCode = obj.code
    if (typeof rawCode === 'string' || typeof rawCode === 'number') code = String(rawCode)
    if (typeof obj.stack === 'string') stack = obj.stack
  } else {
    message = error === undefined || error === null ? '' : String(error)
  }

  const out: { name: string; message: string; code?: string; stack?: string } = {
    name: scrubSecrets(truncateRaw(name, BUDGETS.maxStringChars)),
    message: scrubSecrets(truncateRaw(message, BUDGETS.maxStringChars)),
  }
  if (code !== undefined) out.code = scrubSecrets(truncateRaw(code, BUDGETS.maxStringChars))
  if (stack !== undefined) out.stack = scrubSecrets(truncateRaw(stack, BUDGETS.maxStackChars))
  return out
}

// ---------------------------------------------------------------------------
// Bounded snapshot and redaction walk
// ---------------------------------------------------------------------------

function markTruncated(paths: string[], path: string): void {
  if (paths.length < BUDGETS.maxArrayItems) paths.push(path)
}

function cloneBounded(
  value: unknown,
  path: string,
  depth: number,
  truncated: string[],
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') {
    if (value.length > BUDGETS.maxStringChars) {
      markTruncated(truncated, path)
      return truncateRaw(value, BUDGETS.maxStringChars)
    }
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (typeof value === 'undefined') return undefined
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'function') return '[function]'
  if (typeof value === 'symbol') return value.toString()

  if (value instanceof Error) {
    if (typeof value.stack === 'string' && value.stack.length > BUDGETS.maxStackChars) {
      markTruncated(truncated, `${path}.stack`)
    }
    const normalized: Record<string, unknown> = { ...normalizeError(value) }
    const cause = (value as Error & { cause?: unknown }).cause
    if (cause !== undefined && !seen.has(value)) {
      seen.add(value)
      normalized.cause = [cloneBounded(cause, `${path}.cause[0]`, depth + 1, truncated, seen)]
      seen.delete(value)
    }
    return normalized
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) {
    markTruncated(truncated, path)
    return '[circular]'
  }
  if (depth >= BUDGETS.maxDepth) {
    markTruncated(truncated, path)
    return '{…}'
  }

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length > BUDGETS.maxArrayItems) markTruncated(truncated, path)
      return value.slice(0, BUDGETS.maxArrayItems).map((item, index) =>
        cloneBounded(item, `${path}[${index}]`, depth + 1, truncated, seen))
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {}
      let index = 0
      for (const [key, item] of value) {
        if (index >= BUDGETS.maxArrayItems) { markTruncated(truncated, path); break }
        const safeKey = typeof key === 'string' ? key : String(key)
        out[safeKey] = cloneBounded(item, `${path}.${safeKey}`, depth + 1, truncated, seen)
        index++
      }
      return out
    }
    if (value instanceof Set) {
      if (value.size > BUDGETS.maxArrayItems) markTruncated(truncated, path)
      return [...value].slice(0, BUDGETS.maxArrayItems).map((item, index) =>
        cloneBounded(item, `${path}[${index}]`, depth + 1, truncated, seen))
    }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      out[key] = cloneBounded((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key, depth + 1, truncated, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function redactValue(
  value: unknown,
  path: string,
  depth: number,
  truncated: string[],
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') return scrubSecrets(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (typeof value === 'undefined') return undefined
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'function') return '[function]'
  if (typeof value === 'symbol') return value.toString()
  if (value instanceof Error) {
    return redactValue(normalizeError(value), path, depth, truncated, seen)
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) { markTruncated(truncated, path); return '[circular]' }
  if (depth >= BUDGETS.maxDepth) { markTruncated(truncated, path); return '{…}' }

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length > BUDGETS.maxArrayItems) markTruncated(truncated, path)
      return value.slice(0, BUDGETS.maxArrayItems).map((item, index) =>
        redactValue(item, `${path}[${index}]`, depth + 1, truncated, seen))
    }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      const safeKey = scrubSecrets(key)
      if (SENSITIVE_KEY.test(key)) { out[safeKey] = '[redacted]'; continue }
      out[safeKey] = redactValue((value as Record<string, unknown>)[key], safeKey, depth + 1, truncated, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** Redaction entry point. Returns a fresh object; the input is never mutated. */
function redactWithPaths(input: LogInput, truncated: string[]): LogInput {
  const out: Record<string, unknown> = {}
  const seen = new WeakSet<object>()
  for (const key of Object.keys(input)) {
    const safeKey = scrubSecrets(key)
    if (SENSITIVE_KEY.test(key)) { out[safeKey] = '[redacted]'; continue }
    out[safeKey] = redactValue((input as Record<string, unknown>)[key], safeKey, 0, truncated, seen)
  }
  return out as LogInput
}

export function redact(input: LogInput): LogInput {
  return redactWithPaths(input, [])
}

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

const ANSI: Readonly<Record<string, string>> = {
  debug: '\x1b[90m', info: '\x1b[32m', warn: '\x1b[33m', error: '\x1b[31m',
  reset: '\x1b[0m', dim: '\x1b[2m',
}

function paint(text: string, code: string | undefined, color: boolean): string {
  return color && code ? `${code}${text}${ANSI.reset}` : text
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2).replace(/\.?0+$/, '')}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

/** Human-readable scalar. Strings quote on whitespace; arrays cap at eight. */
function formatValue(value: unknown, color = false): string {
  if (value instanceof Error) value = normalizeError(value)
  if (typeof value === 'string') {
    const bounded = truncateRaw(value, BUDGETS.maxStringChars)
    return /\s/.test(bounded) ? JSON.stringify(bounded) : bounded
  }
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean' || value === null || value === undefined) return String(value)
  if (Array.isArray(value)) {
    const shown = value.slice(0, 8).map(item => formatValue(item, color)).join(', ')
    const extra = value.length > 8 ? ` [… +${value.length - 8}]` : ''
    return `[${shown}]${extra}`
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.name === 'string' && typeof obj.message === 'string') {
      const code = typeof obj.code === 'string' || typeof obj.code === 'number' ? ` (${obj.code})` : ''
      return `${obj.name}: ${obj.message}${code}`
    }
    const pairs = Object.keys(obj).slice(0, 8).map(key => `${key}=${formatValue(obj[key], color)}`)
    if (Object.keys(obj).length > 8) pairs.push('[…]')
    return `{${pairs.join(', ')}}`
  }
  return String(value)
}

function isErrorLike(value: unknown): boolean {
  return value instanceof Error
    || (value !== null && typeof value === 'object'
      && typeof (value as Record<string, unknown>).name === 'string'
      && typeof (value as Record<string, unknown>).message === 'string')
}

interface HumanField { key?: string; value: unknown }

function humanFields(record: LogRecord, color: boolean): HumanField[] {
  const flat = record as Record<string, unknown>
  const data = (flat.data && typeof flat.data === 'object' ? flat.data : {}) as Record<string, unknown>
  const fields: HumanField[] = []
  const add = (key: string, value: unknown): void => {
    if (value !== undefined && value !== null) fields.push({ key, value })
  }
  const addDuration = (key: string, value: unknown, bare: boolean): void => {
    if (typeof value === 'number') {
      if (bare) fields.push({ value: formatDuration(value) })
      else fields.push({ key, value: formatDuration(value) })
    } else if (value !== undefined) add(key, value)
  }

  switch (record.event) {
    case 'request.completed':
      add('requestId', flat.requestId)
      add('status', flat.status)
      addDuration('durationMs', flat.durationMs, true)
      add('model', flat.model)
      if (Array.isArray(flat.phases)) {
        const degraded = flat.phases.filter((phase: unknown) =>
          phase !== null && typeof phase === 'object'
          && (phase as Record<string, unknown>).outcome !== 'ok')
        if (degraded.length > 0) add('phases', degraded)
      }
      add('tenant', flat.tenant)
      break
    case 'phase.degraded':
    case 'phase.failed':
      add('requestId', flat.requestId)
      add('phase', flat.phase ?? data.phase)
      addDuration('durationMs', flat.durationMs, true)
      break
    case 'plugin.failed':
      add('requestId', flat.requestId)
      add('plugin', flat.plugin)
      add('phase', flat.phase)
      add('policy', flat.policy)
      if (isErrorLike(data.error)) add('error', data.error)
      else if (isErrorLike(flat.error)) add('error', flat.error)
      break
    case 'alert.fired':
      add('alert', flat.alert)
      add('severity', flat.severity)
      add('value', flat.value)
      break
    case 'logging.degraded':
      add('sink', data.sink ?? flat.sink)
      add('reason', data.reason ?? flat.reason)
      add('dropped', data.dropped ?? flat.dropped)
      break
    default:
      add('requestId', flat.requestId)
      if (record.msg !== undefined) add('msg', record.msg)
      for (const key of Object.keys(data)) {
        if (key === '_truncated') continue
        add(key, data[key])
      }
      const reserved = new Set(['v', 'ts', 'level', 'type', 'component', 'event', 'msg',
        'requestId', 'tenant', 'data', 'status', 'durationMs', 'phases', 'stream'])
      for (const key of Object.keys(flat)) {
        if (reserved.has(key)) continue
        add(key, flat[key])
      }
      if (record.event.startsWith('lifecycle')) addDuration('durationMs', flat.durationMs, false)
      else addDuration('durationMs', flat.durationMs, false)
      add('tenant', flat.tenant)
      break
  }

  if (record.level === 'error' && !fields.some(field => field.key === 'error')) {
    const error = data.error ?? flat.error
    if (isErrorLike(error)) add('error', error)
  }
  if (Array.isArray(data._truncated) && data._truncated.length > 0) {
    add('truncated', data._truncated)
  }
  void color
  return fields
}

function timeOfDay(ts: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})\.(\d{3})/.exec(ts)
  return match ? `${match[1]}.${match[2]}` : ts.slice(11, 23)
}

/** One logical line; `msg` continuations are indented so grep still works. */
export function formatHuman(record: LogRecord, color = false): string {
  let msg = ''
  if (record.msg !== undefined) {
    const parts = String(record.msg).split('\n')
    msg = parts.length > 1 ? `\n${parts.slice(1).map(part => `    │ ${part}`).join('\n')}` : ''
  }
  const time = timeOfDay(record.ts)
  const level = paint(record.level.toUpperCase().padEnd(5), ANSI[record.level], color)
  const prefix = `${time} ${level}  ${paint(record.component.padEnd(19), undefined, color)}${record.event}`
  const fields = humanFields(record, color).map(({ key, value }) => {
    const rendered = formatValue(value, color)
    let out = key === undefined ? rendered : `${key}=${rendered}`
    if (key === 'requestId' && color) out = paint(out, ANSI.dim, color)
    if (key === 'status' && color) {
      const code = Number(value)
      out = paint(out, code >= 500 ? ANSI.error : code >= 400 ? ANSI.warn : code >= 200 ? ANSI.info : undefined, color)
    }
    return out
  })
  return `${prefix}${fields.length > 0 ? `  ${fields.join(' ')}` : ''}${msg}`
}

/** Exactly one parseable NDJSON line, never coloured. */
export function formatNdjson(record: LogRecord): string {
  try {
    return JSON.stringify(record)
  } catch {
    return JSON.stringify({
      v: 1, ts: record.ts, level: 'error', type: 'diagnostic',
      component: 'gateway.logging', event: 'logging.format_failed',
      msg: 'the record could not be serialized',
    })
  }
}

// ---------------------------------------------------------------------------
// Console sink
// ---------------------------------------------------------------------------

export function createConsoleSink(options: {
  stdout: (line: string) => void
  stderr: (line: string) => void
  format: 'pretty' | 'json'
  color?: boolean
}): LogSink {
  const color = options.color === true
  return {
    name: 'console',
    write(record: LogRecord): void {
      // An explicit hint wins: a legacy diagnostic can belong on stderr while
      // carrying `level: 'info'`. Absent a hint, severity still picks the
      // stream.
      const toStderr = record.stream === 'stderr' ? true
        : record.stream === 'stdout' ? false
          : record.level === 'warn' || record.level === 'error'
            || record.type === 'plugin_error' || record.type === 'alert' || record.type === 'logging'
      const line = options.format === 'json' ? formatNdjson(record) : formatHuman(record, color)
      ;(toStderr ? options.stderr : options.stdout)(`${line}\n`)
    },
  }
}

// ---------------------------------------------------------------------------
// File sink — best effort, lazy, rotating, never throws out
// ---------------------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function createFileSink(options: {
  path: string
  maxBytes: number
  retentionDays: number
  maxDays: number
  now?: () => Date
  /** One-shot, bounded degradation report; never called twice. */
  onError?: (error: unknown) => void
}): LogSink {
  const filePath = options.path
  const now = options.now ?? (() => new Date())
  const maxBytes = Math.max(1, options.maxBytes)
  const retentionDays = Math.max(0, options.retentionDays)
  const maxDays = Math.max(1, options.maxDays)
  const dir = dirname(filePath)
  const ext = extname(filePath) || '.ndjson'
  const stem = basename(filePath, extname(filePath) || basename(filePath))
  const archivePattern = new RegExp(`^${escapeRegExp(stem)}\\.(\\d{4}-\\d{2}-\\d{2})(?:\\.(\\d+))?${escapeRegExp(ext)}$`)

  let stream: WriteStream | undefined
  let bytes = 0
  let day = ''
  let chain: Promise<void> = Promise.resolve()
  let closed = false
  let broken = false

  /** A broken mirror is reported once, never silently. */
  const fail = (error: unknown): void => {
    if (broken) return
    broken = true
    try { options.onError?.(error) } catch { /* the reporter must never throw */ }
  }

  const utcDay = (): string => now().toISOString().slice(0, 10)

  async function closeStream(target: WriteStream): Promise<void> {
    if (target.destroyed || (target as WriteStream & { closed?: boolean }).closed) return
    try {
      const done = once(target, 'close')
      target.end()
      await done
    } catch {
      target.destroy()
    }
  }

  async function archiveActive(): Promise<void> {
    let size: number
    try {
      const info = await stat(filePath)
      if (!info.isFile()) return
      size = info.size
    } catch {
      return
    }
    if (size <= 0) return
    const date = day || utcDay()
    for (let index = 1; index < 10_000; index++) {
      const suffix = index === 1 ? '' : `.${index}`
      const candidate = join(dir, `${stem}.${date}${suffix}${ext}`)
      try {
        await stat(candidate)
      } catch {
        await rename(filePath, candidate)
        return
      }
    }
  }

  async function open(): Promise<void> {
    stream = createWriteStream(filePath, { flags: 'a' })
    stream.on('error', error => { fail(error) })
    await once(stream, 'open')
    day = utcDay()
    try {
      bytes = (await stat(filePath)).size
    } catch {
      bytes = 0
    }
  }

  async function prune(): Promise<void> {
    let entries: string[]
    try { entries = await readdir(dir) } catch { return }
    const cutoff = now().getTime() - retentionDays * 86_400_000
    const byDay = new Map<string, string[]>()
    for (const name of entries) {
      const match = archivePattern.exec(name)
      if (match === null) continue
      const file = join(dir, name)
      const date = match[1] ?? ''
      if (Date.parse(`${date}T00:00:00Z`) < cutoff) {
        await unlink(file).catch(() => undefined)
        continue
      }
      const list = byDay.get(date) ?? []
      list.push(file)
      byDay.set(date, list)
    }
    const days = [...byDay.keys()].sort().reverse()
    for (const old of days.slice(maxDays)) {
      for (const file of byDay.get(old) ?? []) await unlink(file).catch(() => undefined)
    }
  }

  async function writeLine(line: string): Promise<void> {
    if (closed || broken) return
    const today = utcDay()
    if (stream === undefined) {
      await mkdir(dir, { recursive: true })
      let needRotate = false
      try {
        const info = await stat(filePath)
        bytes = info.size
        const mtimeDay = new Date(info.mtimeMs).toISOString().slice(0, 10)
        day = mtimeDay
        needRotate = mtimeDay !== today || info.size >= maxBytes
      } catch {
        bytes = 0
        day = today
      }
      if (needRotate) await archiveActive()
      await open()
      await prune()
    } else if (day !== today || bytes >= maxBytes) {
      const previous = stream
      stream = undefined
      await closeStream(previous)
      await archiveActive()
      await open()
    }
    if (stream === undefined || broken) return
    const accepted = stream.write(line)
    bytes += Buffer.byteLength(line)
    // Backpressure is awaited here, in the sink's own serialized chain —
    // never on the emitter. No per-record fsync.
    if (!accepted) await once(stream, 'drain')
  }

  return {
    name: 'file',
    write(record: LogRecord): void {
      if (closed) return
      const line = `${formatNdjson(record)}\n`
      chain = chain.then(() => writeLine(line)).catch(error => { fail(error) })
    },
    async flush(): Promise<void> {
      try { await chain } catch (error) { fail(error) }
    },
    async close(): Promise<void> {
      closed = true
      try { await chain } catch (error) { fail(error) }
      const target = stream
      stream = undefined
      if (target !== undefined) await closeStream(target)
    },
  }
}

// ---------------------------------------------------------------------------
// Facade
// ---------------------------------------------------------------------------

const NOOP_METRICS: LogMetrics = {
  droppedTotal: () => undefined,
  queueBytes: () => undefined,
  sinkErrors: () => undefined,
  flushMs: () => undefined,
}

interface ReportContext {
  readonly metrics: LogMetrics
  readonly nowMs: () => number
  readonly health: (reason: string, sink: string, dropped: number, queue?: SinkQueue) => void
}

/** One bounded queue and one drain loop per sink, mirroring `DeferredWork`. */
class SinkQueue {
  /** Declared as a field, not a parameter property: the CLI runs on Node's strip-only TS. */
  readonly sink: LogSink
  private readonly buffer: Array<{ record: LogRecord; bytes: number }> = []
  private readonly maxRecords: number
  private readonly maxBytes: number
  private readonly report: ReportContext
  private bytes = 0
  private dropped = 0
  private inFlight: Promise<void> | undefined
  private timer: NodeJS.Timeout | undefined
  private scheduled = false
  private closed = false
  private enospcReported = false

  constructor(sink: LogSink, limits: LogQueueLimits, report: ReportContext) {
    this.sink = sink
    this.maxRecords = Math.max(1, limits.maxRecords)
    this.maxBytes = Math.max(1, limits.maxBytes)
    this.report = report
  }

  get pendingRecords(): number { return this.buffer.length }
  get pendingBytes(): number { return this.bytes }
  get droppedItems(): number { return this.dropped }

  push(record: LogRecord): void {
    const bytes = estimateBytes(record)
    if (this.closed) { this.noteDrop(1, 'queue-closed'); return }
    while (this.buffer.length > 0 && !this.fits(bytes)) this.evictOldest()
    if (!this.fits(bytes) && this.buffer.length > 0) { this.noteDrop(1, 'queue-full'); return }
    this.buffer.push({ record, bytes })
    this.bytes += bytes
    this.report.metrics.queueBytes(this.sink.name, this.bytes)
    this.schedule()
  }

  async flush(reason: string): Promise<void> {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    await this.drain()
    if (this.sink.flush !== undefined) await this.sink.flush(reason)
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    try {
      await this.drain()
      if (this.buffer.length > 0) {
        this.noteDrop(this.buffer.length, 'close-leftover')
        this.buffer.length = 0
        this.bytes = 0
        this.report.metrics.queueBytes(this.sink.name, 0)
      }
      if (this.sink.close !== undefined) await this.sink.close()
    } catch (error) {
      this.noteError(error)
    }
  }

  private fits(bytes: number): boolean {
    return this.buffer.length < this.maxRecords && this.bytes + bytes <= this.maxBytes
  }

  private evictOldest(): void {
    const oldest = this.buffer.shift()
    if (oldest === undefined) return
    this.bytes -= oldest.bytes
    this.noteDrop(1, 'queue-full')
  }

  private noteDrop(count: number, reason: string): void {
    this.dropped += count
    try { this.report.metrics.droppedTotal({ sink: this.sink.name, reason }) } catch { /* metrics must not break logging */ }
    this.report.health(reason, this.sink.name, count, this)
  }

  private noteError(error: unknown): void {
    try { this.report.metrics.sinkErrors(this.sink.name) } catch { /* ignore */ }
    const code = error !== null && typeof error === 'object'
      ? (error as { code?: unknown }).code : undefined
    if (code === 'ENOSPC' && !this.enospcReported) {
      this.enospcReported = true
      this.report.health('enospc', this.sink.name, 0, this)
    } else {
      this.report.health('sink-error', this.sink.name, 0, this)
    }
  }

  private schedule(): void {
    if (this.closed || this.scheduled || this.inFlight !== undefined) return
    const full = this.buffer.length >= DRAIN_RECORDS || this.bytes >= DRAIN_BYTES
    if (full) {
      if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
      this.scheduled = true
      queueMicrotask(() => { this.scheduled = false; void this.drain() })
      return
    }
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.drain() }, DRAIN_MS)
    this.timer.unref?.()
  }

  private drain(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight
    if (this.buffer.length === 0) return Promise.resolve()
    const run = async (): Promise<void> => {
      const started = this.report.nowMs()
      while (this.buffer.length > 0) {
        const batch: LogRecord[] = []
        let batchBytes = 0
        while (this.buffer.length > 0 && batch.length < DRAIN_RECORDS
          && batchBytes + (this.buffer[0]?.bytes ?? 0) <= DRAIN_BYTES) {
          const entry = this.buffer.shift()
          if (entry === undefined) break
          this.bytes -= entry.bytes
          batch.push(entry.record)
          batchBytes += entry.bytes
        }
        this.report.metrics.queueBytes(this.sink.name, this.bytes)
        for (const record of batch) {
          try {
            const result = this.sink.write(record) as void | Promise<void>
            if (result !== undefined && typeof (result as Promise<void>).then === 'function') await result
          } catch (error) {
            this.noteError(error)
            this.noteDrop(1, 'sink-error')
          }
        }
      }
      try { this.report.metrics.flushMs(this.sink.name, Math.max(0, this.report.nowMs() - started)) } catch { /* ignore */ }
    }
    this.inFlight = run().finally(() => {
      this.inFlight = undefined
      if (!this.closed && this.buffer.length > 0) this.schedule()
    })
    return this.inFlight
  }
}

/** A bounded byte estimate; the record has already been bounded. */
function estimateBytes(value: unknown, depth = 0): number {
  if (typeof value === 'string') return value.length * 2 + 2
  if (typeof value === 'number') return 12
  if (typeof value === 'boolean') return 6
  if (value === null || value === undefined) return 4
  if (Array.isArray(value)) {
    if (depth >= BUDGETS.maxDepth) return 8
    return 2 + value.slice(0, BUDGETS.maxArrayItems).reduce((sum, item) => sum + estimateBytes(item, depth + 1), 0)
  }
  if (typeof value === 'object') {
    if (depth >= BUDGETS.maxDepth) return 8
    const obj = value as Record<string, unknown>
    return Object.keys(obj).slice(0, BUDGETS.maxArrayItems).reduce((sum, key) =>
      sum + key.length * 2 + estimateBytes(obj[key], depth + 1), 2)
  }
  return 8
}

/** Resolve a promise or a deadline, never rejecting and never leaking a timer. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>(resolve => {
    let done = false
    const finish = (value: T | undefined): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), ms)
    timer.unref?.()
    work.then(value => finish(value), () => finish(undefined))
  })
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const stdout = options.stdout ?? (() => undefined)
  const stderr = options.stderr ?? (() => undefined)
  const now = options.now ?? (() => new Date())
  const format: 'pretty' | 'json' = options.format === 'pretty' ? 'pretty'
    : options.format === 'json' ? 'json'
      : options.isTTY === true ? 'pretty' : 'json'
  const minimum = options.level ?? 'debug'
  const flushTimeoutMs = Math.min(10_000, Math.max(0, options.flushTimeoutMs ?? 3_000))
  const healthThrottleMs = Math.max(0, options.healthThrottleMs ?? 1_000)
  const healthWriter = options.healthWriter ?? stderr
  const metrics = options.metrics ?? NOOP_METRICS
  const limits: LogQueueLimits = {
    maxRecords: options.queue?.maxRecords ?? DEFAULT_QUEUE.maxRecords,
    maxBytes: options.queue?.maxBytes ?? DEFAULT_QUEUE.maxBytes,
  }

  const sinks: readonly LogSink[] = [createConsoleSink({
    stdout, stderr, format, color: false,
  }), ...(options.sinks ?? [])]

  let lastHealthAt = Number.NEGATIVE_INFINITY
  let closed = false

  const health = (reason: string, sink: string, dropped: number, queue?: SinkQueue): void => {
    const at = now().getTime()
    if (at - lastHealthAt < healthThrottleMs) return
    lastHealthAt = at
    const record: MutableRecord = {
      v: 1,
      ts: new Date(at).toISOString(),
      level: 'warn',
      type: 'logging',
      component: 'gateway.logging',
      event: 'logging.degraded',
      data: {
        sink, reason, dropped,
        pendingRecords: queue?.pendingRecords ?? 0,
        pendingBytes: queue?.pendingBytes ?? 0,
      },
    }
    try {
      const line = format === 'json' ? formatNdjson(record as LogRecord) : formatHuman(record as LogRecord, false)
      healthWriter(`${line}\n`)
    } catch { /* the emergency path must not throw either */ }
  }

  const report: ReportContext = {
    metrics,
    nowMs: () => now().getTime(),
    health,
  }
  const queues = sinks.map(sink => new SinkQueue(sink, limits, report))
  const consoleQueue = queues[0]

  return {
    emit(input: LogInput, emitOptions: EmitOptions = {}): void {
      if (closed) return
      try {
        const configured = LEVELS[minimum]
        const incoming = LEVELS[input.level]
        if (configured === undefined || incoming === undefined || incoming < configured) return
        const truncated: string[] = []
        const snapshot: Record<string, unknown> = {}
        for (const key of Object.keys(input)) {
          if (key === 'v' || key === 'ts') continue
          snapshot[key] = cloneBounded((input as Record<string, unknown>)[key], key, 0, truncated, new WeakSet<object>())
        }
        const record = redactWithPaths(snapshot as LogInput, truncated) as unknown as MutableRecord
        if (record.stream !== 'stdout' && record.stream !== 'stderr') delete record.stream
        record.v = 1
        record.ts = now().toISOString()
        if (truncated.length > 0) {
          const data = record.data
          record.data = isRecord(data)
            ? { ...data, _truncated: truncated }
            : { _truncated: truncated }
        }
        for (const queue of queues) queue.push(record as LogRecord)
        // A console sink drains synchronously: `drain()` only awaits async sink
        // writes, and the console writer is synchronous. No file I/O happens
        // on the caller's turn.
        if (emitOptions.syncConsole === true && consoleQueue !== undefined) void consoleQueue.flush('sync-console')
      } catch {
        health('emit-error', 'logger', 1)
      }
    },

    async flush(reason: string): Promise<void> {
      await Promise.all(queues.map(queue => withDeadline(queue.flush(reason), flushTimeoutMs)))
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      await Promise.all(queues.map(queue => withDeadline(queue.close(), flushTimeoutMs)))
    },

    stats(): { pendingRecords: number; pendingBytes: number; droppedItems: number } {
      return queues.reduce((total, queue) => ({
        pendingRecords: total.pendingRecords + queue.pendingRecords,
        pendingBytes: total.pendingBytes + queue.pendingBytes,
        droppedItems: total.droppedItems + queue.droppedItems,
      }), { pendingRecords: 0, pendingBytes: 0, droppedItems: 0 })
    },
  }
}

// ---------------------------------------------------------------------------
// Legacy line adapter — full diagnostic coverage
// ---------------------------------------------------------------------------

/** The wire shape of a pre-facade diagnostic line: every key stays flat. */
export type LegacyLine = {
  readonly type: LogType
  readonly event: string
  /** Preserve a legacy line's stream without lying about its severity. */
  readonly stream?: 'stdout' | 'stderr'
} & Readonly<Record<string, unknown>>

/** Canonical component for a legacy line; unknown families stay runtime-level. */
const LEGACY_COMPONENT: Readonly<Partial<Record<LogType, LogComponent>>> = {
  access: 'gateway.http',
  alert: 'gateway.alert',
  lifecycle: 'gateway.lifecycle',
  plugin_error: 'gateway.plugin',
  logging: 'gateway.logging',
}

/**
 * Emit a formerly-bare `console.error(JSON.stringify({...}))` line through the
 * facade. `type`, `event` and all extra keys are copied verbatim, then the
 * facade adds its envelope, bounds and redaction. The component is derived so
 * callers never have to choose one. The stream follows `level` unless the line
 * carries an explicit `stream` hint — that is how a legacy stderr diagnostic
 * keeps its consumers without being mislabelled `ERROR`.
 */
export function emitLine(
  logger: Logger,
  level: LogLevel,
  line: LegacyLine,
  emitOptions?: EmitOptions,
): void {
  logger.emit(
    { ...line, level, component: LEGACY_COMPONENT[line.type] ?? 'gateway.runtime' },
    emitOptions,
  )
}

/**
 * Console writers for a facade instance that replaces direct `console.*`
 * diagnostic calls. The sink appends one newline; `console.log`/`console.error`
 * append their own, so strip it. Routing through `console.*` keeps the
 * in-process spies that already observe these lines working untouched.
 */
export function consoleWriters(): { stdout: (line: string) => void; stderr: (line: string) => void } {
  return {
    stdout: line => { console.log(line.replace(/\n$/, '')) },
    stderr: line => { console.error(line.replace(/\n$/, '')) },
  }
}
