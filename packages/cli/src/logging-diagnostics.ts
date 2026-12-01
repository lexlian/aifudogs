// SPDX-License-Identifier: Apache-2.0
/**
 * Diagnostic channel for lines that used to be bare
 * `console.error(JSON.stringify({...}))` calls.
 *
 * Every line becomes a canonical `LogRecord`: the flat keys stay verbatim,
 * redaction/bounds/envelope come from the facade, and the file sink sees the
 * same record. A channel can be attached to a running gateway's logger; until
 * then it uses its own fallback instance so standalone helpers remain
 * observable and never need a `console.*` call of their own.
 */

import { consoleWriters, createLogger, emitLine } from './logging.ts'
import type { LegacyLine, LogLevel, Logger } from './logging.ts'

export type DiagnosticEmitter = (level: LogLevel, line: LegacyLine) => void

export interface DiagnosticChannel {
  /** Emit one diagnostic; console is drained in this turn, the file sink is not. */
  readonly diagnostic: DiagnosticEmitter
  /** Attach the running process's logger (file sink included). */
  readonly install: (logger: Logger) => void
  /** Detach only our own logger; a newer instance must not be cleared. */
  readonly retire: (logger: Logger) => void
}

/**
 * Console writers for diagnostics. Routing through `console.log`/`console.error`
 * (rather than `process.stdout.write`) keeps in-process consumers that already
 * observe these lines working, and strips only the newline the sink appends.
 */
export function createDiagnostics(options: {
  readonly stdout?: (line: string) => void
  readonly stderr?: (line: string) => void
} = {}): DiagnosticChannel {
  const writers = options.stdout === undefined && options.stderr === undefined
    ? consoleWriters()
    : {
      stdout: options.stdout ?? consoleWriters().stdout,
      stderr: options.stderr ?? consoleWriters().stderr,
    }
  // Match the installed runtime logger's format resolution: the fallback is
  // used only before `install()`, but a format change mid-startup (JSON then
  // pretty on a TTY) makes the same channel look like two different systems.
  const fallback = createLogger({
    ...writers,
    format: 'auto',
    isTTY: process.stdout.isTTY === true,
  })
  let active: Logger | undefined
  return {
    diagnostic(level, line) {
      // These lines replace synchronous console calls: keep them observable in
      // the emitting turn. Request-path emissions (access, plugin_error) must
      // not pass this flag.
      emitLine(active ?? fallback, level, line, { syncConsole: true })
    },
    install(logger) { active = logger },
    retire(logger) { if (active === logger) active = undefined },
  }
}

/** Standalone default for helpers that are not given a channel explicitly. */
export const diagnostic: DiagnosticEmitter = createDiagnostics().diagnostic
