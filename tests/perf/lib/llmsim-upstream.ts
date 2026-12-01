// SPDX-License-Identifier: Apache-2.0
/**
 * `llmsim` adapter for the perf traffic utility.
 *
 * The native package is resolved lazily so environments without the binding
 * can still import this module (and select the inline fallback). The npm
 * tarball does not ship scenario JSON, so the fixtures under
 * `tests/perf/fixtures/llmsim-scenarios` are vendored and passed explicitly.
 */

import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { UpstreamFactory, UpstreamHandle, UpstreamStartOptions, UpstreamStats } from './types.ts'

/** The version pinned by the workspace when this adapter was written. */
const PINNED_VERSION = '0.9.0'

/** Scenarios are loaded from this source file's tree, not from the tarball. */
const SCENARIOS_DIR = fileURLToPath(new URL('../fixtures/llmsim-scenarios/', import.meta.url))

/** `sim.stats()` counters; snake_case is the published shape, camelCase is tolerated. */
interface LlmSimStatsRaw {
  readonly [key: string]: unknown
}

/** The part of the in-process server this adapter depends on. */
interface LlmSimServer {
  readonly openaiBaseUrl: string
  stats(): LlmSimStatsRaw
  stop(): Promise<void>
}

/** Local shape of `llmsim`'s public wrapper — never imported at module scope. */
interface LlmSimModule {
  readonly Server: {
    start(options: {
      readonly latency?: string
      readonly targetTokens?: number
      readonly config?: {
        readonly errors?: Readonly<Record<string, number>>
        readonly validation?: { readonly strict_models?: boolean }
      }
      readonly scenarios?: string
    }): Promise<LlmSimServer>
  }
  readonly version?: string
}

/**
 * Resolve the package to a URL without requiring it at module load time.
 * `import.meta.resolve` is preferred; Node's `require.resolve` is the
 * equivalent fallback for runners that do not expose it on `import.meta`.
 */
function llmsimUrl(): string {
  try {
    const resolve = import.meta.resolve
    if (typeof resolve === 'function') return resolve('llmsim')
  } catch {
    // Fall through to the resolver below.
  }
  return pathToFileURL(createRequire(import.meta.url).resolve('llmsim')).href
}

/** Read a counter from either naming convention, defaulting to zero. */
function counter(raw: LlmSimStatsRaw, snake: string, camel: string): number {
  const value = raw[snake] ?? raw[camel]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Zeroed counters for a stopped server whose `stats()` throws. */
function zeroStats(): UpstreamStats {
  return { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 }
}

/** Build error rates, omitting keys the caller did not supply. */
function errorRatesOf(options: UpstreamStartOptions): Record<string, number> {
  const rates: Record<string, number> = {}
  const source = options.errorRates
  if (source?.rateLimit !== undefined) rates.rate_limit_rate = source.rateLimit
  if (source?.serverError !== undefined) rates.server_error_rate = source.serverError
  if (source?.timeout !== undefined) rates.timeout_rate = source.timeout
  return rates
}

export const llmsimUpstream: UpstreamFactory = {
  kind: 'llmsim',

  available(): boolean {
    try {
      llmsimUrl()
      return true
    } catch {
      return false
    }
  },

  async start(options: UpstreamStartOptions = {}): Promise<UpstreamHandle> {
    // A variable specifier keeps the missing package from being a static
    // dependency: TypeScript cannot resolve it and Node loads it only here.
    const specifier = llmsimUrl()
    const module = (await import(specifier)) as LlmSimModule
    const sim = await module.Server.start({
      latency: options.latency ?? 'instant',
      ...(options.targetTokens === undefined ? {} : { targetTokens: options.targetTokens }),
      config: {
        errors: errorRatesOf(options),
        validation: { strict_models: false },
      },
      scenarios: options.scenariosPath ?? SCENARIOS_DIR,
    })

    const version = typeof module.version === 'string' && module.version ? module.version : PINNED_VERSION
    let closing: Promise<void> | undefined

    return {
      kind: 'llmsim',
      version,
      openaiBaseUrl: sim.openaiBaseUrl,
      upstreamModel: 'gpt-5',

      markerFor(scenario: string, markerOptions?: { seed?: number; speed?: number }): string {
        let marker = `[[llmsim:${scenario}`
        if (markerOptions?.seed !== undefined) marker += ` seed=${markerOptions.seed}`
        if (markerOptions?.speed !== undefined) marker += ` speed=${markerOptions.speed}`
        return `${marker}]]`
      },

      stats(): UpstreamStats {
        let raw: LlmSimStatsRaw
        try {
          raw = sim.stats() ?? {}
        } catch {
          // `stats()` rejects once the server is stopped; counters are still
          // a best-effort oracle, never a reason to fail the caller.
          return zeroStats()
        }
        const errors = counter(raw, 'total_errors', 'totalErrors')
        const byKind =
          counter(raw, 'rate_limit_errors', 'rateLimitErrors') +
          counter(raw, 'server_errors', 'serverErrors') +
          counter(raw, 'timeout_errors', 'timeoutErrors')
        return {
          requests: counter(raw, 'total_requests', 'totalRequests'),
          promptTokens: counter(raw, 'prompt_tokens', 'promptTokens'),
          completionTokens: counter(raw, 'completion_tokens', 'completionTokens'),
          totalTokens: counter(raw, 'total_tokens', 'totalTokens'),
          errors: errors > 0 ? errors : byKind,
        }
      },

      close(): Promise<void> {
        // llmsim's stop() is already idempotent; pin one promise so repeated
        // calls from the driver and its `finally` share the same stop.
        closing ??= sim.stop()
        return closing
      },
    }
  },
}
