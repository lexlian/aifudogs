// SPDX-License-Identifier: Apache-2.0
/**
 * The optional local-runtime readiness probe.
 *
 * The gateway's own readiness checks (`readiness.ts`) answer "is this process
 * ready to take traffic?". They say nothing about a **local model server**,
 * which can be awake, asleep, loading a model, or mid-hot-swap while its
 * process is alive. Without a probe the operator discovers a loading runtime
 * only after a request fails with `local_model_loading`.
 *
 * The probe is **opt-in per provider**: a deployment that does not configure a
 * target never dials anything, and an absent probe is not a fault. It is
 * deliberately cheap — one `GET` of a health path with a short timeout — so a
 * load balancer polling `/readyz` cannot turn readiness into traffic on the
 * local runtime.
 *
 * The probe dials the configured endpoint directly and does **not** run the
 * SSRF egress policy: a local runtime is by definition on a loopback address,
 * and the target only exists because an operator wrote it down. The egress
 * guard still applies to the request path that carries caller data.
 */

/** The default probe timeout: short enough to keep `/readyz` responsive. */
export const DEFAULT_UPSTREAM_PROBE_TIMEOUT_MS = 750

/** The health path a local runtime is assumed to expose when none is configured. */
export const DEFAULT_UPSTREAM_HEALTH_PATH = '/health'

/**
 * What one probe observed.
 *
 * - `ready` — the runtime answered 2xx; it can take a request now.
 * - `loading` — the runtime answered 503 (or its body names a model load):
 *   it is alive but the model is not resident yet.
 * - `unreachable` — a transport failure, a timeout, or any other status.
 * - `skipped` — the operator disabled the probe or left no base URL; nothing
 *   was dialled, and this is never a fault.
 */
export type UpstreamProbeState = 'loading' | 'ready' | 'unreachable' | 'skipped'

/** One provider the readiness probe watches. */
export interface UpstreamProbeTarget {
  /** The provider id, echoed in the result and used in the `/readyz` block. */
  readonly id: string
  /** The endpoint base, including the API version segment (`http://127.0.0.1:8000/v1`). */
  readonly baseUrl: string
  /**
   * The health path. An absolute path (`/health`) resolves against the base's
   * **origin**; a relative one (`models`) resolves against `baseUrl`. Defaults
   * to {@link DEFAULT_UPSTREAM_HEALTH_PATH}.
   */
  readonly healthPath?: string
  /**
   * Whether an unhealthy upstream makes `/readyz` fail. Defaults to `false`:
   * a loading local model is reported, not treated as a gateway fault.
   */
  readonly required?: boolean
  /** Whether to probe at all. Defaults to `true`; `false` reports `skipped`. */
  readonly enabled?: boolean
  /** Extra request headers (for a runtime that gates its health route). */
  readonly headers?: Readonly<Record<string, string>>
  /** A per-target timeout, overriding the group's. */
  readonly timeoutMs?: number
}

/** What one probe reports, as it appears in the `/readyz` body. */
export interface UpstreamProbeResult {
  /** The provider id. */
  readonly id: string
  /** The observed state. */
  readonly state: UpstreamProbeState
  /** Whether the operator marked this upstream required. */
  readonly required: boolean
  /** Human-readable detail: the status, the failure, or why it was skipped. */
  readonly detail: string
  /** The probe's round-trip time, when a request was made. */
  readonly latencyMs?: number
  /** When the probe was issued (ISO 8601). */
  readonly checkedAt: string
}

/** The options one probe call is made with. */
export interface UpstreamProbeOptions {
  /** The timeout; defaults to {@link DEFAULT_UPSTREAM_PROBE_TIMEOUT_MS}. */
  readonly timeoutMs?: number
  /** The HTTP client; defaults to global `fetch`. Injected so tests need no socket. */
  readonly fetch?: typeof globalThis.fetch
  /** The clock, injected so the timestamp is testable. */
  readonly now?: () => number
}

/** The options a {@link UpstreamProbes} group is built with. */
export interface UpstreamProbesOptions extends UpstreamProbeOptions {
  /** The providers to watch, in report order. */
  readonly targets: readonly UpstreamProbeTarget[]
  /**
   * How long a result stays fresh. `0` (the default) probes on every report,
   * which is what a readiness endpoint wants; a positive value protects a
   * local runtime from a fast poll.
   */
  readonly ttlMs?: number
}

/** Anything `Readiness` can read an `upstreams` block from. */
export interface UpstreamProbeSource {
  /** Probe every target, in configuration order. Never throws. */
  probe(): Promise<readonly UpstreamProbeResult[]>
}

