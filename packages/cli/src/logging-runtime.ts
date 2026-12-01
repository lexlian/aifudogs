// SPDX-License-Identifier: Apache-2.0
/**
 * The one boot-time logger factory for long-running CLI processes. Both the data plane and the standalone control plane build their
 * logger here, so `deploymentConfig.logging` means the same thing on either
 * listener. Each call returns a fresh instance with its own bounded queues.
 */

import { resolve } from 'node:path'
import { resolveLoggingConfig, resolvePaths } from './config.ts'
import type { CliConfig } from './config.ts'
import { consoleWriters, createFileSink, createLogger } from './logging.ts'
import type { LogMetrics, LogSink, Logger } from './logging.ts'

export interface RuntimeLoggerOptions {
  /** Forward sink counters to the process's own metrics registry. */
  readonly metrics?: LogMetrics
  /** Observe the one-shot file-mirror degradation report. */
  readonly onFileUnavailable?: (error: unknown) => void
}

export function createRuntimeLogger(config: CliConfig, options: RuntimeLoggerOptions = {}): Logger {
  const logging = resolveLoggingConfig(config)
  const sinks: LogSink[] = []
  if (logging.file.enabled) {
    let reported = false
    sinks.push(createFileSink({
      path: resolve(resolvePaths(config).dataDir, logging.file.path),
      maxBytes: logging.file.rotation.maxBytes,
      maxDays: logging.file.rotation.maxDays,
      retentionDays: logging.file.rotation.retentionDays,
      // An unwritable mirror is a one-shot health line on stderr, never
      // a silent loss and never a re-entry into the logger's own queue.
      onError: error => {
        if (reported) return
        reported = true
        process.stderr.write(`${JSON.stringify({
          v: 1,
          type: 'logging',
          level: 'error',
          component: 'gateway.logging',
          event: 'logging.file.unavailable',
          msg: 'the file log mirror is unavailable; continuing without it',
          error: error instanceof Error ? error.message : String(error),
        })}\n`)
        options.onFileUnavailable?.(error)
      },
    }))
  }
  return createLogger({
    level: logging.level,
    format: logging.format,
    isTTY: process.stdout.isTTY === true,
    // Route through console.* so in-process observers of the pre-facade lines
    // keep working (consoleWriters strips the sink's trailing newline).
    ...consoleWriters(),
    sinks,
    queue: {
      maxRecords: logging.file.queue.maxBufferedRecords,
      maxBytes: logging.file.queue.maxBufferedBytes,
    },
    flushTimeoutMs: logging.shutdown.flushTimeoutMs,
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
  })
}
