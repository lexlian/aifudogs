// SPDX-License-Identifier: Apache-2.0
/**
 * Cordis → structured-logging bridge.
 *
 * Cordis calls exporters synchronously inside the `ctx.logger.*` caller and does
 * not guard the call (`vendor/cordis/src/logger.ts:154-158`). Everything this
 * module does — including a throwing facade or a hostile `Message` — must be
 * contained here, or a log call would break request handling. The bridge is an
 * input adapter only: it never registers an exporter, never touches a sink and
 * never registers `logger-console`; the caller owns registration and disposal.
 *
 * This module imports the facade as *types only*, so loading it has no runtime
 * dependency on `logging.ts` being built. The Cordis types are re-declared here
 * structurally: only `gateway-plugin` may import the framework, and
 * the boundary gate rejects a framework import from `cli/src` outright.
 * A structural subset is enough — the returned exporter is accepted by Cordis'
 * `ctx.logger.exporter()` without naming that type.
 */

import type { LogComponent, LogInput, LogLevel, LogType, Logger } from './logging.ts'

/** Structural subset of Cordis' `LoggerType` (no framework import). */
export type CordisLogType = 'error' | 'info' | 'warn' | 'debug'

/** Structural subset of Cordis' `Message` (only the fields this adapter reads). */
export interface CordisMessage {
  sn: number
  ts: number
  name: string
  type: CordisLogType
  level: number
  args: unknown[]
}

/** Structural subset of Cordis' `Exporter`; assignable to the framework type. */
export interface CordisExporter {
  export(message: CordisMessage): void
}

/** The closed component set from Appendix C; anything else falls back. */
const COMPONENTS: ReadonlySet<string> = new Set<LogComponent>([
  'gateway.http',
  'gateway.runtime',
  'gateway.plugin',
  'gateway.lifecycle',
  'gateway.alert',
  'gateway.logging',
])

const LEVELS = new Map<CordisLogType, LogLevel>([
  ['error', 'error'],
  ['warn', 'warn'],
  ['info', 'info'],
  ['debug', 'debug'],
])

const FALLBACK_COMPONENT: LogComponent = 'gateway.runtime'
const FALLBACK_LEVEL: LogLevel = 'info'
const BRIDGE_TYPE: LogType = 'diagnostic'

/** Initialization-time budgets; never derived from message content. */
const MAX_ARGS = 8
const MAX_MSG_CHARS = 512
const MAX_DEGRADATION_REPORTS = 3
const DEFAULT_THROTTLE_MS = 1_000

export interface LoggingExporterOptions {
  /** Dedicated degradation writer. Defaults to a guarded `process.stderr.write`. */
  readonly stderr?: (line: string) => void
  /** Injectable clock so degradation throttling is deterministic in tests. */
  readonly now?: () => number
  /** Minimum separation between degradation lines. The first is always written. */
  readonly throttleMs?: number
}

/**
 * Build a Cordis `Exporter` that hands bounded, snapshot records to the facade.
 *
 * `v` and `ts` are deliberately absent: the facade owns the envelope. `Message.sn`
 * is optionally carried flat as `cordisSn`, and a truncated `msg` records its
 * truncation in `data._truncated` (truncation is visible, never silent).
 */
export function createLoggingExporter(logger: Logger, options: LoggingExporterOptions = {}): CordisExporter {
  const stderr = options.stderr ?? defaultStderr
  const now = options.now ?? Date.now
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS
  let lastReportAt: number | undefined
  let reports = 0

  /** Best effort by construction: no path from here may throw. */
  const report = (reason: string, error: unknown): void => {
    try {
      if (reports >= MAX_DEGRADATION_REPORTS) return
      const at = Number(now())
      if (lastReportAt !== undefined && Number.isFinite(at) && at - lastReportAt < throttleMs) return
      lastReportAt = at
      reports += 1
      stderr(degradationLine(reason, error))
    } catch {
      // A writer that throws is the last failure we can afford to ignore.
    }
  }

  return {
    export(message: CordisMessage): void {
      try {
        logger.emit(snapshotOf(message))
      } catch (error) {
        report('emit-failed', error)
      }
    },
  }
}