/** Resolve the path the probe dials. */
function healthUrl(target: UpstreamProbeTarget): string | undefined {
  if (target.baseUrl.trim().length === 0) return undefined
  const path = target.healthPath ?? DEFAULT_UPSTREAM_HEALTH_PATH
  try {
    if (path.startsWith('/')) return new URL(path, new URL(target.baseUrl).origin).toString()
    return new URL(`${target.baseUrl.replace(/\/+$/, '')}/${path}`, 'http://localhost').toString()
  } catch {
    return undefined
  }
}

/**
 * Probe one local runtime.
 *
 * Never throws: a transport failure is `unreachable`, not an exception, so one
 * broken upstream cannot take the readiness report down.
 * @param target - the provider to probe.
 * @param options - the timeout, the HTTP client, and the clock.
 * @returns the observation.
 */
export async function probeUpstream(
  target: UpstreamProbeTarget,
  options: UpstreamProbeOptions = {},
): Promise<UpstreamProbeResult> {
  const now = options.now ?? (() => Date.now())
  const checkedAt = new Date(now()).toISOString()
  const required = target.required === true
  const result = (
    state: UpstreamProbeState,
    detail: string,
    latencyMs?: number,
  ): UpstreamProbeResult => ({
    id: target.id,
    state,
    required,
    detail,
    ...(latencyMs === undefined ? {} : { latencyMs }),
    checkedAt,
  })

  if (target.enabled === false) return result('skipped', 'the probe is disabled for this provider')
  const url = healthUrl(target)
  if (url === undefined) return result('skipped', 'the provider has no base URL to probe')

  const timeoutMs = target.timeoutMs ?? options.timeoutMs ?? DEFAULT_UPSTREAM_PROBE_TIMEOUT_MS
  const started = now()
  try {
    const response = await (options.fetch ?? globalThis.fetch)(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...target.headers },
      signal: AbortSignal.timeout(timeoutMs),
    })
    // The body is never used; cancel it so a keep-alive socket is released.
    await response.body?.cancel().catch(() => {})
    const latencyMs = Math.max(0, Math.round(now() - started))
    if (response.ok) return result('ready', `http ${response.status}`, latencyMs)
    // A local runtime answers 503 while it loads or swaps a model — the same
    // signal `classifyUpstreamStatus` reads as `local-loading` on the data path.
    if (response.status === 503) {
      return result('loading', 'http 503 (the runtime is loading or swapping a model)', latencyMs)
    }
    return result('unreachable', `http ${response.status}`, latencyMs)
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(now() - started))
    const detail = error instanceof Error && error.name === 'TimeoutError'
      ? `timed out after ${timeoutMs}ms`
      : error instanceof Error
        ? error.message
        : 'the probe failed'
    return result('unreachable', detail, latencyMs)
  }
}

/**
 * A group of probes reported as one `upstreams` block.
 *
 * The group is the unit `Readiness` takes: `new Readiness({ upstreams: new UpstreamProbes({ targets }) })`.
 * With no targets the group is empty, and `Readiness` omits the block entirely
 * — an absent probe is not a fault and not a fabricated `ready`.
 */
export class UpstreamProbes implements UpstreamProbeSource {
  private readonly targets: readonly UpstreamProbeTarget[]
  private readonly options: UpstreamProbeOptions
  private readonly ttlMs: number
  private readonly now: () => number
  private cached: { readonly at: number; readonly results: readonly UpstreamProbeResult[] } | undefined

  constructor(options: UpstreamProbesOptions) {
    const { targets, ttlMs, ...probe } = options
    this.targets = targets
    this.options = probe
    this.ttlMs = ttlMs ?? 0
    this.now = options.now ?? (() => Date.now())
  }

  /** The provider ids this group watches, in report order. */
  get ids(): readonly string[] {
    return this.targets.map(target => target.id)
  }

  /** Whether any target was configured. */
  get configured(): boolean {
    return this.targets.length > 0
  }

  /**
   * Probe every target concurrently.
   *
   * Concurrent, not sequential: a single readiness scrape must not pay the sum
   * of the per-upstream timeouts when two local runtimes are both down.
   * @returns the observations, in configuration order.
   */
  async probe(): Promise<readonly UpstreamProbeResult[]> {
    const cached = this.cached
    if (this.ttlMs > 0 && cached !== undefined && this.now() - cached.at < this.ttlMs) return cached.results
    const results = await Promise.all(this.targets.map(target => probeUpstream(target, this.options)))
    this.cached = { at: this.now(), results }
    return results
  }
}

/**
 * Build an upstream probe group.
 * @param targets - the providers to watch.
 * @param options - the timeout, the TTL, the HTTP client, and the clock.
 * @returns the group.
 */
export function createUpstreamProbes(
  targets: readonly UpstreamProbeTarget[],
  options: Omit<UpstreamProbesOptions, 'targets'> = {},
): UpstreamProbes {
  return new UpstreamProbes({ targets, ...options })
}