/** Translate one Cordis message into an I/O-free, bounded caller snapshot. */
function snapshotOf(message: CordisMessage): LogInput {
  const level = levelOf(message.type)
  const { text, truncated } = messageText(argsOf(message.args))
  const sn = safeSn(message.sn)
  // Build the snapshot in one literal: `LogInput`'s extra keys are readonly on
  // reads, so conditional spreads keep the extra fields type-safe.
  return {
    level,
    type: BRIDGE_TYPE,
    component: componentOf(message.name),
    event: `cordis.${level}`,
    ...(text === undefined ? {} : { msg: text }),
    ...(sn === undefined ? {} : { cordisSn: sn }),
    ...(truncated ? { data: { _truncated: ['msg'] } } : {}),
  }
}

function levelOf(type: unknown): LogLevel {
  const level = typeof type === 'string' ? LEVELS.get(type as CordisLogType) : undefined
  return level ?? FALLBACK_LEVEL
}

function componentOf(name: unknown): LogComponent {
  return typeof name === 'string' && COMPONENTS.has(name)
    ? name as LogComponent
    : FALLBACK_COMPONENT
}

function safeSn(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Copy only a small prefix of `args`; never hand the caller's array to the facade. */
function argsOf(args: unknown): readonly unknown[] {
  if (!Array.isArray(args)) return []
  const prefix: unknown[] = []
  for (const arg of args) {
    if (prefix.length >= MAX_ARGS) break
    prefix.push(arg)
  }
  return prefix
}

/**
 * Bounded printf-style rendering. Only primitive values are stringified; an
 * object becomes `[Object]` / `[Array]` without reading properties, so hostile
 * getters, `toJSON` hooks and cycles cannot run on the caller's stack.
 */
function messageText(args: readonly unknown[]): { text: string | undefined; truncated: boolean } {
  if (args.length === 0) return { text: undefined, truncated: false }
  const head = args[0]
  const format = typeof head === 'string' ? boundedString(head).text : ''
  const rest = typeof head === 'string' ? args.slice(1) : args
  let index = 0
  let out = format.replace(/%([a-zA-Z%])/g, (match, char: string): string => {
    if (char === '%') return '%'
    if (index >= rest.length) return match
    const value = rest[index++]
    switch (char) {
      case 's': case 'o': case 'O': return safeText(value)
      case 'd': case 'i': return safeNumber(value, true)
      case 'f': return safeNumber(value, false)
      case 'c': case 'C': return ''
      default: return match
    }
  })
  for (; index < rest.length; index += 1) {
    out += ` ${safeText(rest[index])}`
    if (out.length >= MAX_MSG_CHARS) break
  }
  return boundedString(out)
}

function boundedString(value: string): { text: string; truncated: boolean } {
  if (value.length <= MAX_MSG_CHARS) return { text: value, truncated: false }
  return { text: `${value.slice(0, MAX_MSG_CHARS - 1)}…`, truncated: true }
}

function safeText(value: unknown): string {
  try {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
      || typeof value === 'boolean' || value === null || value === undefined) {
      return boundedString(String(value)).text
    }
    if (value instanceof Error) {
      const name = safeProperty(value, 'name', 'Error')
      const message = safeProperty(value, 'message', '')
      return boundedString(message === '' ? name : `${name}: ${message}`).text
    }
    return Array.isArray(value) ? '[Array]' : '[Object]'
  } catch {
    return '[unprintable]'
  }
}

function safeProperty(value: object, key: string, fallback: string): string {
  try {
    const result = (value as Record<string, unknown>)[key]
    return typeof result === 'string' && result !== '' ? boundedString(result).text : fallback
  } catch {
    return fallback
  }
}

function safeNumber(value: unknown, integer: boolean): string {
  try {
    const numeric = Number(value)
    return boundedString(String(integer ? Math.trunc(numeric) : numeric)).text
  } catch {
    return 'NaN'
  }
}

/** One short, fixed-shape JSON line: the health path for a dead bridge. */
function degradationLine(reason: string, error: unknown): string {
  return JSON.stringify({
    v: 1,
    level: 'warn',
    type: 'logging',
    component: 'gateway.logging',
    event: 'cordis_bridge.degraded',
    msg: 'cordis logging bridge failed; cordis diagnostics remain active',
    data: { reason, error: safeText(error) },
  })
}

function defaultStderr(line: string): void {
  try {
    process.stderr.write(`${line}\n`)
  } catch {
    // No writable stderr; there is nowhere left to report degradation.
  }
}
